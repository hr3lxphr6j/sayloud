import { describe, expect, it, vi } from 'vitest';
import { PlaybackEngine } from '~/lib/playback-engine';
import type { EngineEvent, SessionSnapshot } from '~/lib/protocol';
import { type RouterPort, SessionRouter } from '~/lib/router';
import {
  type SessionStorageArea,
  SNAPSHOT_BACKUP_KEY,
  SNAPSHOT_KEY,
  SnapshotStore,
} from '~/lib/snapshot-store';
import type { Speaker, TtsApi, TtsVoiceLike } from '~/lib/speaker';
import { VoiceCache } from '~/lib/voice-cache';

const VOICES: TtsVoiceLike[] = [{ voiceName: 'Samantha', lang: 'en-US' }];

const SNAPSHOT: SessionSnapshot = {
  tabId: 3,
  docId: 'doc-1',
  sentenceCount: 2,
  charsTotal: 24, // 'Hello world.' (12) + 'Goodbye now.' (12)
  index: 1,
  resumeOffset: 0,
  voice: 'Samantha',
  rate: 1,
  charsRead: 12,
};

function fakeTts(): TtsApi {
  return { speak: vi.fn(), stop: vi.fn(), getVoices: vi.fn(async () => VOICES) };
}

function fakeArea(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial));
  let writes = 0;
  const area: SessionStorageArea = {
    async get(key) {
      return { [key]: data.get(key) };
    },
    async set(items) {
      writes += 1;
      for (const [key, value] of Object.entries(items)) {
        // Chrome storage API behavior: setting undefined removes the key
        if (value === undefined) {
          data.delete(key);
        } else {
          data.set(key, value);
        }
      }
    },
    async remove(key) {
      writes += 1;
      data.delete(key);
    },
  };
  return {
    area,
    data,
    /** How many write operations this area has been asked to perform. */
    get writes(): number {
      return writes;
    },
  };
}

function fakeSpeaker() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const speaker: Speaker = {
    speak: vi.fn(),
    stop: vi.fn(),
    on(event, handler) {
      let handlers = listeners.get(event);
      if (!handlers) {
        handlers = new Set();
        listeners.set(event, handlers);
      }
      handlers.add(handler as (payload: unknown) => void);
      return () => {
        handlers.delete(handler as (payload: unknown) => void);
      };
    },
    dispose: vi.fn(),
  };
  return {
    speaker,
    /** Deliver an event, as the browser voice or the cloud document would. */
    fire(event: 'start' | 'word' | 'end', payload?: unknown): void {
      for (const handler of listeners.get(event) ?? []) handler(payload);
    },
  };
}

/** A port the router can talk to, and that a test can send commands through. */
function fakePort(tabId: number) {
  const sent: EngineEvent[] = [];
  let onMessage: ((message: unknown) => void) | null = null;
  const port: RouterPort = {
    senderTabId: tabId,
    postMessage: (message) => sent.push(message),
    onMessage: (handler) => {
      onMessage = handler;
    },
    onDisconnect: () => {},
  };
  return { port, sent, send: (message: unknown): void => onMessage?.(message) };
}

/** Commands reach the engine in a microtask; the tests wait for that turn. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** The whole graph over fakes, wired the way `createApp` wires it. */
function build(initial: Record<string, unknown> = {}) {
  const tts = fakeTts();
  const voices = new VoiceCache(tts);
  const speaker = fakeSpeaker();
  const engine = new PlaybackEngine({
    speaker: speaker.speaker,
    resolveVoice: (lang) => voices.resolve(lang),
  });
  const session = fakeArea(initial);
  const local = fakeArea();
  const snapshots = new SnapshotStore(session.area, local.area);
  const router = new SessionRouter({ engine, snapshots, voices });

  return { tts, voices, engine, router, snapshots, speaker, session, local };
}

describe('SessionRouter.start', () => {
  it('refreshes the voice cache on every start, not only a cold one', async () => {
    const { tts, voices, router } = build();

    await router.start();
    expect(tts.getVoices).toHaveBeenCalledTimes(1);
    expect(voices.isEmpty).toBe(false);

    // A recycled service worker runs start() again with an already warm cache.
    // The refresh has to be unconditional, or voices installed while the worker
    // was asleep would never be picked up.
    await router.start();
    expect(tts.getVoices).toHaveBeenCalledTimes(2);
  });

  it('restores a persisted session in a paused state', async () => {
    const { engine, router } = build({ [SNAPSHOT_KEY]: SNAPSHOT });

    await router.start();

    const status = engine.getStatus();
    expect(status.phase).toBe('paused');
    expect(status.total).toBe(0); // No sentences loaded yet (will be reloaded via sync)
    expect(status.index).toBe(1); // Retained until the sentences are reloaded
    expect(status.charsTotal).toBe(SNAPSHOT.charsTotal); // Kept for the panel
  });

  it('starts idle when nothing was persisted', async () => {
    const { engine, router } = build();

    await router.start();

    expect(engine.getStatus().phase).toBe('idle');
  });
});

