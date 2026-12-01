/**
 * Two-layer, content-addressed cache for synthesized audio.
 *
 * The key is a hash of everything that changes the bytes a provider returns —
 * the text, the voice, and the handful of config fields that steer synthesis
 * (model, output format, …). Credentials and other secrets are deliberately
 * absent: they identify the account, not the audio, and a hash is not a place
 * to keep a key.
 *
 * L1 is an in-memory LRU that dies with the offscreen document; L2 is an
 * IndexedDB store that survives it, which is what makes a second read of the
 * same article cheap after Chrome has recycled the document.
 */
import { DEFAULT_BASE_URL as DASHSCOPE_DEFAULT_URL } from './providers/dashscope';
import { DEFAULT_BASE_URL as ELEVENLABS_DEFAULT_URL } from './providers/elevenlabs';
import type { ProviderConfig, SynthesisResult, WordTiming } from './providers/types';
import { DEFAULT_BASE_URL as VOLCENGINE_DEFAULT_URL } from './providers/volcengine';

/** What identifies one piece of audio. */
export interface CacheIdentity {
  text: string;
  voiceId: string;
  config: ProviderConfig;
}

/** 50MB of decoded audio in memory: enough for a long article, bounded. */
const DEFAULT_MAX_L1_BYTES = 50 * 1024 * 1024;
/** 200MB on disk, pruned oldest-first. */
const DEFAULT_MAX_L2_BYTES = 200 * 1024 * 1024;

/**
 * How long an entry may go untouched before it is dropped.
 *
 * A month is far longer than any reading session and far shorter than the time
 * it takes to fill a disk: what accumulates here is audio for articles nobody
 * is going to read again, and a store that only ever grows is a store that
 * eventually evicts something the user just listened to.
 */
const EXPIRED_ENTRY_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const DB_NAME = 'sayloud-cache';
/**
 * The schema version.
 *
 * Version 2 split the store in two: `audio` holds the bytes a read returns, and
 * `meta` holds one small row per entry — its size and when it was last used.
 * Counting and eviction only ever read `meta`, so the cache's bookkeeping no
 * longer has to deserialize every audio buffer to work.
 */
const DB_VERSION = 2;
const STORE = 'audio';
const META_STORE = 'meta';
const TIMESTAMP_INDEX = 'timestamp';

/**
 * The record `audio` stores: the bytes, and what is needed to hand them back.
 *
 * The timestamp lives in `meta` from version 2 on. It cannot live here: a read
 * refreshes it without rewriting the audio, and a stale copy beside the bytes
 * would be sorted on as if it were the truth.
 */
interface L2Entry {
  key: string;
  audio: ArrayBuffer;
  mime: string;
  durationMs: number;
  timings?: WordTiming[];
}

/**
 * The record `meta` stores: one small row per audio record.
 *
 * `bytes` is the audio's size as `storedBytes()` measures it, so the total the
 * cache reports is the total a pass over the audio records would have produced.
 * `timestamp` is when the entry was last written or read, and the index on it
 * turns "the coldest entry" into a cursor's first row instead of a full scan.
 */
interface MetaEntry {
  key: string;
  bytes: number;
  timestamp: number;
}

interface L1Entry {
  result: SynthesisResult;
  size: number;
}

/**
 * In-memory LRU over `Map`'s insertion order: re-inserting a key on read moves
 * it to the most-recently-used end, and the first key is always the coldest.
 */
export class L1Cache {
  private readonly entries = new Map<string, L1Entry>();
  private bytes = 0;

  constructor(private readonly maxBytes: number = DEFAULT_MAX_L1_BYTES) {}

  get size(): number {
    return this.bytes;
  }

  get count(): number {
    return this.entries.size;
  }

  get(key: string): SynthesisResult | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.result;
  }

  put(key: string, result: SynthesisResult): void {
    const size = result.audio.byteLength;

    // A sentence bigger than the whole cache is not worth evicting everything
    // else for: the next sentence would evict it again immediately.
    if (size > this.maxBytes) return;

    this.delete(key);
    this.evictFor(size);
    this.entries.set(key, { result, size });
    this.bytes += size;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.size;
  }

  /** Drop the coldest entries until `size` more bytes fit. */
  private evictFor(size: number): void {
    for (const key of this.entries.keys()) {
      if (this.bytes + size <= this.maxBytes) return;
      this.delete(key);
    }
  }
}

