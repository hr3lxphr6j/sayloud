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
import type { ProviderConfig, SynthesisResult, WordTiming } from './providers/types';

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
const DB_VERSION = 1;
const STORE = 'audio';
const TIMESTAMP_INDEX = 'timestamp';

/**
 * The record L2 stores.
 *
 * `timestamp` exists so the store can be pruned oldest-first; it is written on
 * every put and refreshed on every hit, so an entry that keeps being read
 * outlives one that was synthesized once and never needed again.
 */
interface L2Entry {
  key: string;
  audio: ArrayBuffer;
  mime: string;
  durationMs: number;
  timings?: WordTiming[];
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
      const entry = await this.read(db, key);
      const result = toResult(entry);
      if (!result || !entry) return undefined;

      // A hit is the entry being used, and `prune()` evicts by last use, so the
      // timestamp is refreshed. Only the timestamp, and only best effort: the
      // record is already in hand, and a read must not fail because the store
      // would not take the freshness mark.
      await this.touch(db, entry);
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
        timestamp: Date.now(),
      };
      if (result.timings) entry.timings = result.timings;

      await this.write(db, entry);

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
      const tx = db.transaction(STORE, 'readwrite');
      const done = transactionDone(tx);
      await request(tx.objectStore(STORE).clear());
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
   * over every record — which, with a full cache, means re-reading hundreds of
   * megabytes of audio.
   */
  counters(): { bytes: number; entries: number } {
    return { bytes: this.bytes, entries: this.keys.size };
  }

  /**
   * Drop every entry last touched more than `olderThanMs` ago.
   *
   * The timestamp index is ordered, so the scan stops at the first entry that
   * is recent enough instead of walking the whole store. Records written
   * without a timestamp are not in the index and cannot expire; `put()` always
   * writes one.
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

  /** Read one record, without taking a write lock for a read. */
  private async read(db: IDBDatabase, key: string): Promise<L2Entry | undefined> {
    const tx = db.transaction(STORE, 'readonly');
    const done = transactionDone(tx);
    const entry = await request<L2Entry | undefined>(tx.objectStore(STORE).get(key));
    await done;
    return entry;
  }

  /**
   * Refresh the timestamp of an entry that was just read.
   *
   * A transaction of its own, and best effort: the read has already succeeded,
   * and a store that will not take the write only makes the entry look older
   * than it is. Another connection can delete the record in between; writing it
   * back is harmless — it is the same bytes under the same key, and the next
   * `usage()` measures what is really there.
   */
  private async touch(db: IDBDatabase, entry: L2Entry): Promise<void> {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const done = transactionDone(tx);
      entry.timestamp = Date.now();
      tx.objectStore(STORE).put(entry);
      await done;
    } catch (error) {
      console.warn('[SayLoud] cannot refresh a cached entry', error);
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
  private async write(db: IDBDatabase, entry: L2Entry): Promise<void> {
    try {
      await this.writeIn(db, entry);
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      await this.evict(db, entry.audio.byteLength);
      await this.writeIn(db, entry);
    }
  }

  private async writeIn(db: IDBDatabase, entry: L2Entry): Promise<void> {
    const tx = db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    await request(tx.objectStore(STORE).put(entry));
    await done;
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const open = this.factory.open(this.dbName, DB_VERSION);

      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex(TIMESTAMP_INDEX, 'timestamp');
      };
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
      open.onblocked = () =>
        reject(new Error('the audio cache is blocked by another open document'));
    });
  }

  /** Take a measurement as the new truth about both counters. */
  private seed(measured: { bytes: number; keys: string[] }): void {
    this.bytes = measured.bytes;
    this.keys.clear();
    for (const key of measured.keys) this.keys.add(key);
  }

  /** Every stored key and the total size, for the in-memory counters. */
  private async measure(db: IDBDatabase): Promise<{ bytes: number; keys: string[] }> {
    const tx = db.transaction(STORE, 'readonly');
    const done = transactionDone(tx);
    const cursor = tx.objectStore(STORE).openCursor();

    let bytes = 0;
    const keys: string[] = [];
    await new Promise<void>((resolve, reject) => {
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) {
          resolve();
          return;
        }
        bytes += storedBytes(row.value);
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

    const tx = db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    const evicted = await this.deleteOldestWhile(
      tx,
      // The bytes freed so far are not subtracted yet — they are only really
      // gone once the transaction commits — so the running total is offset by
      // them for the length of the scan.
      (_value, freed) => this.bytes - freed <= this.maxBytes
    );
    await done;
    this.forget(evicted);
  }

  /** Drop the entries last touched more than `olderThanMs` ago. */
  private async expireIn(db: IDBDatabase, olderThanMs: number): Promise<void> {
    const cutoff = Date.now() - olderThanMs;
    const tx = db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    const evicted = await this.deleteOldestWhile(tx, (value) => timestampOf(value) >= cutoff);
    await done;
    this.forget(evicted);
  }

  /** Drop the coldest entries until at least `size` bytes have been freed. */
  private async evict(db: IDBDatabase, size: number): Promise<void> {
    const tx = db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    const evicted = await this.deleteOldestWhile(tx, (_value, freed) => freed >= size);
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
   * Both eviction paths walk the timestamp index from the same end and do the
   * same bookkeeping, and differ only in when to stop — a cut-off age for
   * `expire()`, the size budget for `prune()` — so only that lives with the
   * caller. `stop` is asked before every row, including the first, which is what
   * makes an entry that is already recent enough end the scan where it stands;
   * it is also told how many bytes the scan has already deleted, so a budget
   * check can count them before they are committed.
   *
   * Nothing is subtracted from the counters here: a deletion is only real once
   * the transaction that made it commits, and a transaction can abort. The rows
   * are returned for the caller to apply afterwards.
   */
  private async deleteOldestWhile(
    tx: IDBTransaction,
    stop: (value: unknown, freedBytes: number) => boolean
  ): Promise<{ bytes: number; keys: string[] }> {
    const cursor = tx.objectStore(STORE).index(TIMESTAMP_INDEX).openCursor();
    const evicted = { bytes: 0, keys: [] as string[] };

    await new Promise<void>((resolve, reject) => {
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row || stop(row.value, evicted.bytes)) {
          resolve();
          return;
        }
        evicted.bytes += storedBytes(row.value);
        const key = storedKey(row.value);
        if (key !== null) evicted.keys.push(key);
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
      return { model: config.model ?? null, region: config.region ?? null };
    case 'volcengine':
      // The resource id decides both the model version and the billing mode, so
      // there is no separate model to fold in.
      return { resourceId: config.resourceId ?? null };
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
      };
    case 'azure':
      return {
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