describe('SessionRouter recovery after a recycled worker', () => {
  /**
   * Hold the voice list until the test releases it.
   *
   * `start()` awaits this first, which is exactly the window a reconnecting
   * reader fires its `sync` into: the port died with the old worker, the reader
   * retries after 250ms, and the new worker is still restoring.
   */
  function gateVoices(tts: TtsApi): () => void {
    let release!: () => void;
    const pending = new Promise<TtsVoiceLike[]>((resolve) => {
      release = () => resolve(VOICES);
    });
    tts.getVoices = vi.fn(() => pending);
    return release;
  }

  it('answers a sync that arrives while start() is still restoring', async () => {
    const { tts, router } = build();
    const release = gateVoices(tts);

    const port = fakePort(5);
    router.handlePort(port.port);

    const starting = router.start();
    port.send({ type: 'sync', docId: 'doc-1' });
    release();
    await starting;
    await tick();

    // Without this answer the reader waits forever: it believes it already sent
    // its sentences, so `session-lost` is the only thing that makes it send
    // them again. Dropping it leaves an engine with nothing to play and a play
    // button that does nothing at all.
    expect(port.sent).toContainEqual({ type: 'session-lost' });
  });

  it('does not restore over a session the reader has already rebuilt', async () => {
    const { engine, router, voices, tts } = build({ [SNAPSHOT_KEY]: SNAPSHOT });
    await voices.refresh(); // Warm, so the reader's `load` is not held up by voices.
    const release = gateVoices(tts);

    const port = fakePort(3);
    router.handlePort(port.port);

    const starting = router.start();
    port.send({
      type: 'load',
      sentences: [{ text: 'Hello world.', lang: 'en' }],
      startIndex: 0,
      rate: 1,
    });
    await tick();
    expect(engine.getStatus().total).toBe(1);

    release();
    await starting;

    // The reader got here first and sent its document. Restoring a snapshot
    // that carries no sentences over it would drop them again — a recovery
    // that undoes itself.
    expect(engine.getStatus().total).toBe(1);
  });

  it('keeps the stored snapshot when a restored session has no sentences yet', async () => {
    const { engine, router, snapshots } = build({ [SNAPSHOT_KEY]: SNAPSHOT });
    await router.start();

    const port = fakePort(3);
    router.handlePort(port.port);
    port.send({ type: 'play' });
    await tick();
    await tick();

    // A paused engine without sentences is waiting for its reader, not
    // finished. Forgetting the snapshot here throws away the only record of
    // where the session was, and the next recycle has nothing left to restore.
    expect(engine.getStatus().phase).toBe('paused');
    expect(await snapshots.load()).not.toBeNull();
  });
});

describe('SessionRouter command isolation', () => {
  it('ignores control and sync commands from a different tab', async () => {
    const { engine, router } = build();
    await router.start();
    const owner = fakePort(1);
    const other = fakePort(2);
    router.handlePort(owner.port);
    router.handlePort(other.port);
    owner.send({ type: 'sync', docId: 'first' });
    owner.send({
      type: 'load',
      sentences: [{ text: 'First.', lang: 'en' }],
      startIndex: 0,
      rate: 1,
    });
    await tick();
    for (const command of [
      { type: 'sync', docId: 'second' },
      { type: 'pause' },
      { type: 'stop' },
    ]) {
      other.send(command);
    }
    await tick();
    expect(engine.getStatus()).toMatchObject({ total: 1, phase: 'loading' });
    expect(other.sent).toEqual([]);
  });

  it('does not overwrite a document loaded while the snapshot read is pending', async () => {
    const { engine, router, snapshots } = build();
    let resolveRead!: (snapshot: SessionSnapshot) => void;
    vi.spyOn(snapshots, 'load').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    const starting = router.start();
    await tick();
    const owner = fakePort(1);
    router.handlePort(owner.port);
    owner.send({ type: 'load', sentences: [{ text: 'New.', lang: 'en' }], startIndex: 0, rate: 1 });
    resolveRead(SNAPSHOT);
    await starting;
    expect(engine.getStatus()).toMatchObject({ total: 1, phase: 'loading' });
  });

  it('rejects malformed command payloads before dispatch', async () => {
    const { engine, router } = build();
    await router.start();
    const owner = fakePort(1);
    router.handlePort(owner.port);
    const dispatch = vi.spyOn(engine, 'dispatch');
    for (const command of [
      { type: 'load' },
      { type: 'load', sentences: [null], startIndex: 0, rate: 1 },
      { type: 'seek', index: NaN },
      { type: 'setRate', rate: 'fast' },
      { type: 'sync', docId: 1 },
    ])
      owner.send(command);
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('drops an older load that returns after a newer load', async () => {
    const { engine, router, voices } = build();
    let releaseFirst!: () => void;
    vi.spyOn(voices, 'refresh')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = resolve;
          })
      )
      .mockResolvedValueOnce(undefined);
    const first = fakePort(1);
    const second = fakePort(2);
    router.handlePort(first.port);
    router.handlePort(second.port);
    first.send({ type: 'load', sentences: [{ text: 'Old.', lang: 'en' }], startIndex: 0, rate: 1 });
    second.send({
      type: 'load',
      sentences: [{ text: 'New.', lang: 'en' }],
      startIndex: 0,
      rate: 1,
    });
    await tick();
    releaseFirst();
    await tick();
    expect(engine.getSnapshot()).toMatchObject({ tabId: 2, charsTotal: 4 });
  });
});