export interface L2CacheOptions {
  /** Defaults to the page's IndexedDB. Injected so tests can use a fake. */
  factory?: IDBFactory;
  dbName?: string;
  maxBytes?: number;
}

/** The IndexedDB half of the cache. */
export class L2Cache {
  private readonly factory: IDBFactory;
  private readonly dbName: string;
  private maxBytes: number;
  private db: IDBDatabase | null = null;
  /** The in-flight `init()`, so two callers cannot open two connections. */
  private opening: Promise<void> | null = null;
  /** Running total, seeded by a full pass on `init()`. */
  private bytes = 0;
  /**
   * The keys on disk.
   *
   * Keys are content hashes, so a key that is written twice holds the same
   * audio and therefore the same number of bytes; tracking the set is what
   * keeps the byte total exact without reading the old record back.
   */
  private readonly keys = new Set<string>();
  /**
   * The tail of the queue every mutation runs behind.
   *
   * IndexedDB serialises two transactions that touch the same store, but the
   * counters live in this object: two prunes that both read `bytes` before
   * either has committed evict the same oldest record twice and subtract it
   * twice. Running the mutations one at a time is what makes a read-modify-write
   * of the counters atomic — and it is also what keeps a deletion's bookkeeping
   * from running before the transaction that performs it commits.
   *
   * `get()` is queued with them because a hit writes its timestamp back; nothing
   * that only reads (the synchronous `counters()`) waits for the queue.
   */
  private queue: Promise<void> = Promise.resolve();

  constructor(options: L2CacheOptions = {}) {
    this.factory = options.factory ?? globalThis.indexedDB;
    this.dbName = options.dbName ?? DB_NAME;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_L2_BYTES;
  }

  get size(): number {
    return this.bytes;
  }

  get entryCount(): number {
    return this.keys.size;
  }

  /**
   * Open the database and measure what is already stored.
   *
   * Concurrent callers share one opening: the offscreen document warms the
   * cache at startup, and the first sentence can ask for it before that
   * finishes.
   */
  async init(): Promise<void> {
    if (this.db) return;
    this.opening ??= this.openAndMeasure().finally(() => {
      this.opening = null;
    });
    await this.opening;
  }

  private async openAndMeasure(): Promise<void> {
    const db = await this.open();
    try {
      this.seed(await this.measure(db));
      // A store nobody has opened for a month is a store nobody is reading; the
      // sweep happens here rather than on a timer because an offscreen document
      // does not live long enough to own one.
      await this.expireIn(db, EXPIRED_ENTRY_AGE_MS);
      // Published last: `this.db` is what every other operation reads to mean
      // "open and counted", and a connection published while the measurement
      // is still running would let a read or a write run against counters that
      // are about to be overwritten by it.
      this.db = db;
    } catch (error) {
      // A connection that never finished opening is not left behind either:
      // its counters were not seeded, so the next caller has to start over
      // rather than trust them.
      this.seed({ bytes: 0, keys: [] });
      db.close();
      throw error;
    }
  }

  async get(key: string): Promise<SynthesisResult | undefined> {
    return this.serial(async () => {
      const db = await this.ready();
      const { entry, meta } = await this.read(db, key);
      const result = toResult(entry);
      if (!result || !entry) return undefined;

      if (!meta) {
        // An audio row with no summary is one no path in this file writes: a
        // put and a delete touch both stores in the same transaction. Only a
        // bug or a hand-edited database can produce one, and since the summary
        // is what this cache counts and evicts by, the row is unreachable —
        // treat it as a miss and reclaim the space.
        await this.deleteEntry(db, key);
        return undefined;
      }

      // A hit is the entry being used, and `prune()` evicts by last use, so the
      // timestamp is refreshed. Only `meta`'s timestamp, and only best effort:
      // the record is already in hand, and a read must not fail because the
      // store would not take the freshness mark.
      await this.touch(db, key);
      return result;
    });
  }

