import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheManager, L1Cache, L2Cache } from '~/lib/cache-manager';
import type {
  ProviderConfig,
  SynthesisResult,
  VolcengineResourceId,
  WordTiming,
} from '~/lib/providers/types';

function result(bytes = 8, overrides: Partial<SynthesisResult> = {}): SynthesisResult {
  return {
    audio: new ArrayBuffer(bytes),
    mime: 'audio/mpeg',
    durationMs: 1000,
    ...overrides,
  };
}

const TIMINGS: WordTiming[] = [{ charStart: 0, charEnd: 5, startMs: 0, endMs: 400 }];

const DAY = 24 * 60 * 60 * 1000;

/** The schema `cache-manager` writes, mirrored for the raw-access helpers. */
const DB_NAME = 'test-cache';
const DB_VERSION = 2;
const AUDIO = 'audio';
const META = 'meta';

/** A record written the way L2 writes one, for the raw-write helper below. */
function storedRecord(key: string, bytes: number, timestamp: number): Record<string, unknown> {
  return { key, audio: new ArrayBuffer(bytes), mime: 'audio/mpeg', durationMs: 1000, timestamp };
}

const DASHSCOPE: ProviderConfig = {
  provider: 'dashscope',
  apiKey: 'secret-one',
  model: 'cosyvoice-v3',
  region: 'cn-beijing',
};

/** A fresh in-memory database per test, so nothing leaks between them. */
function memoryFactory(): IDBFactory {
  return new IDBFactory();
}

/**
 * An `indexedDB.open()` that fails the way a real one does.
 *
 * A browser can refuse the store — a full disk, a private window, another
 * document holding an upgrade open — and the cache has to report it rather
 * than hang. The counters say what the recovery did: a store that cannot be
 * opened is deleted and rebuilt once, a store that is merely blocked is not.
 */