describe('SessionRouter.handleTabActivated', () => {
  /** A router with a session already loading in tab 1. */
  async function reading(tabId = 1) {
    const { engine, router } = build();
    const port = fakePort(tabId);
    router.handlePort(port.port);
    port.send({
      type: 'load',
      sentences: [{ text: 'Hello world.', lang: 'en' }],
      startIndex: 0,
      rate: 1,
    });
    await tick();
    return { engine, router };
  }

  it('pauses the session when the user switches to another tab', async () => {
    const { engine, router } = await reading();

    router.handleTabActivated(2);

    expect(engine.getStatus().phase).toBe('paused');
  });

  it('leaves the session alone when the setting says to keep playing', async () => {
    const { engine, router } = await reading();

    router.handleTabActivated(2, true);

    // The fake speaker never reports `start`, so the session sits in `loading`:
    // what matters is that switching tabs did not pause it.
    expect(engine.getStatus().phase).toBe('loading');
  });
});

describe('SessionRouter persistence', () => {
  const SENTENCES = [
    { text: 'Hello world.', lang: 'en' },
    { text: 'Goodbye now.', lang: 'en' },
  ];

  /** A router with a document loaded and speaking in tab 1. */
  async function reading() {
    const built = build();
    // Subscribing to the engine is `start()`'s job; without it a status event
    // is never persisted and every assertion below would pass for the wrong
    // reason.
    await built.router.start();
    const port = fakePort(1);
    built.router.handlePort(port.port);
    // The order a reader uses: say which document this is, then send it.
    port.send({ type: 'sync', docId: 'doc-1' });
    port.send({ type: 'load', sentences: SENTENCES, startIndex: 0, rate: 1 });
    await tick();
    await tick();
    built.speaker.fire('start');
    await tick();
    return { ...built, port };
  }

  it('saves once per command, not once for the event and once for the command', async () => {
    const { snapshots, port, session } = await reading();
    const save = vi.spyOn(snapshots, 'save');
    const writes = session.writes;

    port.send({ type: 'sync', docId: 'doc-1' });
    await tick();

    // `sync` re-announces the status, and that event is what persists it. The
    // dispatch saving again writes the same snapshot a second time — and the
    // store drops a snapshot that is already there, so neither reaches storage.
    expect(save).toHaveBeenCalledTimes(1);
    expect(session.writes).toBe(writes);
  });

  it('keeps word progress out of the durable backup', async () => {
    const { speaker, session, local } = await reading();
    const durable = local.writes;

    speaker.fire('word', { charStart: 0, charEnd: 5 });
    await tick();

    // The in-memory session store keeps the fast path current; the on-disk copy
    // is for a browser restart, which resumes at a sentence anyway. Writing it
    // on every word puts a full snapshot on disk several times a second.
    expect(session.data.get(SNAPSHOT_KEY)).toMatchObject({ resumeOffset: 5 });
    expect(local.writes).toBe(durable);
  });

  it('writes the durable backup when the sentence changes', async () => {
    const { speaker, local } = await reading();
    const durable = local.writes;

    speaker.fire('end');
    await tick();

    expect(local.writes).toBeGreaterThan(durable);
    expect(local.data.get(SNAPSHOT_BACKUP_KEY)).toMatchObject({ index: 1 });
  });

  it('writes the durable backup when the user pauses', async () => {
    const { speaker, local, port } = await reading();
    speaker.fire('word', { charStart: 0, charEnd: 5 });
    await tick();
    const durable = local.writes;

    port.send({ type: 'pause' });
    await tick();

    expect(local.writes).toBeGreaterThan(durable);
    expect(local.data.get(SNAPSHOT_BACKUP_KEY)).toMatchObject({ index: 0, resumeOffset: 5 });
  });
});