  async put(key: string, result: SynthesisResult): Promise<void> {
    await this.serial(async () => {
      // A sentence bigger than the whole budget is not worth evicting everything
      // else for — it would be evicted again by the next put — so it is refused
      // here for the same reason `L1Cache.put` refuses it.
      if (result.audio.byteLength > this.maxBytes) return;

      const db = await this.ready();
      const entry: L2Entry = {
        key,
        audio: result.audio,
        mime: result.mime,
        durationMs: result.durationMs,
      };
      if (result.timings) entry.timings = result.timings;
      const meta: MetaEntry = {
        key,
        bytes: result.audio.byteLength,
        timestamp: Date.now(),
      };

      await this.write(db, entry, meta);

      // The counters move only once the record is committed: a transaction that
      // aborted has to leave `bytes` describing what is really on disk.
      if (!this.keys.has(key)) {
        this.keys.add(key);
        this.bytes += result.audio.byteLength;
      }
      await this.pruneIn(db);
    });
  }

  async clear(): Promise<void> {
    await this.serial(async () => {
      const db = await this.ready();
      const tx = db.transaction([STORE, META_STORE], 'readwrite');
      const done = transactionDone(tx);
      tx.objectStore(STORE).clear();
      tx.objectStore(META_STORE).clear();
      await done;

      this.bytes = 0;
      this.keys.clear();
    });
  }

  /**
   * Change the budget and bring the store down to it.
   *
   * A size that is not usable is ignored rather than applied: this setter is
   * fed from the saved settings, and a preference that could not be read must
   * not be the reason a whole store is deleted.
   */
  async setMaxBytes(bytes: number): Promise<void> {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    await this.serial(async () => {
      this.maxBytes = bytes;
      await this.pruneIn(await this.ready());
    });
  }

  /**
   * What the store holds, measured from disk.
   *
   * The counters this instance keeps can be out of date — the settings panel
   * has its own connection to the same store and can empty it while this one
   * is still counting — so a number shown to a user is measured instead. The
   * measurement doubles as a repair: it re-seeds the counters, which is what
   * keeps the next `prune()` from evicting entries to make room for bytes that
   * are already gone.
   */
  async usage(): Promise<{ bytes: number; entries: number }> {
    return this.serial(async () => {
      const measured = await this.measure(await this.ready());
      this.seed(measured);
      return { bytes: measured.bytes, entries: this.keys.size };
    });
  }

  /**
   * The counters as they stand, without walking the store.
   *
   * `init()` has already measured, and every later mutation keeps these true, so
   * a caller that only wants to show a number does not pay for a second pass
   * over the summary store.
   */
  counters(): { bytes: number; entries: number } {
    return { bytes: this.bytes, entries: this.keys.size };
  }

  /**
   * Drop every entry last touched more than `olderThanMs` ago.
   *
   * The summary's timestamp index is ordered, so the scan stops at the first
   * entry that is recent enough instead of walking the whole store. A summary
   * with no usable timestamp sorts as 0 and is swept on the first pass; only a
   * hand-edited store can hold one, since `put()` always writes a timestamp.
   */
  async expire(olderThanMs: number): Promise<void> {
    await this.serial(async () => {
      await this.expireIn(await this.ready(), olderThanMs);
    });
  }

  /** Close the connection; the offscreen document calls this as it unloads. */
  close(): void {
    this.db?.close();
    this.db = null;
  }

  /** The database, opened and counted. */
  private async ready(): Promise<IDBDatabase> {
    if (!this.db) await this.init();
    const db = this.db;
    if (!db) throw new Error('the audio cache could not be opened');
    return db;
  }

  /**
   * Run `task` after every mutation queued before it.
   *
   * The chain survives a rejected task — one failed write must not leave the
   * cache unable to run the next — while the caller still sees its own failure.
   */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Read one record and its summary, without taking a write lock for a read.
   *
   * Both requests are issued together: a transaction may commit as soon as it
   * has no outstanding request, and a second request started only after the
   * first one came back is not something every engine keeps the transaction
   * alive for.
   */
  private async read(
    db: IDBDatabase,
    key: string
  ): Promise<{ entry: L2Entry | undefined; meta: MetaEntry | undefined }> {
    const tx = db.transaction([STORE, META_STORE], 'readonly');
    const done = transactionDone(tx);
    const stored = request<L2Entry | undefined>(tx.objectStore(STORE).get(key));
    const summary = request<MetaEntry | undefined>(tx.objectStore(META_STORE).get(key));
    const [entry, meta] = await Promise.all([stored, summary]);
    await done;
    return { entry, meta };
  }

