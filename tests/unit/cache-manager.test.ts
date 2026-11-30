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
 * than hang.
 */
function failingFactory(mode: 'error' | 'blocked'): IDBFactory {
  const request = {
    error: mode === 'error' ? new Error('the disk is full') : null,
    onsuccess: null as (() => void) | null,
    onerror: null as ((event: Event) => void) | null,
    onblocked: null as ((event: Event) => void) | null,
    onupgradeneeded: null as (() => void) | null,
  };

  return {
    open: () => {
      // The caller attaches its handlers synchronously after this returns.
      setTimeout(() => {
        if (mode === 'error') request.onerror?.(new Event('error'));
        else request.onblocked?.(new Event('blocked'));
      }, 0);
      return request;
    },
  } as unknown as IDBFactory;
}

/**
 * The real factory with one of a full disk's failures injected.
 *
 * Nothing in fake-indexeddb simulates a store that cannot grow, or one that
 * cannot be read, and the recovery paths are only reachable by refusing a
 * request the way a browser does. `refusePuts` counts writes that fail with
 * `QuotaExceededError`; `measureUnreadable` makes every read-only transaction
 * fail, which is the only way to leave `init()` half done.
 *
 * The returned `state` is shared with every connection the factory opens, so a
 * test can also arm a failure after seeding a record.
 */
function brokenFactory(
  inner: IDBFactory,
  options: { refusePuts?: number; measureUnreadable?: boolean } = {}
): { factory: IDBFactory; state: { puts: number } } {
  const state = { puts: options.refusePuts ?? 0 };

  const objectStore = (store: IDBObjectStore): IDBObjectStore =>
    new Proxy(store, {
      get(target, key) {
        if (key === 'put') {
          return (value: unknown, keyPath?: IDBValidKey): IDBRequest => {
            if (state.puts > 0) {
              state.puts--;
              // A refusal happens instead of the write, never alongside it.
              throw quotaError();
            }
            return target.put(value, keyPath);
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
 * Write a record around the cache's API.
 *
 * A half-migrated database, or one written by an older version, is the only
 * way to reach the read-side validation.
 */
async function writeRaw(
  factory: IDBFactory,
  dbName: string,
  record: Record<string, unknown>
): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(dbName, 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('audio', { keyPath: 'key' });
      store.createIndex('timestamp', 'timestamp');
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('audio', 'readwrite');
    tx.objectStore('audio').put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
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

  beforeEach(() => {
    cache = new L2Cache({ factory: memoryFactory(), dbName: 'test-cache' });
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
  });

  it('does not double count a key that is replaced', async () => {
    await cache.put('a', result(8));
    await cache.put('a', result(8));

    expect(cache.size).toBe(8);
    expect(cache.entryCount).toBe(1);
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
  });

  it('empties on clear', async () => {
    await cache.put('a', result(8));
    await cache.clear();

    expect(await cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.entryCount).toBe(0);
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
    await writeRaw(factory, 'test-cache', { key: 'bad', audio: 'not audio' });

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
    const { factory, state } = brokenFactory(inner, { refusePuts: 1 });
    const cache = new L2Cache({ factory, dbName: 'test-cache', maxBytes: 100 });

    await cache.put('warm', result(8));

    expect(state.puts).toBe(0);
    expect((await cache.get('warm'))?.audio.byteLength).toBe(8);
    // Room was made by dropping the coldest entry, not the sentence just spoken.
    expect(await cache.get('cold')).toBeUndefined();
    expect(cache.entryCount).toBe(1);
    expect(cache.size).toBe(8);
  });

  it('returns a record even when its freshness cannot be written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { factory, state } = brokenFactory(memoryFactory());
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.put('a', result(8));

    // The read is a read; only the timestamp it would refresh is lost.
    state.puts = 1;

    expect((await cache.get('a'))?.audio.byteLength).toBe(8);
    expect(state.puts).toBe(0);
    expect(warn).toHaveBeenCalled();
  });

  it('lets another document upgrade the store', async () => {
    const factory = memoryFactory();
    const cache = new L2Cache({ factory, dbName: 'test-cache' });
    await cache.put('a', result(8));

    // A newer version only opens once every older connection has let go; a
    // connection that holds on blocks it for as long as this document lives.
    const upgrade = new Promise<void>((resolve, reject) => {
      const open = factory.open('test-cache', 2);
      open.onupgradeneeded = () => {};
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
      open.onblocked = () => reject(new Error('the upgrade is blocked'));
    });

    await upgrade;
  });

  it('reports a database that cannot be opened', async () => {
    const cache = new L2Cache({ factory: failingFactory('error'), dbName: 'test-cache' });

    await expect(cache.init()).rejects.toThrow('the disk is full');
  });

  it('reports a database another document is holding open', async () => {
    const cache = new L2Cache({ factory: failingFactory('blocked'), dbName: 'test-cache' });

    await expect(cache.init()).rejects.toThrow('blocked by another open document');
  });

  it('prunes the oldest entries when it runs out of budget', async () => {
    const clock = { now: 1_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const small = new L2Cache({ factory: memoryFactory(), dbName: 'test-cache', maxBytes: 10 });

    await small.put('a', result(6));
    clock.now += 1_000;
    await small.put('b', result(6));

    expect(await small.get('a')).toBeUndefined();
    expect(await small.get('b')).toBeDefined();
    expect(small.size).toBe(6);
    expect(small.entryCount).toBe(1);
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

  it('ignores an Azure region, which does not change the audio', async () => {
    const azure = (region: string): ProviderConfig => ({
      provider: 'azure',
      subscriptionKey: 'k',
      region,
    });

    const first = await cache.computeKey({ text: 'hi', voiceId: 'v', config: azure('eastasia') });
    const second = await cache.computeKey({ text: 'hi', voiceId: 'v', config: azure('westus') });

    expect(first).toBe(second);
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