function failingFactory(mode: 'error' | 'blocked'): {
  factory: IDBFactory;
  state: { opens: number; deletes: number };
} {
  const state = { opens: 0, deletes: 0 };

  const failingOpen = () => {
    state.opens++;
    const request = {
      error: mode === 'error' ? new Error('the disk is full') : null,
      onsuccess: null as (() => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onblocked: null as ((event: Event) => void) | null,
      onupgradeneeded: null as (() => void) | null,
    };

    // The caller attaches its handlers synchronously after this returns.
    setTimeout(() => {
      if (mode === 'error') request.onerror?.(new Event('error'));
      else request.onblocked?.(new Event('blocked'));
    }, 0);
    return request;
  };

  return {
    state,
    factory: {
      open: failingOpen,
      deleteDatabase: () => {
        state.deletes++;
        const request = {
          error: null,
          onsuccess: null as (() => void) | null,
          onerror: null as ((event: Event) => void) | null,
          onblocked: null as ((event: Event) => void) | null,
        };
        setTimeout(() => request.onsuccess?.(), 0);
        return request;
      },
    } as unknown as IDBFactory,
  };
}

/**
 * The real factory with one of a full disk's failures injected.
 *
 * Nothing in fake-indexeddb simulates a store that cannot grow, or one that
 * cannot be read, and the recovery paths are only reachable by refusing a
 * request the way a browser does. `refuseWrites` counts writes that fail with
 * `QuotaExceededError`; `measureUnreadable` makes every read-only transaction
 * fail, which is the only way to leave `init()` half done; `failMetaWrites`
 * refuses the summary half of a write for a reason that is not about space.
 *
 * The returned `state` is shared with every connection the factory opens, so a
 * test can also arm a failure after seeding a record.
 */
function brokenFactory(
  inner: IDBFactory,
  options: { refuseWrites?: number; measureUnreadable?: boolean; failMetaWrites?: boolean } = {}
): { factory: IDBFactory; state: { writes: number } } {
  const state = { writes: options.refuseWrites ?? 0 };

  const cursor = (value: IDBCursorWithValue): IDBCursorWithValue =>
    new Proxy(value, {
      get(target, key) {
        if (key === 'update') {
          return (next: unknown): IDBRequest => {
            if (state.writes > 0) {
              state.writes--;
              // A refusal happens instead of the write, never alongside it.
              throw quotaError();
            }
            return target.update(next);
          };
        }
        return member(target, key);
      },
    });

  // `touch()` refreshes the summary through a cursor, so a refusal has to be
  // reachable from `cursor.update` as well as from `store.put`.
  const cursorRequest = (req: IDBRequest<IDBCursorWithValue | null>): IDBRequest =>
    new Proxy(req, {
      get(target, key) {
        if (key !== 'result') return member(target, key);
        const row = member(target, key) as IDBCursorWithValue | null;
        return row ? cursor(row) : row;
      },
      set(target, key, value) {
        return Reflect.set(target, key, value);
      },
    });

  const objectStore = (store: IDBObjectStore): IDBObjectStore =>
    new Proxy(store, {
      get(target, key) {
        if (key === 'put') {
          return (value: unknown, keyPath?: IDBValidKey): IDBRequest => {
            if (options.failMetaWrites && target.name === META) {
              throw new Error('the summary could not be stored');
            }
            if (state.writes > 0) {
              state.writes--;
              throw quotaError();
            }
            return target.put(value, keyPath);
          };
        }
        if (key === 'openCursor') {
          const open = member(target, key) as (
            ...args: unknown[]
          ) => IDBRequest<IDBCursorWithValue | null>;
          return (...args: unknown[]) => cursorRequest(open(...args));
        }
        return member(target, key);
      },
    });

  const transaction = (tx: IDBTransaction): IDBTransaction =>
    new Proxy(tx, {
      get(target, key) {
        if (key === 'objectStore') {
          return (name: string): IDBObjectStore => objectStore(target.objectStore(name));
        }
        return member(target, key);
      },
    });

  const database = (db: IDBDatabase): IDBDatabase =>
    new Proxy(db, {
      get(target, key) {
        if (key === 'transaction') {
          return (names: string | string[], mode?: IDBTransactionMode): IDBTransaction => {
            if (options.measureUnreadable && mode === 'readonly') {
              throw new Error('the store is unreadable');
            }
            return transaction(target.transaction(names, mode));
          };
        }
        return member(target, key);
      },
    });

  return {
    state,
    factory: {
      open: (name: string, version?: number): IDBOpenDBRequest =>
        new Proxy(inner.open(name, version), {
          get(target, key) {
            if (key !== 'result') return member(target, key);
            const opened = member(target, key) as IDBDatabase | null;
            return opened ? database(opened) : opened;
          },
          set(target, key, value) {
            return Reflect.set(target, key, value);
          },
        }),
    } as unknown as IDBFactory,
  };
}

/**
 * The real factory, recording which store each read touches.
 *
 * Counting is the only way to see from the outside that the byte total came
 * from the summary rows: opening a cursor over `audio` looks the same as
 * opening one over `meta` unless someone writes it down.
 */
function recordingFactory(inner: IDBFactory): { factory: IDBFactory; reads: string[] } {
  const reads: string[] = [];
  const counting = ['get', 'getAll', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor'];

  const objectStore = (store: IDBObjectStore): IDBObjectStore =>
    new Proxy(store, {
      get(target, key) {
        if (typeof key === 'string' && counting.includes(key)) {
          const read = member(target, key) as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            reads.push(`${target.name}:${key}`);
            return read(...args);
          };
        }
        return member(target, key);
      },
    });

  const transaction = (tx: IDBTransaction): IDBTransaction =>
    new Proxy(tx, {
      get(target, key) {
        if (key === 'objectStore') {
          return (name: string): IDBObjectStore => objectStore(target.objectStore(name));
        }
        return member(target, key);
      },
    });

  const database = (db: IDBDatabase): IDBDatabase =>
    new Proxy(db, {
      get(target, key) {
        if (key === 'transaction') {
          return (names: string | string[], mode?: IDBTransactionMode): IDBTransaction =>
            transaction(target.transaction(names, mode));
        }
        return member(target, key);
      },
    });

  return {
    reads,
    factory: {
      open: (name: string, version?: number): IDBOpenDBRequest =>
        new Proxy(inner.open(name, version), {
          get(target, key) {
            if (key !== 'result') return member(target, key);
            const opened = member(target, key) as IDBDatabase | null;
            return opened ? database(opened) : opened;
          },
          set(target, key, value) {
            return Reflect.set(target, key, value);
          },
        }),
      deleteDatabase: inner.deleteDatabase.bind(inner),
    } as unknown as IDBFactory,
  };
}

/**
 * The real factory, failing a versionchange transaction partway through.
 *
 * An upgrade can die halfway — a corrupted record, a browser that refuses the
 * transaction — and when it does the open request errors and leaves a database
 * that can never be opened again. `options.always` fails every attempt; without
 * it only the first, which is what a successful rebuild looks like.
 */
function abortingUpgradeFactory(
  inner: IDBFactory,
  options: { always?: boolean } = {}
): { factory: IDBFactory; state: { opens: number; deletes: number; failures: number } } {
  const state = { opens: 0, deletes: 0, failures: 0 };
  const failing = () => options.always === true || state.failures === 0;

  return {
    state,
    factory: {
      open: (name: string, version?: number): IDBOpenDBRequest => {
        state.opens++;
        const request = inner.open(name, version);
        return new Proxy(request, {
          set(target, key, value) {
            if (key === 'onupgradeneeded' && failing()) {
              state.failures++;
              target.onupgradeneeded = (event: IDBVersionChangeEvent) => {
                // Let the upgrade create its stores and start copying, then
                // fail: the transaction aborts exactly as it would on a real
                // error, and nothing it wrote survives.
                (value as (e: IDBVersionChangeEvent) => void)(event);
                throw new Error('the upgrade failed');
              };
              return true;
            }
            return Reflect.set(target, key, value);
          },
        });
      },
      deleteDatabase: (name: string): IDBOpenDBRequest => {
        state.deletes++;
        return inner.deleteDatabase(name);
      },
    } as unknown as IDBFactory,
  };
}

/** A property of an IndexedDB object, with its methods bound to the real one. */
function member(target: object, key: string | symbol): unknown {
  const value = Reflect.get(target, key, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

/** The error IndexedDB refuses a write for space with. */
function quotaError(): Error {
  const error = new Error('the disk is full');
  error.name = 'QuotaExceededError';
  return error;
}

/**
 * The schema a cache of the given version leaves on disk.
 *
 * Version 1 is what an older extension wrote: one `audio` store with a
 * timestamp index. Version 2 adds `meta` and drops the audio index. Opening an
 * existing database at a lower version throws, so callers writing through this
 * helper use the current version and the migration tests ask for 1 explicitly.
 */
async function openRaw(
  factory: IDBFactory,
  dbName: string,
  version = DB_VERSION
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(dbName, version);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(AUDIO)) {
        const store = db.createObjectStore(AUDIO, { keyPath: 'key' });
        if (version < 2) store.createIndex('timestamp', 'timestamp');
      }
      if (version >= 2 && !db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: 'key' }).createIndex('timestamp', 'timestamp');
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('the store is blocked'));
  });
}

