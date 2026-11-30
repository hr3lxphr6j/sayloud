/**
 * Plays one synthesized sentence and reports where the playhead is.
 *
 * This is the only place in the extension that touches an `<audio>` element, and
 * it is deliberately dumb about everything else: it holds one sentence at a
 * time, and it knows nothing about sessions, queues, or providers. The service
 * worker decides what to play; this decides when each word is spoken.
 *
 * Two deliberate departures from the original design, both for correctness:
 *
 * 1. Word delays divide by `playbackRate` instead of dividing the word's own
 *    start time by it. `word.startMs` is in audio time and `currentTime` is in
 *    audio time too, so the wall-clock wait is the gap between them divided by
 *    the rate. Scaling only the word time would drift by a factor of `rate`.
 * 2. The duration comes from the media element, not from the provider. Several
 *    providers report `durationMs: 0`; the element has decoded the real length
 *    by the time `loadedmetadata` fires, and that is what a seek needs.
 *
 * Volume above 100% needs Web Audio, because `HTMLAudioElement.volume` stops at
 * 1. The graph is built once for the document and every sentence is routed
 * through it — an element that has been handed to `createMediaElementSource`
 * only plays through the graph — so when the context cannot be created, or
 * cannot be started, the whole document falls back to the element's own volume
 * and the extra headroom is given up rather than the audio.
 */
import type { OffscreenEvent } from './offscreen-protocol';
import type { SynthesisResult, WordTiming } from './providers/types';

/**
 * The slice of `HTMLAudioElement` this module uses.
 *
 * The handler properties are typed from the DOM so a real element satisfies
 * this interface, while tests pass a plain object.
 */
export interface AudioLike {
  src: string;
  currentTime: number;
  playbackRate: number;
  /** 0–1. The graph path pins it at 1 and lets a `GainNode` do the rest. */
  volume: number;
  duration: number;
  paused: boolean;
  play(): Promise<void>;
  pause(): void;
  /**
   * Fired once the element knows its duration, or when it cannot be decoded.
   *
   * The player only needs to know that it happened, so these take no event: a
   * test fake can call them with no arguments, and the real element's handlers
   * are wrapped by `createElement` below.
   */
  onloadedmetadata: (() => void) | null;
  onerror: (() => void) | null;
  onended: (() => void) | null;
  /**
   * Re-run the element's resource selection, dropping what it had loaded.
   *
   * Optional so a test fake can leave it out; a real element always has it, and
   * it is what actually frees the decoded buffers of a revoked blob.
   */
  load?(): void;
}

export interface LoadedAudioInfo {
  /** The media element's duration when it has one, the provider's otherwise. */
  durationMs: number;
  hasTimings: boolean;
}

/** The slice of `MediaElementAudioSourceNode` this module uses. */
export interface MediaElementSourceLike {
  connect(node: unknown): void;
  disconnect(): void;
}

/** The slice of `GainNode` this module uses. */
export interface GainNodeLike {
  readonly gain: { value: number };
  connect(node: unknown): void;
}

/**
 * The slice of `AudioContext` this module uses.
 *
 * Declared here rather than taken from the DOM so the graph can be injected: a
 * test environment has no real `AudioContext`, and this is the only way to test
 * the fallback an offscreen document without a user gesture may need.
 */
export interface AudioContextLike {
  readonly state: string;
  resume(): Promise<void>;
  createMediaElementSource(audio: AudioLike): MediaElementSourceLike;
  createGain(): GainNodeLike;
  /** Releases the context's audio device; only ever called on a rejected graph. */
  close(): Promise<void>;
  readonly destination: unknown;
}

/**
 * One element waiting to know its duration.
 *
 * Split out so a `load` that is superseded while the element is still decoding
 * can end that wait: `cancel()` drops the timer and the handlers, so a metadata
 * event that arrives later cannot resolve a sentence nobody wants.
 */
interface PendingLoad {
  /** The decoded duration; rejects with `LoadCancelledError` if cancelled. */
  readonly duration: Promise<number>;
  cancel(): void;
}

/**
 * Why a wait for the element's duration ended without one.
 *
 * Internal to this module: a cancelled `load` reports itself by resolving null,
 * and nobody else observes this. It exists so the abandoned promise carries a
 * name instead of a bare `Error` if it ever does reach a console.
 */