  /**
   * Refresh the timestamp of an entry that was just read.
   *
   * A transaction of its own, and best effort: the read has already succeeded,
   * and a store that will not take the write only makes the entry look older
   * than it is. It writes the summary alone — the audio is not touched, which is
   * the whole point of keeping the two apart.
   *
   * A cursor, rather than a plain `put`, so a summary another connection deleted
   * in between is not resurrected as a row with no audio behind it.
   */
  private async touch(db: IDBDatabase, key: string): Promise<void> {
    try {
      const tx = db.transaction(META_STORE, 'readwrite');
      const done = transactionDone(tx);
      const cursor = tx.objectStore(META_STORE).openCursor(key);
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        const meta = row.value as MetaEntry;
        row.update({ key: meta.key, bytes: meta.bytes, timestamp: Date.now() });
      };
      await done;
    } catch (error) {
      console.warn('[SayLoud] cannot refresh a cached entry', error);
    }
  }

  /** Remove one entry from both stores, in one transaction. */
  private async deleteEntry(db: IDBDatabase, key: string): Promise<void> {
    try {
      const tx = db.transaction([STORE, META_STORE], 'readwrite');
      const done = transactionDone(tx);
      tx.objectStore(STORE).delete(key);
      tx.objectStore(META_STORE).delete(key);
      await done;
    } catch (error) {
      // The record is unusable either way; failing the read over the cleanup
      // would only turn a miss into an error.
      console.warn('[SayLoud] cannot remove an unusable cached entry', error);
    }
  }

  /**
   * Write one record, making room for it if the browser refuses it.
   *
   * The budget this cache keeps is not the size the browser is willing to
   * store, so a write can be refused for space while the store is still under
   * `maxBytes`. Evicting from the cold end and trying once more is the only
   * recovery IndexedDB offers; a second refusal is reported, because retrying
   * into the same wall is not.
   */
  private async write(db: IDBDatabase, entry: L2Entry, meta: MetaEntry): Promise<void> {
    try {
      await this.writeIn(db, entry, meta);
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      await this.evict(db, meta.bytes);
      await this.writeIn(db, entry, meta);
    }
  }

  private async writeIn(db: IDBDatabase, entry: L2Entry, meta: MetaEntry): Promise<void> {
    const tx = db.transaction([STORE, META_STORE], 'readwrite');
    const done = transactionDone(tx);
    try {
      // Both stores in the same transaction: no reader may find the bytes and
      // the bookkeeping out of step, not even after a crash in between.
      tx.objectStore(STORE).put(entry);
      tx.objectStore(META_STORE).put(meta);
    } catch (error) {
      // A browser that refuses the write synchronously (Chrome reports a full
      // disk either way) must not leave the half-built transaction to commit
      // on its own.
      abortQuietly(tx);
      // The abort is no longer awaited; it must not surface as an unhandled
      // rejection on top of the error the caller already gets.
      done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  /**
   * Open the database, rebuilding it once if that fails.
   *
   * A version change that aborts — a half-written schema, a corrupted record, a
   * browser that refuses the transaction — leaves a database this code can
   * never open again, so a failed open deletes it and starts over: everything
   * in here is disposable, and losing it costs a re-synthesis, not data. Only
   * once, and never for `blocked`: another document holding the database open
   * is not a broken store, and deleting it would block on the same document.
   */
  private open(attempt = 0): Promise<IDBDatabase> {
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let open: IDBOpenDBRequest;
      try {
        open = this.factory.open(this.dbName, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

      open.onupgradeneeded = (event) => upgrade(open, event);
      open.onsuccess = () => {
        const db = open.result;
        // Another document wants to upgrade or delete the store: this
        // connection has to let go, or that one blocks until this document
        // dies.
        db.onversionchange = () => {
          db.close();
          if (this.db === db) this.db = null;
        };
        resolve(db);
      };
      open.onerror = () => reject(open.error ?? new Error('the audio cache could not be opened'));
      open.onblocked = () => reject(new BlockedError());
    });

    return opening.catch(async (error: unknown) => {
      if (error instanceof BlockedError || attempt > 0) throw error;
      await this.deleteDatabase();
      return this.open(attempt + 1);
    });
  }

  /** Drop the whole database, so the next open builds the schema from zero. */
  private deleteDatabase(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const request = this.factory.deleteDatabase(this.dbName);
      request.onsuccess = () => resolve();
      request.onerror = () =>
        reject(request.error ?? new Error('the audio cache could not be deleted'));
      // Waiting here would wait for the document that is holding the database
      // open; the failure being recovered from is already the answer.
      request.onblocked = () => reject(new BlockedError());
    });
  }

  /** Take a measurement as the new truth about both counters. */
  private seed(measured: { bytes: number; keys: string[] }): void {
    this.bytes = measured.bytes;
    this.keys.clear();
    for (const key of measured.keys) this.keys.add(key);
  }

  /**
   * Every stored key and the total size, for the in-memory counters.
   *
   * The summary rows carry both facts, so this pass reads kilobytes rather than
   * the whole cache: opening the settings panel on a full store used to mean
   * deserializing every audio buffer just to add up their lengths.
   */
  private async measure(db: IDBDatabase): Promise<{ bytes: number; keys: string[] }> {
    const tx = db.transaction(META_STORE, 'readonly');
    const done = transactionDone(tx);
    const cursor = tx.objectStore(META_STORE).openCursor();

    let bytes = 0;
    const keys: string[] = [];
    await new Promise<void>((resolve, reject) => {
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) {
          resolve();
          return;
        }
        bytes += metaBytes(row.value);
        const key = storedKey(row.value);
        if (key !== null) keys.push(key);
        row.continue();
      };
      cursor.onerror = () => reject(cursor.error ?? new Error('the audio cache is unreadable'));
    });
    await done;

    return { bytes, keys };
  }

  /** Drop the oldest entries until the store fits its budget again. */
  private async pruneIn(db: IDBDatabase): Promise<void> {
    if (this.bytes <= this.maxBytes) return;

    const tx = db.transaction([STORE, META_STORE], 'readwrite');
    const done = transactionDone(tx);
    const evicted = await this.deleteOldestWhile(
      tx,
      // The bytes freed so far are not subtracted yet — they are only really
      // gone once the transaction commits — so the running total is offset by
      // them for the length of the scan.
      (_meta, freed) => this.bytes - freed <= this.maxBytes
    );
    await done;
    this.forget(evicted);
  }

  /** Drop the entries last touched more than `olderThanMs` ago. */
  private async expireIn(db: IDBDatabase, olderThanMs: number): Promise<void> {
    const cutoff = Date.now() - olderThanMs;
    const tx = db.transaction([STORE, META_STORE], 'readwrite');
    const done = transactionDone(tx);
    const evicted = await this.deleteOldestWhile(tx, (meta) => timestampOf(meta) >= cutoff);
    await done;
    this.forget(evicted);
  }

  /** Drop the coldest entries until at least `size` bytes have been freed. */
  private async evict(db: IDBDatabase, size: number): Promise<void> {
    const tx = db.transaction([STORE, META_STORE], 'readwrite');
    const done = transactionDone(tx);
    const evicted = await this.deleteOldestWhile(tx, (_meta, freed) => freed >= size);
    await done;
    this.forget(evicted);
  }

  /** Apply the counters for rows an eviction committed. */
  private forget(evicted: { bytes: number; keys: string[] }): void {
    this.bytes -= evicted.bytes;
    for (const key of evicted.keys) this.keys.delete(key);
  }

  /**
   * Delete entries from the oldest end until `stop` is satisfied.
   *
   * Both eviction paths walk the summary's timestamp index from the same end and
   * do the same bookkeeping, and differ only in when to stop — a cut-off age for
   * `expire()`, the size budget for `prune()` — so only that lives with the
   * caller. `stop` is asked before every row, including the first, which is what
   * makes an entry that is already recent enough end the scan where it stands;
   * it is also told how many bytes the scan has already deleted, so a budget
   * check can count them before they are committed.
   *
   * The summary row is the order and the size; the audio row is only deleted,
   * never read. Both go in the same transaction, so an entry is never half gone.
   *
   * Nothing is subtracted from the counters here: a deletion is only real once
   * the transaction that made it commits, and a transaction can abort. The rows
   * are returned for the caller to apply afterwards.
   */
  private async deleteOldestWhile(
    tx: IDBTransaction,
    stop: (meta: unknown, freedBytes: number) => boolean
  ): Promise<{ bytes: number; keys: string[] }> {
    const cursor = tx.objectStore(META_STORE).index(TIMESTAMP_INDEX).openCursor();
    const audio = tx.objectStore(STORE);
    const evicted = { bytes: 0, keys: [] as string[] };

    await new Promise<void>((resolve, reject) => {
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row || stop(row.value, evicted.bytes)) {
          resolve();
          return;
        }
        evicted.bytes += metaBytes(row.value);
        const key = storedKey(row.value);
        if (key !== null) {
          evicted.keys.push(key);
          audio.delete(key);
        }
        row.delete();
        row.continue();
      };
      cursor.onerror = () => reject(cursor.error ?? new Error('the audio cache is unreadable'));
    });

    return evicted;
  }
}