/** Run one transaction to completion; the fill callback issues the requests. */
function runTransaction(
  db: IDBDatabase,
  stores: string[],
  fill: (tx: IDBTransaction) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    fill(tx);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Write one audio row the way a version 1 cache would have. */
async function writeV1(
  factory: IDBFactory,
  dbName: string,
  record: Record<string, unknown>
): Promise<void> {
  const db = await openRaw(factory, dbName, 1);
  await runTransaction(db, [AUDIO], (tx) => {
    tx.objectStore(AUDIO).put(record);
  });
  db.close();
}

/** The summary a record of these bytes and this age would have. */
function summaryOf(record: Record<string, unknown>): Record<string, unknown> {
  return {
    key: record.key,
    bytes: record.audio instanceof ArrayBuffer ? record.audio.byteLength : 0,
    timestamp: typeof record.timestamp === 'number' ? record.timestamp : 0,
  };
}

/** Write a record around the cache's API, both stores in one transaction. */
async function writeRaw(
  factory: IDBFactory,
  dbName: string,
  record: Record<string, unknown>
): Promise<void> {
  const db = await openRaw(factory, dbName);
  await runTransaction(db, [AUDIO, META], (tx) => {
    tx.objectStore(AUDIO).put(record);
    tx.objectStore(META).put(summaryOf(record));
  });
  db.close();
}

/** Write an audio row with no summary beside it, the way a bug would. */
async function writeAudioOnly(
  factory: IDBFactory,
  dbName: string,
  record: Record<string, unknown>
): Promise<void> {
  const db = await openRaw(factory, dbName);
  await runTransaction(db, [AUDIO], (tx) => {
    tx.objectStore(AUDIO).put(record);
  });
  db.close();
}

/** The primary keys a store holds, sorted. */
async function keysOf(factory: IDBFactory, dbName: string, store: string): Promise<string[]> {
  const db = await openRaw(factory, dbName);
  const request = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return keys.map(String).sort();
}

/** One audio record, read around the cache's API. */
async function readAudioRecord(
  factory: IDBFactory,
  dbName: string,
  key: string
): Promise<Record<string, unknown> | undefined> {
  const db = await openRaw(factory, dbName);
  const request = db.transaction(AUDIO, 'readonly').objectStore(AUDIO).get(key);
  const record = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return record;
}

/** Every summary row, keyed by entry key. */
async function readMeta(
  factory: IDBFactory,
  dbName: string
): Promise<Record<string, Record<string, unknown>>> {
  const db = await openRaw(factory, dbName);
  const request = db.transaction(META, 'readonly').objectStore(META).getAll();
  const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();

  const keyed: Record<string, Record<string, unknown>> = {};
  for (const row of rows) keyed[String(row.key)] = row;
  return keyed;
}

/** The index names a store carries. */
async function indexesOf(factory: IDBFactory, dbName: string, store: string): Promise<string[]> {
  const db = await openRaw(factory, dbName);
  const names = Array.from(db.transaction(store, 'readonly').objectStore(store).indexNames);
  db.close();
  return names.sort();
}

/**
 * The two stores must describe the same entries.
 *
 * A key in `audio` without a summary is uncounted and un-evictable; a summary
 * without audio is bytes the cache reports for nothing. Every path that reads
 * or writes either store keeps them in one transaction, so they agree.
 */
async function expectConsistentStores(factory: IDBFactory, dbName = DB_NAME): Promise<void> {
  expect(await keysOf(factory, dbName, META)).toEqual(await keysOf(factory, dbName, AUDIO));
}

/** Empty the store behind a cache's back, the way the settings panel does. */
async function emptyStore(factory: IDBFactory, dbName: string): Promise<void> {
  const panel = new L2Cache({ factory, dbName });
  await panel.clear();
  panel.close();
}

describe('L1Cache', () => {
  it('returns what it stored', () => {
    const cache = new L1Cache(1024);
    const stored = result();
    cache.put('a', stored);

    expect(cache.get('a')).toBe(stored);
    expect(cache.size).toBe(8);
    expect(cache.count).toBe(1);
  });

  it('misses on an unknown key', () => {
    expect(new L1Cache(1024).get('nope')).toBeUndefined();
  });

  it('evicts the least recently used entry', () => {
    const cache = new L1Cache(10);
    cache.put('a', result(4));
    cache.put('b', result(4));
    cache.put('c', result(4));

    expect(cache.count).toBe(2);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeDefined();
    expect(cache.get('c')).toBeDefined();
  });

  it('keeps a read entry alive', () => {
    const cache = new L1Cache(10);
    cache.put('a', result(4));
    cache.put('b', result(4));
    cache.get('a');
    cache.put('c', result(4));

    expect(cache.get('a')).toBeDefined();
    expect(cache.get('b')).toBeUndefined();
  });

  it('does not double count a key that is replaced', () => {
    const cache = new L1Cache(1024);
    cache.put('a', result(4));
    cache.put('a', result(4));

    expect(cache.count).toBe(1);
    expect(cache.size).toBe(4);
  });

  it('refuses an entry that could never fit', () => {
    const cache = new L1Cache(10);
    cache.put('big', result(64));

    expect(cache.get('big')).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('empties on clear', () => {
    const cache = new L1Cache(1024);
    cache.put('a', result());
    cache.clear();

    expect(cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});

describe('L2Cache', () => {
  let cache: L2Cache;
  let factory: IDBFactory;

  beforeEach(() => {
    factory = memoryFactory();
    cache = new L2Cache({ factory, dbName: DB_NAME });
  });

  // Tests here freeze `Date.now` to order entries; leaving that mock behind
  // would hand a stopped clock to everything that runs after them.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips audio, mime and timings', async () => {
    await cache.put('a', result(16, { durationMs: 1234, timings: TIMINGS }));
    const stored = await cache.get('a');

    expect(stored?.mime).toBe('audio/mpeg');
    expect(stored?.durationMs).toBe(1234);
    expect(stored?.audio.byteLength).toBe(16);
    expect(stored?.timings).toEqual(TIMINGS);
    await expectConsistentStores(factory);
  });

  it('omits timings when the provider reported none', async () => {
    await cache.put('a', result());
    expect((await cache.get('a'))?.timings).toBeUndefined();
  });

  it('misses on an unknown key', async () => {
    expect(await cache.get('nope')).toBeUndefined();
  });

  it('counts what it holds', async () => {
    await cache.put('a', result(8));
    await cache.put('b', result(8));

    expect(cache.size).toBe(16);
    expect(cache.entryCount).toBe(2);
    await expectConsistentStores(factory);
  });

  it('does not double count a key that is replaced', async () => {
    await cache.put('a', result(8));
    await cache.put('a', result(8));

    expect(cache.size).toBe(8);
    expect(cache.entryCount).toBe(1);
    await expectConsistentStores(factory);
  });

  it('measures an existing database when it opens', async () => {
    const factory = memoryFactory();
    const first = new L2Cache({ factory, dbName: 'test-cache' });
    await first.put('a', result(8));
    first.close();

    const second = new L2Cache({ factory, dbName: 'test-cache' });
    await second.init();

    expect(second.size).toBe(8);
    expect(second.entryCount).toBe(1);
    expect((await second.get('a'))?.audio.byteLength).toBe(8);
    await expectConsistentStores(factory);
  });

  it('measures only the summaries, never the audio records', async () => {
    const inner = memoryFactory();
    const seed = new L2Cache({ factory: inner, dbName: DB_NAME });
    await seed.put('a', result(8));
    await seed.put('b', result(16));
    seed.close();

    const { factory, reads } = recordingFactory(inner);
    const cache = new L2Cache({ factory, dbName: DB_NAME });
    await cache.init();
    const afterInit = [...reads];
    const usage = await cache.usage();

    expect(usage).toEqual({ bytes: 24, entries: 2 });
    // Counting is the whole job: the audio buffers must stay on disk. On a full
    // cache this was hundreds of megabytes deserialized on every panel open.
    expect(reads.filter((read) => read.startsWith(`${AUDIO}:`))).toEqual([]);
    // It measured, rather than skipping the pass and trusting a counter.
    expect(afterInit.length).toBeGreaterThan(0);
    expect(afterInit.every((read) => read.startsWith(`${META}:`))).toBe(true);
  });

  it('copies a version 1 store into the summaries', async () => {
    const clock = { now: 90 * DAY };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const factory = memoryFactory();
    const old = clock.now - 5 * DAY;
    await writeV1(factory, DB_NAME, storedRecord('a', 8, old));
    await writeV1(factory, DB_NAME, storedRecord('b', 16, old + 1_000));
    // A row with no usable key: `get()` cannot address it and the old measure
    // never counted its key, so the migration reclaims it instead of leaving
    // an entry nothing can ever find.
    await writeV1(factory, DB_NAME, { key: 42, audio: new ArrayBuffer(32), timestamp: old });

    const cache = new L2Cache({ factory, dbName: DB_NAME });
    await cache.init();

    expect(await readMeta(factory, DB_NAME)).toEqual({
      a: { key: 'a', bytes: 8, timestamp: old },
      b: { key: 'b', bytes: 16, timestamp: old + 1_000 },
    });
    expect(await keysOf(factory, DB_NAME, AUDIO)).toEqual(['a', 'b']);
    // The audio store's index has no reader left; the summary's has the only one.
    expect(await indexesOf(factory, DB_NAME, AUDIO)).toEqual([]);
    expect(await indexesOf(factory, DB_NAME, META)).toEqual(['timestamp']);

    // The same bytes the old measure reported, the same entries, still readable.
    expect(cache.size).toBe(24);
    expect(cache.entryCount).toBe(2);
    expect(await cache.usage()).toEqual({ bytes: 24, entries: 2 });
    expect((await cache.get('a'))?.audio.byteLength).toBe(8);
    expect((await cache.get('b'))?.audio.byteLength).toBe(16);
    await expectConsistentStores(factory);
  });

  it('treats an audio row without a summary as a miss and reclaims it', async () => {
    const factory = memoryFactory();
    await writeAudioOnly(factory, DB_NAME, storedRecord('orphan', 8, Date.now()));

    const cache = new L2Cache({ factory, dbName: DB_NAME });
    expect(await cache.get('orphan')).toBeUndefined();

    // Nothing counts or evicts a row with no summary, so keeping it would be
    // uncounted bytes on disk forever.
    expect(await keysOf(factory, DB_NAME, AUDIO)).toEqual([]);
    expect(cache.size).toBe(0);
    expect(cache.entryCount).toBe(0);
    expect(await cache.usage()).toEqual({ bytes: 0, entries: 0 });
  });

  it('empties on clear', async () => {
    await cache.put('a', result(8));
    await cache.clear();

    expect(await cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.entryCount).toBe(0);
    await expectConsistentStores(factory);
  });

  it('drops malformed records instead of failing', async () => {
    const factory = memoryFactory();
    const raw = new L2Cache({ factory, dbName: 'test-cache' });
    await raw.init();
    await writeRaw(factory, 'test-cache', { key: 'bad', audio: 'not audio', mime: 'audio/mpeg' });

    expect(await raw.get('bad')).toBeUndefined();
  });

  it('keeps well-formed timings and drops the rest', async () => {
    const factory = memoryFactory();
    const raw = new L2Cache({ factory, dbName: 'test-cache' });
    await raw.init();
    await writeRaw(factory, 'test-cache', {
      key: 'mixed',
      audio: new ArrayBuffer(4),
      mime: 'audio/mpeg',
      durationMs: 10,
      timings: [
        TIMINGS[0],
        { charStart: 'x', charEnd: 1, startMs: 0, endMs: 1 },
        null,
        { charStart: 1, charEnd: 2, startMs: Number.NaN, endMs: 3 },
      ],
    });

    expect((await raw.get('mixed'))?.timings).toEqual(TIMINGS);
  });

  it('counts a stored record it cannot measure as zero bytes', async () => {
    const factory = memoryFactory();
    // The timestamp is what keeps the record from being swept as ancient on
    // open; what it cannot do is make the audio parse.
    await writeRaw(factory, 'test-cache', {
      key: 'bad',
      audio: 'not audio',
      timestamp: Date.now(),
    });

    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.init();

    expect(cache.entryCount).toBe(1);
    expect(cache.size).toBe(0);
  });

  it('opens the database only once for two concurrent callers', async () => {
    const factory = memoryFactory();
    const open = vi.spyOn(factory, 'open');
    const cache = new L2Cache({ factory, dbName: 'test-cache' });

    await Promise.all([cache.init(), cache.init(), cache.put('a', result(8))]);

    expect(open).toHaveBeenCalledTimes(1);
    expect((await cache.get('a'))?.audio.byteLength).toBe(8);
  });

  it('does not keep a connection whose measurement failed', async () => {
    const inner = memoryFactory();
    const open = vi.spyOn(inner, 'open');
    const { factory } = brokenFactory(inner, { measureUnreadable: true });
    const cache = new L2Cache({ factory, dbName: 'test-cache' });

    await expect(cache.init()).rejects.toThrow('the store is unreadable');
    // The half-opened connection was let go of rather than published, so the
    // next call starts over instead of reading through counters that were
    // never seeded.
    await expect(cache.init()).rejects.toThrow('the store is unreadable');

    expect(open).toHaveBeenCalledTimes(2);
  });

  it('refuses a record that could never fit', async () => {
    const clock = { now: 1_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const small = new L2Cache({ factory: memoryFactory(), dbName: 'test-cache', maxBytes: 10 });

    await small.put('kept', result(6));
    clock.now += 1_000;
    await small.put('big', result(64));

    // Mirroring L1: evicting everything else to hold one sentence that the next
    // put would evict again is not a cache. The entry already there survives.
    expect(await small.get('big')).toBeUndefined();
    expect(await small.get('kept')).toBeDefined();
    expect(small.size).toBe(6);
    expect(small.entryCount).toBe(1);
  });

  it('keeps the counters equal to what is on disk when writes overlap', async () => {
    const cache = new L2Cache({
      factory: memoryFactory(),
      dbName: 'test-cache',
      maxBytes: 20,
    });

    await Promise.all([
      cache.put('a', result(8)),
      cache.put('b', result(8)),
      cache.put('c', result(8)),
      cache.expire(DAY),
    ]);

    // Whatever order they ran in, the counters describe the store: no entry was
    // subtracted twice, and none was left uncounted.
    expect(cache.size).toBe(16);
    expect(cache.entryCount).toBe(2);
    expect(await cache.usage()).toEqual({ bytes: 16, entries: 2 });
  });

  it('evicts the coldest entries and writes again when the disk is full', async () => {
    const inner = memoryFactory();
    const seed = new L2Cache({ factory: inner, dbName: 'test-cache', maxBytes: 100 });
    await seed.put('cold', result(8));
    seed.close();

    // The budget is not the size the browser is willing to store: this write is
    // refused for space while the store is well under `maxBytes`.
    const { factory, state } = brokenFactory(inner, { refuseWrites: 1 });
    const cache = new L2Cache({ factory, dbName: 'test-cache', maxBytes: 100 });

    await cache.put('warm', result(8));

    expect(state.writes).toBe(0);
    expect((await cache.get('warm'))?.audio.byteLength).toBe(8);
    // Room was made by dropping the coldest entry, not the sentence just spoken.
    expect(await cache.get('cold')).toBeUndefined();
    expect(cache.entryCount).toBe(1);
    expect(cache.size).toBe(8);
    await expectConsistentStores(inner);
  });

  it('stores nothing when the summary cannot be written', async () => {
    const inner = memoryFactory();
    const { factory } = brokenFactory(inner, { failMetaWrites: true });
    const cache = new L2Cache({ factory, dbName: DB_NAME });

    await expect(cache.put('a', result(8))).rejects.toThrow('the summary could not be stored');

    // The audio was written first, but it was written in the same transaction:
    // the failure rolled it back, so no record is left uncounted.
    expect(await keysOf(inner, DB_NAME, AUDIO)).toEqual([]);
    expect(await keysOf(inner, DB_NAME, META)).toEqual([]);
    expect(cache.size).toBe(0);
  });

  it('returns a record even when its freshness cannot be written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { factory, state } = brokenFactory(memoryFactory());
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.put('a', result(8));

    // The read is a read; only the timestamp it would refresh is lost.
    state.writes = 1;

    expect((await cache.get('a'))?.audio.byteLength).toBe(8);
    expect(state.writes).toBe(0);
    expect(warn).toHaveBeenCalled();
  });

  it('evicts by the summary timestamp, so an entry that was read survives', async () => {
    const clock = { now: 1_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: DB_NAME, maxBytes: 20 });

    await cache.put('a', result(8));
    clock.now += 1_000;
    await cache.put('b', result(8));

    clock.now += 1_000;
    expect(await cache.get('a')).toBeDefined();

    // The read moved the summary's timestamp and left the audio alone: the
    // record is not rewritten to carry a timestamp no path reads any more.
    const meta = await readMeta(factory, DB_NAME);
    expect(meta.a).toMatchObject({ bytes: 8, timestamp: clock.now });
    expect(meta.b).toMatchObject({ bytes: 8, timestamp: 2_000 });
    expect(await readAudioRecord(factory, DB_NAME, 'a')).not.toHaveProperty('timestamp');

    clock.now += 1_000;
    await cache.put('c', result(8));

    // Coldest first: `b` was never read, `a` was, so `a` outlives it.
    expect(await cache.get('a')).toBeDefined();
    expect(await cache.get('b')).toBeUndefined();
    expect(cache.size).toBe(16);
    await expectConsistentStores(factory);
  });

  it('lets another document upgrade the store', async () => {
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.put('a', result(8));

    // A newer version only opens once every older connection has let go; a
    // connection that holds on blocks it for as long as this document lives.
    const upgrade = new Promise<void>((resolve, reject) => {
      const open = factory.open('test-cache', 3);
      open.onupgradeneeded = () => {};
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
      open.onblocked = () => reject(new Error('the upgrade is blocked'));
    });

    await upgrade;
  });

  it('rebuilds a database whose upgrade failed, and only once', async () => {
    const inner = memoryFactory();
    const { factory, state } = abortingUpgradeFactory(inner);
    const cache = new L2Cache({ factory, dbName: DB_NAME });

    await expect(cache.init()).resolves.toBeUndefined();
    await cache.put('a', result(8));

    // The store is disposable: one rebuild, and the cache works again.
    expect((await cache.get('a'))?.audio.byteLength).toBe(8);
    expect(state.opens).toBe(2);
    expect(state.deletes).toBe(1);
    expect(state.failures).toBe(1);
    await expectConsistentStores(inner);
  });

  it('gives up after rebuilding a database that fails to upgrade again', async () => {
    const { factory, state } = abortingUpgradeFactory(memoryFactory(), { always: true });
    const cache = new L2Cache({ factory, dbName: DB_NAME });

    await expect(cache.init()).rejects.toThrow(/abort/i);

    // One rebuild, never a loop: a store that cannot be built is reported.
    expect(state.opens).toBe(2);
    expect(state.deletes).toBe(1);
    expect(state.failures).toBe(2);
  });

  it('rebuilds a database that cannot be opened, once', async () => {
    const { factory, state } = failingFactory('error');
    const cache = new L2Cache({ factory, dbName: 'test-cache' });

    await expect(cache.init()).rejects.toThrow('the disk is full');

    expect(state.opens).toBe(2);
    expect(state.deletes).toBe(1);
  });

  it('reports a database another document is holding open', async () => {
    const { factory, state } = failingFactory('blocked');
    const cache = new L2Cache({ factory, dbName: 'test-cache' });

    await expect(cache.init()).rejects.toThrow('blocked by another open document');

    // A blocked open is not a broken store, and deleting it would block on the
    // same document that is holding it.
    expect(state.opens).toBe(1);
    expect(state.deletes).toBe(0);
  });

  it('prunes the oldest entries when it runs out of budget', async () => {
    const clock = { now: 1_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const factory = memoryFactory();
    const small = new L2Cache({ factory, dbName: 'test-cache', maxBytes: 10 });

    await small.put('a', result(6));
    clock.now += 1_000;
    await small.put('b', result(6));

    expect(await small.get('a')).toBeUndefined();
    expect(await small.get('b')).toBeDefined();
    expect(small.size).toBe(6);
    expect(small.entryCount).toBe(1);
    await expectConsistentStores(factory);
  });

  it('reports the usage of the store as it is on disk', async () => {
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.put('a', result(8));
    await cache.put('b', result(16));

    expect(await cache.usage()).toEqual({ bytes: 24, entries: 2 });
  });

  it('repairs its counters when another connection emptied the store', async () => {
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.put('a', result(8));

    // The settings panel holds its own connection to the same store and can
    // clear it while this instance is still counting what used to be there.
    const panel = new L2Cache({ factory, dbName: 'test-cache' });
    await panel.clear();
    panel.close();

    expect(await cache.usage()).toEqual({ bytes: 0, entries: 0 });
    // Without the repair the next `prune()` would evict entries to make room
    // for bytes that are no longer there.
    expect(cache.size).toBe(0);
    expect(cache.entryCount).toBe(0);
  });

  it('prunes down to a smaller budget when it changes', async () => {
    const clock = { now: 1_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const cache = new L2Cache({ factory: memoryFactory(), dbName: 'test-cache', maxBytes: 100 });

    await cache.put('a', result(8));
    clock.now += 1_000;
    await cache.put('b', result(8));

    await cache.setMaxBytes(8);

    expect(await cache.get('a')).toBeUndefined();
    expect(await cache.get('b')).toBeDefined();
    expect(cache.size).toBe(8);
    expect(cache.entryCount).toBe(1);
  });

  it('ignores a budget that is not a usable size', async () => {
    await cache.put('a', result(8));

    await cache.setMaxBytes(Number.NaN);
    await cache.setMaxBytes(-1);

    // Emptying the store because a preference could not be read is worse than
    // keeping the budget that is already in force.
    expect(await cache.get('a')).toBeDefined();
  });

  it('drops the entries older than the cutoff', async () => {
    const clock = { now: 90 * DAY };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await writeRaw(factory, 'test-cache', storedRecord('old', 8, clock.now - 2_000));
    await writeRaw(factory, 'test-cache', storedRecord('new', 16, clock.now - 500));
    await cache.init();

    await cache.expire(1_000);

    expect(await cache.get('old')).toBeUndefined();
    expect(await cache.get('new')).toBeDefined();
    expect(cache.size).toBe(16);
    expect(cache.entryCount).toBe(1);
    await expectConsistentStores(factory);
  });

  it('drops month-old entries as it opens', async () => {
    const clock = { now: 90 * DAY };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const factory = memoryFactory();
    await writeRaw(factory, 'test-cache', storedRecord('stale', 8, clock.now - (30 * DAY + 1)));
    await writeRaw(factory, 'test-cache', storedRecord('fresh', 8, clock.now - (30 * DAY - 1)));

    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.init();

    expect(await cache.get('stale')).toBeUndefined();
    expect(await cache.get('fresh')).toBeDefined();
    expect(cache.size).toBe(8);
    expect(cache.entryCount).toBe(1);
    await expectConsistentStores(factory);
  });

  it('keeps an entry that is read, even when it was written long ago', async () => {
    const clock = { now: 90 * DAY };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await writeRaw(factory, 'test-cache', storedRecord('read', 8, clock.now - 5 * DAY));
    await cache.init();

    clock.now += 4 * DAY;
    await cache.get('read');
    await cache.expire(DAY);

    // Reading is what keeps an entry alive: without the touch its timestamp is
    // still nine days old, and four of those days of reads would count for it.
    expect(await cache.get('read')).toBeDefined();
    expect(cache.entryCount).toBe(1);
    await expectConsistentStores(factory);
  });
});

describe('CacheManager.computeKey', () => {
  let cache: CacheManager;

  beforeEach(() => {
    cache = new CacheManager({ factory: memoryFactory(), dbName: 'test-cache' });
  });

  it('is stable for the same text, voice and config', async () => {
    const first = await cache.computeKey({ text: 'hi', voiceId: 'v', config: DASHSCOPE });
    const second = await cache.computeKey({ text: 'hi', voiceId: 'v', config: DASHSCOPE });

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores credentials, which do not change the audio', async () => {
    const first = await cache.computeKey({ text: 'hi', voiceId: 'v', config: DASHSCOPE });
    const second = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { ...DASHSCOPE, apiKey: 'another-secret' },
    });

    expect(first).toBe(second);
  });

  it.each([
    ['the text', { text: 'different' }],
    ['the voice', { voiceId: 'other' }],
  ])('changes when %s changes', async (_label, change) => {
    const base = await cache.computeKey({ text: 'hi', voiceId: 'v', config: DASHSCOPE });
    const other = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: DASHSCOPE,
      ...change,
    });

    expect(other).not.toBe(base);
  });

  it('changes when the model changes', async () => {
    const base = await cache.computeKey({ text: 'hi', voiceId: 'v', config: DASHSCOPE });
    const other = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { ...DASHSCOPE, model: 'qwen-tts' },
    });

    expect(other).not.toBe(base);
  });

  it('does not care about the order of voice settings', async () => {
    const eleven = (settings: Record<string, unknown>): ProviderConfig => ({
      provider: 'elevenlabs',
      apiKey: 'k',
      voiceSettings: settings,
    });

    const first = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: eleven({ stability: 0.5, similarity: 0.75 }),
    });
    const second = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: eleven({ similarity: 0.75, stability: 0.5 }),
    });

    expect(first).toBe(second);
  });

  it('separates two self-hosted servers', async () => {
    const server = (baseUrl: string): ProviderConfig => ({ provider: 'openai-compat', baseUrl });

    const first = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: server('http://a/v1'),
    });
    const second = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: server('http://b/v1'),
    });

    expect(first).not.toBe(second);
  });

  it('separates two providers configured the same way', async () => {
    const browser = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { provider: 'browser', lang: 'en-US' },
    });
    const dashscope = await cache.computeKey({ text: 'hi', voiceId: 'v', config: DASHSCOPE });

    expect(browser).not.toBe(dashscope);
  });

  it('separates two Volcengine resources', async () => {
    const volc = (resourceId: VolcengineResourceId): ProviderConfig => ({
      provider: 'volcengine',
      apiKey: 'k',
      resourceId,
    });

    const first = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: volc('seed-tts-1.0'),
    });
    const second = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: volc('seed-tts-2.0'),
    });

    expect(first).not.toBe(second);
  });

  it('separates two Azure output formats', async () => {
    const azure = (outputFormat: string): ProviderConfig => ({
      provider: 'azure',
      subscriptionKey: 'k',
      region: 'eastasia',
      outputFormat,
    });

    const first = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: azure('audio-24khz-48kbitrate-mono-mp3'),
    });
    const second = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: azure('audio-16khz-32kbitrate-mono-mp3'),
    });

    expect(first).not.toBe(second);
  });

  it('separates two Azure regions', async () => {
    // Added when the region entered the identity: it selects the endpoint the
    // request goes to, and the voices a resource offers are region-scoped.
    // (The old key ignored it; Azure clips cached before this change miss once.)
    const azure = (region: string): ProviderConfig => ({
      provider: 'azure',
      subscriptionKey: 'k',
      region,
    });

    const first = await cache.computeKey({ text: 'hi', voiceId: 'v', config: azure('eastasia') });
    const second = await cache.computeKey({ text: 'hi', voiceId: 'v', config: azure('westus') });

    expect(first).not.toBe(second);
  });
});