class LoadCancelledError extends Error {
  constructor() {
    super('the audio was superseded before it was ready');
    this.name = 'LoadCancelledError';
  }
}

/** One routed sentence: the graph and the source node that feeds it. */
interface Graph {
  context: AudioContextLike;
  gain: GainNodeLike;
}

export interface TimelinePlayerDeps {
  /** Reports a word or the end of the sentence to the service worker. */
  emit: (event: OffscreenEvent) => void;
  createAudio?: () => AudioLike;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
  setTimer?: (handler: () => void, delayMs: number) => number;
  clearTimer?: (handle: number) => void;
  /** How long to wait for a decoded duration before giving up on the audio. */
  loadTimeoutMs?: number;
  /**
   * The Web Audio context, or null where there is none. Created at most once,
   * on the first sentence, and reused for the document's lifetime.
   */
  createAudioContext?: () => AudioContextLike | null;
}

/** Long enough for a slow decode of a long sentence, short enough to fail. */
const DEFAULT_LOAD_TIMEOUT_MS = 10_000;

interface Current {
  id: string;
  audio: AudioLike;
  url: string;
  durationMs: number;
  /** Sorted by start time; empty when the provider reported no timings. */
  timings: WordTiming[];
  /** The routed source, when this sentence went through the graph. */
  source: MediaElementSourceLike | null;
}

export class TimelinePlayer {
  private readonly emit: (event: OffscreenEvent) => void;
  private readonly createAudio: () => AudioLike;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly setTimer: (handler: () => void, delayMs: number) => number;
  private readonly clearTimer: (handle: number) => void;
  private readonly loadTimeoutMs: number;
  private readonly createAudioContext: () => AudioContextLike | null;

  private current: Current | null = null;
  private timer: number | null = null;
  /** Index into `current.timings` of the next word to report. */
  private nextWordIndex = 0;
  /**
   * Bumped by every `load` and every `stop`.
   *
   * A `load` awaits a graph and a decode, and either can outlast the reader's
   * attention: a stop, or a sentence asked for later, has to win over work that
   * is already in flight. Each load remembers the value it started under and
   * rechecks it after every await; a mismatch means it was superseded, and what
   * it created belongs to nobody.
   */
  private generation = 0;

  private volume = 1;
  /**
   * The rate each new element starts at.
   *
   * `load` creates a fresh element, whose `playbackRate` is 1. Remembering the
   * rate here is what keeps a sentence from falling back to normal speed when
   * the reader changed the rate before it was synthesized.
   */
  private rate = 1;
  /**
   * The shared graph, or null while it has not been built yet.
   *
   * `graphDisabled` is sticky for the document's lifetime: an element that has
   * been routed through Web Audio cannot go back to playing on its own, so the
   * choice has to be made once, for every sentence, and a context that would
   * not start is never tried again.
   */
  private graph: Graph | null = null;
  private graphDisabled = false;
  /**
   * The build in flight, so two sentences cannot create two contexts.
   *
   * A second context would never be routed to — and would never be closed — for
   * the rest of the document's life.
   */
  private graphBuilding: Promise<Graph | null> | null = null;

  constructor(deps: TimelinePlayerDeps) {
    this.emit = deps.emit;
    this.createAudio = deps.createAudio ?? (() => new Audio() as AudioLike);
    this.createObjectUrl = deps.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl = deps.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
    this.setTimer = deps.setTimer ?? ((handler, delayMs) => window.setTimeout(handler, delayMs));
    this.clearTimer = deps.clearTimer ?? ((handle) => window.clearTimeout(handle));
    this.loadTimeoutMs = deps.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
    this.createAudioContext = deps.createAudioContext ?? createDefaultAudioContext;
  }

  /** The id of the loaded sentence, or null. */
  get currentId(): string | null {
    return this.current?.id ?? null;
  }

  /** True while the loaded sentence is actually playing. */
  get isPlaying(): boolean {
    return this.current !== null && !this.current.audio.paused;
  }