export interface CacheManagerOptions extends L2CacheOptions {
  maxL1Bytes?: number;
}

/** The cache the audio worker talks to: L1 first, then L2. */
export class CacheManager {
  private readonly l1: L1Cache;
  private readonly l2: L2Cache;
  /**
   * Whether the durable layer is in use.
   *
   * On unless the user turns it off, which is why this is not simply read from
   * the settings: the cache has to work before anyone has read one.
   */
  private persist = true;

  constructor(options: CacheManagerOptions = {}) {
    this.l1 = new L1Cache(options.maxL1Bytes ?? DEFAULT_MAX_L1_BYTES);
    this.l2 = new L2Cache(options);
  }

  /** Opens the IndexedDB half; a failure here only costs the L2 hits. */
  async init(): Promise<void> {
    await this.l2.init();
  }

  /** SHA-256 of the text, the voice, and the audio-affecting config. */
  async computeKey(identity: CacheIdentity): Promise<string> {
    const payload = stableJson({
      text: identity.text,
      voiceId: identity.voiceId,
      config: audioIdentity(identity.config),
    });
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(payload)
    );
    return toHex(digest);
  }

  clearL1(): void {
    this.l1.clear();
  }

  /**
   * Turn the durable layer on or off.
   *
   * Off means "memory only", which is why the store is emptied: the user asked
   * for nothing to be written, not for what is already written to be read back
   * later. The flag is set before the clear is awaited, so a sentence being
   * synthesized right now cannot land in the store afterwards.
   */
  async setPersist(persist: boolean): Promise<void> {
    this.persist = persist;
    if (!persist) await this.l2.clear();
  }

  /** Change how much the durable layer may hold, and prune down to it. */
  setMaxBytes(bytes: number): Promise<void> {
    return this.l2.setMaxBytes(bytes);
  }

  /** Empty both layers; the settings panel's "clear cache". */
  async clear(): Promise<void> {
    this.l1.clear();
    await this.l2.clear();
  }

  /**
   * What the durable layer holds, measured.
   *
   * L1 is deliberately not part of this: it is the offscreen document's own
   * memory and dies with the document, so there is nothing a user could do
   * about a number for it.
   */
  usage(): Promise<{ bytes: number; entries: number }> {
    return this.l2.usage();
  }

  /** L1, then L2 — promoting an L2 hit so the next sentence boundary is free. */
  async get(key: string): Promise<SynthesisResult | undefined> {
    const cached = this.l1.get(key);
    if (cached) return cached;
    // With persistence off, the memory layer is the whole cache: reading a
    // record out of the store would be reading back what was just deleted.
    if (!this.persist) return undefined;

    const stored = await this.l2.get(key);
    if (stored) this.l1.put(key, stored);
    return stored;
  }

  /** Write to both layers; L1 is synchronous and L2 is awaited. */
  async put(key: string, result: SynthesisResult): Promise<void> {
    this.l1.put(key, result);
    if (this.persist) await this.l2.put(key, result);
  }
}