describe('CacheManager.computeKey and the endpoint', () => {
  let cache: CacheManager;

  beforeEach(() => {
    cache = new CacheManager({ factory: memoryFactory(), dbName: 'test-cache' });
  });

  it('keeps the key of a config that never touched the base URL', async () => {
    // These digests are what the identity produced before a custom host was
    // folded in. Every clip already in a user's cache is stored under them, so
    // a default config has to keep hashing to the same key — the field is only
    // added when the URL points somewhere other than the provider's own host.
    const keys = {
      dashscope: await cache.computeKey({
        text: 'hi',
        voiceId: 'v',
        config: { provider: 'dashscope', apiKey: 'k', model: 'cosyvoice-v3-flash' },
      }),
      volcengine: await cache.computeKey({
        text: 'hi',
        voiceId: 'v',
        config: { provider: 'volcengine', apiKey: 'k', resourceId: 'seed-tts-1.0' },
      }),
      elevenlabs: await cache.computeKey({
        text: 'hi',
        voiceId: 'v',
        config: { provider: 'elevenlabs', apiKey: 'k', model: 'eleven_multilingual_v2' },
      }),
    };

    expect(keys).toEqual({
      dashscope: 'd85cc86fc7291b4c79b48178297cb61397695a2625a7f77009f5547824d14421',
      volcengine: 'adec6ff4ac2bae5453b139669bfeed2d0e4756961cb9cc93be53db6c2a245289',
      elevenlabs: 'f25d6c123be137c7f3802972949fa5007e882867e65a2121cc77c426cb5799e6',
    });
  });

  it('keeps the key when the base URL is written out as the provider default', async () => {
    const plain = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { provider: 'elevenlabs', apiKey: 'k' },
    });
    const explicit = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { provider: 'elevenlabs', apiKey: 'k', baseUrl: 'https://api.elevenlabs.io' },
    });

    expect(explicit).toBe(plain);
  });

  it.each([
    ['volcengine', { provider: 'volcengine', apiKey: 'k' }],
    ['dashscope', { provider: 'dashscope', apiKey: 'k' }],
    ['elevenlabs', { provider: 'elevenlabs', apiKey: 'k' }],
  ] as const)('separates two %s proxies', async (_name, config) => {
    const first = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { ...config, baseUrl: 'https://proxy-a.example.com' },
    });
    const second = await cache.computeKey({
      text: 'hi',
      voiceId: 'v',
      config: { ...config, baseUrl: 'https://proxy-b.example.com' },
    });

    expect(first).not.toBe(second);
  });
});