  /**
   * Decode `result` and make it the current sentence.
   *
   * Anything already loaded is stopped first, so a sentence that is replaced
   * mid-flight cannot keep playing over its successor.
   *
   * Resolves null when a `stop()` or a newer `load()` overtook this one while it
   * was still preparing: nothing is installed, and everything this call created
   * — url, element, routed source, timer — has already been released. That is
   * not a failure to report (the audio was abandoned, not undecodable), which is
   * why it is a result rather than a rejection: `TimelinePlayer`'s caller
   * already has a "nothing to play" answer for exactly this case.
   */
  async load(id: string, result: SynthesisResult): Promise<LoadedAudioInfo | null> {
    this.stop();
    const generation = this.generation;

    const url = this.createObjectUrl(new Blob([result.audio], { type: result.mime }));
    const audio = this.createAudio();
    audio.playbackRate = this.rate;
    let source: MediaElementSourceLike | null = null;
    let pending: PendingLoad | null = null;
    let installed = false;

    try {
      // The handlers go on before the first await: the duration can be reported
      // as soon as `src` is set, and building the graph below must not be a
      // race the element can lose.
      pending = this.prepare(audio, url, result.durationMs);
      // Handled here only so a rejection while the graph is being built — or a
      // cancellation that ends the wait after this call has already given up —
      // is not reported as unhandled; the `await` below is what throws a real
      // failure.
      pending.duration.catch(() => {});
      source = await this.attachOutput(audio);

      // A stop or a newer sentence overtook this one while the graph was being
      // built, and the element is not the one the reader is waiting for.
      if (this.superseded(generation)) return null;

      const durationMs = await pending.duration;
      if (this.superseded(generation)) return null;

      const timings = sortTimings(result.timings);
      this.current = { id, audio, url, durationMs, timings, source };
      installed = true;
      return { durationMs, hasTimings: timings.length > 0 };
    } finally {
      // Every exit other than "this sentence is now the current one" — a
      // supersede, a decode failure, a graph that threw — releases what this
      // call made, so nothing outlives the sentence it was made for. The
      // pending wait is cancelled rather than left running: its timer would
      // otherwise fire ten seconds later for an element nobody holds.
      if (!installed) {
        pending?.cancel();
        source?.disconnect();
        releaseAudio(audio);
        this.revokeObjectUrl(url);
      }
    }
  }

  /**
   * Start playing the loaded sentence.
   *
   * `startTimeMs` is where the playhead lands; the word timeline is rebuilt from
   * there, so a seek highlights the word it landed on rather than waiting for
   * the next one.
   */
  async play(id: string, startTimeMs = 0): Promise<void> {
    const current = this.current;
    if (!current || current.id !== id) {
      throw new Error(`audio ${id} is not loaded`);
    }

    this.clearTimingTimer();
    this.nextWordIndex = 0;
    const clampedTime = clampTime(startTimeMs, current.durationMs);
    current.audio.currentTime = clampedTime;

    // The ended handler is bound before `play()` because a zero-length clip can
    // end before the promise settles.
    current.audio.onended = () => this.onEnded(current.id);

    try {
      await current.audio.play();
    } catch (error) {
      // A rejection after the sentence was replaced or stopped is the abort of
      // a superseded utterance, not a failure to report.
      if (this.current?.id !== id) return;
      throw error;
    }

    if (this.current?.id !== id) return;
    this.scheduleNextWord();
  }

  pause(): void {
    this.clearTimingTimer();
    this.current?.audio.pause();
  }

  /**
   * Get the current playback position within the loaded sentence, in milliseconds.
   * Returns undefined if no audio is loaded.
   */
  getCurrentTimeMs(): number | undefined {
    if (!this.current) return undefined;
    return this.current.audio.currentTime * 1000;
  }

  /** Pause and release the loaded sentence. Safe to call at any time. */
  stop(): void {
    // Every load still preparing belongs to a request this stop abandons;
    // bumping the generation is what tells it to release what it made instead
    // of installing it over the sentence that comes next.
    this.generation++;
    this.clearTimingTimer();
    this.nextWordIndex = 0;

    const current = this.current;
    if (!current) return;

    // A routed source stays connected to the shared gain node otherwise, and
    // an article's worth of them would pile up for the document's lifetime.
    current.source?.disconnect();
    releaseAudio(current.audio);
    this.revokeObjectUrl(current.url);
    this.current = null;
  }