/**
 * The config fields that change the audio.
 *
 * Everything else — keys, tokens, workspace ids — is an account detail: two
 * configs that differ only in their credentials produce the same bytes, and
 * hashing a key would put a secret in the cache key for no benefit. A self-
 * hosted endpoint is different: another server is another engine, so
 * `openai-compat` includes its base URL.
 */
function audioIdentity(config: ProviderConfig): Record<string, unknown> {
  switch (config.provider) {
    case 'browser':
      return { lang: config.lang ?? null };
    case 'dashscope':
      return {
        model: config.model ?? null,
        region: config.region ?? null,
        ...customBaseUrl(config.baseUrl, DASHSCOPE_DEFAULT_URL),
      };
    case 'volcengine':
      // The resource id decides both the model version and the billing mode, so
      // there is no separate model to fold in.
      return {
        resourceId: config.resourceId ?? null,
        ...customBaseUrl(config.baseUrl, VOLCENGINE_DEFAULT_URL),
      };
    case 'openai-compat':
      return {
        baseUrl: config.baseUrl,
        model: config.model ?? null,
        captionedSpeech: config.captionedSpeech === true,
      };
    case 'elevenlabs':
      return {
        model: config.model ?? null,
        outputFormat: config.outputFormat ?? null,
        voiceSettings: config.voiceSettings ?? null,
        ...customBaseUrl(config.baseUrl, ELEVENLABS_DEFAULT_URL),
      };
    case 'azure':
      // The region selects the endpoint the request goes to, and the voices a
      // resource offers are region-scoped — two regions are not two names for
      // the same audio. It is in the identity even though that re-keys every
      // Azure clip cached before this change: the alternative is serving a
      // voice from one endpoint to a config pointed at another.
      return {
        region: config.region,
        outputFormat: config.outputFormat ?? null,
        lang: config.lang ?? null,
      };
    case 'local':
      // The tier and the device both change the audio, and both are things the
      // user can change at will — so both belong in the key, or switching to a
      // sharper tier would keep replaying the old one's cached sentences.
      return {
        model: config.modelId ?? 'kokoro-82m',
        tier: config.tier ?? null,
        device: config.device ?? 'auto',
      };
    default: {
      // A new provider must decide what steers its audio rather than silently
      // sharing another provider's identity.
      const unhandled: never = config;
      return unhandled;
    }
  }
}