describe('CacheManager', () => {
  let factory: IDBFactory;
  let cache: CacheManager;

  beforeEach(() => {
    factory = memoryFactory();
    cache = new CacheManager({ factory, dbName: 'test-cache' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens the database through the manager', async () => {
    await cache.init();
    await cache.put('a', result(8));

    expect(await cache.usage()).toEqual({ bytes: 8, entries: 1 });
  });

  it('promotes an L2 hit into L1', async () => {
    // Written around the cache, so the first read can only be a store hit.
    await writeRaw(factory, 'test-cache', storedRecord('a', 8, Date.now()));

    const found = await cache.get('a');
    expect(found?.audio.byteLength).toBe(8);

    // The promotion is what answers now that the store is gone behind us.
    await emptyStore(factory, 'test-cache');
    expect(await cache.get('a')).toBe(found);
  });

  it('prefers L1 over L2', async () => {
    const memoryOnly = result(4);
    await cache.put('a', memoryOnly);
    // Nothing is left in the store: an answer can only come from memory.
    await emptyStore(factory, 'test-cache');

    expect(await cache.get('a')).toBe(memoryOnly);
  });

  it('writes both layers on put', async () => {
    const stored = result(8);
    await cache.put('a', stored);

    // A second manager has a memory layer of its own, so this hit is the store's.
    const other = new CacheManager({ factory, dbName: 'test-cache' });
    expect(await other.get('a')).toBeDefined();

    // And the memory layer alone still answers once the store is emptied.
    await emptyStore(factory, 'test-cache');
    expect(await cache.get('a')).toBe(stored);
  });

  it('misses when neither layer has the key', async () => {
    expect(await cache.get('nope')).toBeUndefined();
  });

  it('clears the memory layer without touching the store', async () => {
    await cache.put('a', result(8));

    cache.clearL1();

    // The read falls through to the store, which still has its copy.
    expect(await cache.get('a')).toBeDefined();
    const other = new CacheManager({ factory, dbName: 'test-cache' });
    expect(await other.get('a')).toBeDefined();
  });

  it('clears both layers at once', async () => {
    await cache.put('a', result(8));

    await cache.clear();

    // L1 is consulted before L2, so a miss here means neither layer has it.
    expect(await cache.get('a')).toBeUndefined();
    expect(await cache.usage()).toEqual({ bytes: 0, entries: 0 });
  });

  it('reports the usage of the durable layer', async () => {
    await cache.put('a', result(8));

    expect(await cache.usage()).toEqual({ bytes: 8, entries: 1 });
  });

  it('forwards a new budget to the durable layer', async () => {
    const clock = { now: 1_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const managed = new CacheManager({
      factory: memoryFactory(),
      dbName: 'test-cache',
      maxBytes: 100,
    });
    await managed.put('a', result(8));
    clock.now += 1_000;
    await managed.put('b', result(8));

    await managed.setMaxBytes(8);

    expect(await managed.usage()).toEqual({ bytes: 8, entries: 1 });
  });

  it('stops writing to the store when persistence is turned off', async () => {
    const stored = result(8);
    await cache.put('a', stored);

    await cache.setPersist(false);

    // What "off" clears is the durable half; the memory half is the point of
    // turning it off, so the sentence just heard is still there.
    const other = new CacheManager({ factory, dbName: 'test-cache' });
    expect(await other.get('a')).toBeUndefined();
    expect(await cache.get('a')).toBe(stored);

    await cache.put('b', result(8));
    expect(await other.get('b')).toBeUndefined();
    expect(await cache.get('b')).toBeDefined();
  });

  it('does not read the store while persistence is off', async () => {
    await cache.setPersist(false);
    // A record an earlier version of the extension left behind.
    await writeRaw(factory, 'test-cache', storedRecord('stale', 8, Date.now()));

    expect(await cache.get('stale')).toBeUndefined();
  });

  it('writes to the store again when persistence is turned back on', async () => {
    await cache.setPersist(false);

    await cache.setPersist(true);
    await cache.put('a', result(8));

    const other = new CacheManager({ factory, dbName: 'test-cache' });
    expect(await other.get('a')).toBeDefined();
  });
});