  /**
   * Change the loudness.
   *
   * With a graph the shared gain node carries it, which is what makes more than
   * 100% possible; without one the media element takes what it can, capped at
   * its own maximum. A value that is not a number is ignored rather than
   * written to either, where it would silence the audio.
   */
  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.volume = Math.max(0, volume);

    if (this.graph) {
      this.graph.gain.gain.value = this.volume;
      return;
    }

    const audio = this.current?.audio;
    if (audio) audio.volume = elementVolume(this.volume);
  }

  /**
   * Change the playback rate, keeping the word timeline in step.
   *
   * The audio element plays the same bytes faster, so the schedule is rebuilt
   * from the playhead rather than restarted. The rate is remembered for the
   * sentences that come after this one.
   */
  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.rate = rate;

    const current = this.current;
    if (!current) return;

    current.audio.playbackRate = rate;
    if (!current.audio.paused) {
      this.clearTimingTimer();
      this.scheduleNextWord();
    }
  }

  /**
   * Put the element on the graph path, or on its own volume control.
   *
   * Routing happens before the source is set, so the first word is already at
   * the right loudness. A failure here is not fatal: the sentence falls back to
   * the element's own volume rather than failing to play.
   */
  private async attachOutput(audio: AudioLike): Promise<MediaElementSourceLike | null> {
    const graph = await this.ensureGraph();
    if (graph) {
      try {
        const source = graph.context.createMediaElementSource(audio);
        source.connect(graph.gain);
        audio.volume = 1;
        return source;
      } catch (error) {
        console.warn('[SayLoud] cannot route the audio through the gain node', error);
        this.graph = null;
        this.graphDisabled = true;
      }
    }

    audio.volume = elementVolume(this.volume);
    return null;
  }

  /**
   * The shared gain node, built once.
   *
   * Sentences that load at the same time share one build: each would otherwise
   * see an empty `graph` and create a context of its own, and the one that lost
   * would hold an audio device nothing ever plays through or closes.
   *
   * A context that cannot be created, or whose `resume()` does not reach
   * `running` — Chrome's autoplay policy in a document with no user gesture —
   * disables the graph for good, which is the only honest answer: some of the
   * audio would otherwise be routed and some not.
   */
  private ensureGraph(): Promise<Graph | null> {
    if (this.graph) return Promise.resolve(this.graph);
    if (this.graphDisabled) return Promise.resolve(null);

    this.graphBuilding ??= this.buildGraph().finally(() => {
      this.graphBuilding = null;
    });
    return this.graphBuilding;
  }

  private async buildGraph(): Promise<Graph | null> {
    const context = this.createAudioContext();
    if (!context) {
      this.graphDisabled = true;
      return null;
    }

    try {
      if (context.state !== 'running') await context.resume();
    } catch (error) {
      console.warn('[SayLoud] the audio context could not start', error);
    }

    if (context.state !== 'running') {
      this.graphDisabled = true;
      // A context that never started still holds an audio device for the
      // document's lifetime, and nothing will be routed through this one.
      void context.close().catch(() => {});
      return null;
    }

    const gain = context.createGain();
    gain.gain.value = this.volume;
    gain.connect(context.destination);
    this.graph = { context, gain };
    return this.graph;
  }

  /** Attach the handlers and wait for the element to know its duration. */
  private prepare(audio: AudioLike, url: string, fallbackMs: number): PendingLoad {
    let timer = 0;
    let cancel: (() => void) | null = null;

    const duration = new Promise<number>((resolve, reject) => {
      let settled = false;

      // One exit for the timer, the element's handlers and a cancel alike: the
      // first caller wins, and the handler that did not win can never fire for
      // an element that is already gone.
      const cleanup = (): boolean => {
        if (settled) return false;
        settled = true;
        cancel = null;
        this.clearTimer(timer);
        audio.onloadedmetadata = null;
        audio.onerror = null;
        return true;
      };

      const complete = (durationMs: number): void => {
        if (cleanup()) resolve(durationMs);
      };
      const fail = (error: Error): void => {
        if (cleanup()) reject(error);
      };

      cancel = () => fail(new LoadCancelledError());

      timer = this.setTimer(() => {
        fail(new Error('the audio did not become ready in time'));
      }, this.loadTimeoutMs);

      audio.onloadedmetadata = () => {
        const mediaMs = audio.duration * 1000;
        // An unbounded or unparsable duration falls back to whatever the
        // provider reported, which several of them leave at 0.
        complete(Number.isFinite(mediaMs) && mediaMs > 0 ? Math.round(mediaMs) : fallbackMs);
      };

      audio.onerror = () => {
        fail(new Error('the audio could not be decoded'));
      };

      // Handlers first, source second: the metadata can be ready before a
      // listener attached afterwards would hear about it.
      audio.src = url;
    });

    return {
      duration,
      cancel: () => cancel?.(),
    };
  }

  private onEnded(id: string): void {
    if (this.current?.id !== id) return;
    this.clearTimingTimer();
    this.emit({ type: 'sentence-end', id });
  }

  /**
   * Wait for the next word's start, then report it and wait for the one after.
   *
   * Words the playhead has already passed are skipped without a report — that
   * is what makes a resume mid-sentence pick up where it left off — except for
   * the word under the playhead, which is reported immediately so a seek
   * highlights where it landed.
   */
  private scheduleNextWord(): void {
    const current = this.current;
    if (!current || current.timings.length === 0) return;

    const rate = playbackRate(current.audio);
    const currentTimeMs = current.audio.currentTime * 1000;

    while (this.nextWordIndex < current.timings.length) {
      const word = current.timings[this.nextWordIndex];
      if (!word) return;

      if (word.endMs <= currentTimeMs) {
        this.nextWordIndex++;
        continue;
      }

      if (word.startMs <= currentTimeMs) {
        this.nextWordIndex++;
        this.emitWord(current.id, word);
        continue;
      }

      const delayMs = Math.max(0, (word.startMs - currentTimeMs) / rate);
      this.timer = this.setTimer(() => {
        this.timer = null;
        if (this.current?.id !== current.id) return;
        this.nextWordIndex++;
        this.emitWord(current.id, word);
        this.scheduleNextWord();
      }, delayMs);
      return;
    }
  }

  private emitWord(id: string, word: WordTiming): void {
    this.emit({ type: 'word', id, charStart: word.charStart, charEnd: word.charEnd });
  }

  /** Whether a `load` that started at `generation` has been overtaken. */
  private superseded(generation: number): boolean {
    return generation !== this.generation;
  }

  private clearTimingTimer(): void {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }
}