/**
 * A `baseUrl` that points somewhere other than the provider's own host.
 *
 * Only then can it change the audio: another server, with another model or
 * another voice, answers instead. A config that never touched the field — or
 * that spells the default out — contributes nothing, which is what keeps its
 * key (and every clip already cached under it) stable.
 */
function customBaseUrl(baseUrl: string | undefined, defaultBaseUrl: string): { baseUrl?: string } {
  const url = baseUrl?.replace(/\/+$/, '');
  if (!url || url === defaultBaseUrl.replace(/\/+$/, '')) return {};
  return { baseUrl: url };
}

/** JSON with object keys sorted, so key order cannot change the hash. */
function stableJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;

  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

function toHex(buffer: ArrayBuffer): string {
  let hex = '';
  for (const byte of new Uint8Array(buffer)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** A stored record, or undefined when it is missing or malformed. */
function toResult(entry: L2Entry | undefined): SynthesisResult | undefined {
  if (!entry || !(entry.audio instanceof ArrayBuffer)) return undefined;
  if (typeof entry.mime !== 'string') return undefined;

  const result: SynthesisResult = {
    audio: entry.audio,
    mime: entry.mime,
    durationMs: typeof entry.durationMs === 'number' ? entry.durationMs : 0,
  };

  const timings = toTimings(entry.timings);
  if (timings.length > 0) result.timings = timings;
  return result;
}

/** Only well-formed timings survive a read; a bad one is dropped, not fatal. */
function toTimings(value: unknown): WordTiming[] {
  if (!Array.isArray(value)) return [];

  const timings: WordTiming[] = [];
  for (const word of value) {
    if (typeof word !== 'object' || word === null) continue;
    const { charStart, charEnd, startMs, endMs } = word as Record<string, unknown>;
    if (!isNumber(charStart) || !isNumber(charEnd) || !isNumber(startMs) || !isNumber(endMs)) {
      continue;
    }
    timings.push({ charStart, charEnd, startMs, endMs });
  }
  return timings;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Whether a write was refused for space.
 *
 * IndexedDB names the failure rather than giving it a type a caller can catch by
 * class: Chrome reports `QuotaExceededError`, Firefox the older name, and either
 * can arrive through `request.error` or `transaction.error` depending on where
 * the eviction landed.
 */
function isQuotaError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

function storedBytes(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const audio = (value as { audio?: unknown }).audio;
  return audio instanceof ArrayBuffer ? audio.byteLength : 0;
}

function storedKey(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const key = (value as { key?: unknown }).key;
  return typeof key === 'string' && key !== '' ? key : null;
}

/** When a stored record was last touched; 0 for one the index cannot order. */
function timestampOf(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const timestamp = (value as { timestamp?: unknown }).timestamp;
  return typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : 0;
}

/** How many audio bytes a record holds; 0 for one with no audio in it. */
function metaBytes(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const bytes = (value as { bytes?: unknown }).bytes;
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
}

/**
 * The schema, run inside the versionchange transaction the open request owns.
 *
 * Everything here — the stores, the indexes, and the copy of the old records —
 * is one transaction: it either commits whole or leaves the database as it was,
 * which is what lets `open()` retry from a known state.
 */
function upgrade(request: IDBOpenDBRequest, event: IDBVersionChangeEvent): void {
  const db = request.result;
  const tx = request.transaction;
  if (!tx) throw new Error('the audio cache upgrade has no transaction');

  const audio =
    event.oldVersion < 1 ? db.createObjectStore(STORE, { keyPath: 'key' }) : tx.objectStore(STORE);
  const meta =
    event.oldVersion < 2
      ? db.createObjectStore(META_STORE, { keyPath: 'key' })
      : tx.objectStore(META_STORE);

  if (event.oldVersion >= 2) return;

  meta.createIndex(TIMESTAMP_INDEX, 'timestamp');
  // Ordering lives in `meta` from version 2 on. The audio store's index would
  // be a second copy of the same fact that nothing refreshes any more, so it is
  // dropped rather than left to mislead whoever reads the schema next.
  if (audio.indexNames.contains(TIMESTAMP_INDEX)) audio.deleteIndex(TIMESTAMP_INDEX);
  if (event.oldVersion === 1) backfillMeta(audio, meta);
}

/**
 * Copy one summary row per existing audio record into `meta`.
 *
 * The cursor holds one record at a time: the point of the split is not to load
 * a full cache into memory, and that includes the upgrade. The size comes from
 * `storedBytes()`, the measure a version 1 cache used, and the timestamp from
 * the record's own field, so the first prune after upgrading orders the entries
 * exactly as the old one would have. A missing timestamp becomes 0, which the
 * sweep on open treats as ancient: an entry of unknown age in a disposable
 * cache is not worth keeping, and only a hand-edited record has one.
 *
 * A row whose key is not a non-empty string cannot be returned by `get()` and is
 * not counted by `measure()`, so it is deleted here instead of being copied into
 * a summary nothing can address. The audio store's value is left as it is;
 * rewriting hundreds of megabytes just to drop a now-unused timestamp field
 * would defeat the purpose of the upgrade.
 *
 * Errors are left to propagate: an exception in a request handler aborts the
 * versionchange transaction, and `open()` turns that into a rebuild.
 */
function backfillMeta(audio: IDBObjectStore, meta: IDBObjectStore): void {
  const cursor = audio.openCursor();
  cursor.onsuccess = () => {
    const row = cursor.result;
    if (!row) return;

    const key = storedKey(row.value);
    if (key === null) {
      row.delete();
      row.continue();
      return;
    }

    const summary: MetaEntry = {
      key,
      bytes: storedBytes(row.value),
      timestamp: timestampOf(row.value),
    };
    meta.put(summary);
    row.continue();
  };
}

/**
 * Abort a transaction that is already doomed.
 *
 * The transaction may have finished on its own between the failure and this
 * call, and aborting a finished transaction throws.
 */
function abortQuietly(tx: IDBTransaction): void {
  try {
    tx.abort();
  } catch {
    // Nothing left to roll back.
  }
}

/** Another document is holding the database open, so the upgrade cannot run. */
class BlockedError extends Error {
  constructor() {
    super('the audio cache is blocked by another open document');
    this.name = 'BlockedError';
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('the audio cache request failed'));
  });
}

/**
 * Resolves when the transaction commits.
 *
 * Attach this immediately after creating the transaction: a transaction that
 * finishes before the handlers are attached would otherwise never settle.
 */
function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('the audio cache transaction was aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('the audio cache transaction failed'));
  });
}