/**
 * Silence an element and drop the media resource it is holding.
 *
 * Revoking the blob url only stops future loads: an element that has already
 * fetched it keeps the decoded buffers until it is told to let go, which is the
 * pause → empty source → `load()` sequence Chromium releases media with.
 */
function releaseAudio(audio: AudioLike): void {
  audio.onloadedmetadata = null;
  audio.onerror = null;
  audio.onended = null;
  audio.pause();
  audio.src = '';
  audio.load?.();
}

/** Sorted by start time, so the scheduler can walk the list once. */
function sortTimings(timings: WordTiming[] | undefined): WordTiming[] {
  if (!timings || timings.length === 0) return [];
  return [...timings].sort((a, b) => a.startMs - b.startMs);
}

function clampTime(startTimeMs: number, durationMs: number): number {
  const seconds = (Number.isFinite(startTimeMs) ? startTimeMs : 0) / 1000;
  const max = durationMs / 1000;
  if (!Number.isFinite(max) || max <= 0) return Math.max(0, seconds);
  return Math.min(Math.max(0, seconds), max);
}

/** A volume `HTMLAudioElement.volume` can take. */
function elementVolume(volume: number): number {
  return Math.min(1, Math.max(0, volume));
}

/**
 * `new AudioContext()`, or null where the browser has none.
 *
 * Typed as the factory's return rather than as the DOM's `AudioContext`: this
 * module only uses the four members in `AudioContextLike`, and the cast keeps
 * the DOM types out of the rest of the file.
 */
function createDefaultAudioContext(): AudioContextLike | null {
  const ctor = (globalThis as { AudioContext?: new () => AudioContextLike }).AudioContext;
  if (!ctor) return null;
  try {
    return new ctor();
  } catch (error) {
    console.warn('[SayLoud] the audio context could not be created', error);
    return null;
  }
}

/** The element's rate, with a guard for the values that would stall the timer. */
function playbackRate(audio: AudioLike): number {
  const rate = audio.playbackRate;
  return Number.isFinite(rate) && rate > 0 ? rate : 1;
}
