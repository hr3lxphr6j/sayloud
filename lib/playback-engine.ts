import {
  type EngineCommand,
  type EngineError,
  type EngineEvent,
  type EnginePhase,
  type EngineSentence,
  type EngineStatus,
  isVoiceSelectionError,
  type SessionSnapshot,
} from './protocol';
import { MAX_RATE, MAX_VOLUME, MIN_RATE, MIN_VOLUME } from './settings-store';
import type { PrefetchRequest, Speaker } from './speaker';

/** Resolve the voice name to use for a language, or undefined when none fits. */
export type VoiceResolver = (lang: string) => string | undefined;

// A resolver returns `undefined` to mean "no usable voice" and an empty string
// to mean "let chrome.tts pick the default".

export interface EngineDeps {
  speaker: Speaker;
  resolveVoice: VoiceResolver;
  now?: () => number;
}

/** Below this, a rate sample is too noisy to publish. */
const RATE_SAMPLE_MS = 250;

/**
 * Base prefetch horizon, in estimated milliseconds of audio.
 *
 * The horizon widens with the rate: a faster rate burns through the queue
 * faster, so more audio has to be ready ahead of the cursor.
 */
const PREFETCH_HORIZON_MS = 12_000;
/** Reading speeds the horizon estimator assumes, in characters per second. */
const CJK_CHARS_PER_SEC = 5;
const OTHER_CHARS_PER_SEC = 15;
const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/**
 * Session state machine for one tab.
 *
 * The engine owns all playback state and is the only writer of it; the Side
 * Player is a pure view over the events it emits. Every command from
 * `EngineCommand` is handled here so the router stays a thin transport.
 *
 * `chrome.tts` has no seekable audio and cannot resume mid-sentence, so resuming
 * a browser-voice sentence replays it from the start.
 */
export class PlaybackEngine {
  private speaker: Speaker;
  private readonly resolveVoice: VoiceResolver;
  private readonly now: () => number;
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly speakerSubscriptions: Array<() => void> = [];

  private phase: EnginePhase = 'idle';
  private sentences: EngineSentence[] = [];
  private index = 0;
  private rate = 1;
  private volume = 1;
  private voice = '';
  private error: EngineError | undefined;
  /** The speaker's own message for the last failure, shown as it arrived. */
  private errorDetail: string | undefined;
  private tabId = -1;
  private docId = '';

  private charsTotal = 0;
  private charsRead = 0;
  /**
   * Characters before each sentence, so offsets are a lookup rather than a sum.
   *
   * `starts[i]` is the length of every sentence before `i`; the array is one
   * longer than `sentences` so the total is `starts[sentences.length]`. Word
   * events land several times a second and each one needs this number, which is
   * why it is kept beside the sentences it is derived from instead of being
   * recomputed over the whole document on every event.
   */
  private starts: number[] = [];
  /** Offset of the last reported word inside the current sentence. */
  private wordOffset = 0;
  /**
   * Audio playback position within the current sentence when paused, in milliseconds.
   * Used to resume from the exact position. Only meaningful for cloud and local
   * providers; browser voice always restarts from the beginning.
   */
  private resumeTimeMs = 0;
  private restoredIndex: number | null = null;
  private restoredWordOffset = 0;

  private spokenMs = 0;
  private runStartedAt: number | null = null;

  constructor(deps: EngineDeps) {
    this.speaker = deps.speaker;
    this.resolveVoice = deps.resolveVoice;
    this.now = deps.now ?? (() => Date.now());

    this.bindSpeakerEvents();
  }

  /** Bind the session to the tab that owns it, so snapshots carry the right id. */
  setTabId(tabId: number): void {
    this.tabId = tabId;
  }

  /**
   * Report a failure that arrives as a message rather than a command.
   *
   * The engine cannot see that a provider has no voice chosen until
   * `speakCurrent` resolves one — by which point the user has already pressed
   * play, and the reason it shows them ("no usable voice") is about the wrong
   * thing. Startup knows sooner and knows which provider, so it says so here.
   *
   * Messages that are not one of the engine's own errors are ignored rather
   * than guessed at: the callers log what they caught either way.
   */
  reportError(message: string): void {
    if (isVoiceSelectionError(message)) this.fail(message);
  }

  /** Clear a configuration error after the selected voice/provider is ready. */
  clearConfigurationError(): void {
    if (this.error !== undefined && isVoiceSelectionError(this.error)) {
      this.clearError();
      this.setPhase(this.sentences.length > 0 ? 'paused' : 'idle');
    }
  }

  dispatch(command: EngineCommand): void {
    switch (command.type) {
      case 'load':
        this.load(command.sentences, command.startIndex, command.rate, command.resume ?? false);
        return;
      case 'play':
        this.play();
        return;
      case 'pause':
        this.pause();
        return;
      case 'toggle':
        this.toggle();
        return;
      case 'next':
        this.seek(this.index + 1);
        return;
      case 'prev':
        this.seek(this.index - 1);
        return;
      case 'seek':
        this.seek(command.index);
        return;
      case 'setRate':
        this.setRate(command.rate);
        return;
      case 'stop':
        this.stop();
        return;
      case 'sync':
        this.sync(command.docId);
        return;
      default: {
        // Compile-time exhaustiveness: a new command type must be handled above.
        const unhandled: never = command;
        void unhandled;
      }
    }
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getStatus(): EngineStatus {
    const status: EngineStatus = {
      phase: this.phase,
      index: this.index,
      total: this.sentences.length,
      rate: this.rate,
      voice: this.voice,
      charsRead: this.charsRead,
      charsTotal: this.charsTotal,
      charsPerSec: this.charsPerSec(),
    };
    if (this.error) status.error = this.error;
    if (this.errorDetail !== undefined) status.errorMessage = this.errorDetail;
    return status;
  }

  /** Null when there is no session worth persisting. */
  getSnapshot(): SessionSnapshot | null {
    // A session without sentences is only half a session, and the store refuses
    // to read one back (`parseSnapshot` rejects `sentenceCount: 0`). Writing
    // that shape would overwrite the only record of where the session was with
    // something its own reader will not accept — the write side and the read
    // side have to agree on what a snapshot is.
    if (this.sentences.length === 0) return null;

    return {
      tabId: this.tabId,
      docId: this.docId,
      sentenceCount: this.sentences.length,
      charsTotal: this.charsTotal,
      index: this.index,
      resumeOffset: this.wordOffset,
      voice: this.voice,
      rate: this.rate,
      charsRead: this.charsRead,
      resumeTimeMs: this.resumeTimeMs,
    };
  }

  /**
   * Rebuild a session after the service worker was recycled.
   *
   * Always lands in `paused`: the user is no longer mid-gesture, and
   * `chrome.tts` would need a fresh call anyway.
   *
   * Note: Sentences are not restored from the snapshot (to minimize storage
   * overhead). The engine asks for them again — `session-lost` on the next sync,
   * or on a play that has nothing to speak — and the content script resends the
   * document.
   */
  restore(snapshot: SessionSnapshot): void {
    this.speaker.stop();
    // Sentences are intentionally not restored; they will be reloaded via sync.
    this.sentences = [];
    this.starts = [];
    this.charsTotal = snapshot.charsTotal;
    this.index = clampIndex(snapshot.index, snapshot.sentenceCount);
    this.restoredIndex = snapshot.index;
    this.rate = clampRate(snapshot.rate);
    this.voice = snapshot.voice;
    this.charsRead = snapshot.charsRead;
    this.tabId = snapshot.tabId;
    this.docId = snapshot.docId;
    this.clearError();
    this.resetTiming();
    // Keep the offset until sentences arrive so progress can be reconstructed.
    this.wordOffset = 0;
    this.restoredWordOffset = snapshot.resumeOffset;
    // Restore the audio playback position for cloud/local providers.
    // Browser voice will ignore this and always restart from the beginning.
    this.resumeTimeMs = snapshot.resumeTimeMs ?? 0;
    this.setPhase('paused');
  }

  dispose(): void {
    this.unbindSpeakerEvents();
    this.listeners.clear();
    this.speaker.dispose();
  }

  load(sentences: EngineSentence[], startIndex = 0, rate = 1, resume = false): void {
    // The configuration error outlives the document that exposed it: a voice
    // selection is a setting, not a property of the page. A reader that loads
    // afterwards has heard nothing of the error, though, so the refusal is
    // re-announced rather than silently dropping its sentences.
    if (this.error !== undefined && isVoiceSelectionError(this.error)) {
      this.emitStatus();
      return;
    }
    this.speaker.stop();
    this.resetTiming();
    this.sentences = [...sentences];
    this.starts = startsOf(this.sentences);
    this.charsTotal = this.starts[this.sentences.length] ?? 0;
    this.rate = clampRate(rate);
    this.index = clampIndex(
      resume ? (this.restoredIndex ?? startIndex) : startIndex,
      this.sentences.length
    );
    this.charsRead = this.charsBefore(this.index);
    this.wordOffset = resume
      ? Math.min(this.restoredWordOffset, this.sentences[this.index]?.text.length ?? 0)
      : 0;
    if (!resume) this.resumeTimeMs = 0;
    this.restoredIndex = null;
    this.restoredWordOffset = 0;
    this.charsRead += this.wordOffset;
    this.clearError();

    if (this.sentences.length === 0) {
      this.fail('no-content');
      return;
    }

    // A page with no usable voice is a dead end; surface it before "loading"
    // so the UI can offer to install a voice instead of spinning forever.
    // An empty name is valid here: chrome.tts reads it as "any available voice".
    if (this.resolveVoice(this.sentences[this.index]?.lang ?? '') === undefined) {
      this.voice = '';
      this.fail('no-voice');
      return;
    }

    // A recovered session lands where it was and waits there. Speaking on
    // arrival would undo a pause the user asked for, and the only thing that
    // can put these sentences back is the reader — so it has to be able to do
    // that without the engine taking it as "play".
    if (resume) {
      this.setPhase('paused');
      return;
    }

    this.setPhase('loading');
    this.speakCurrent();
  }

  play(): void {
    if (this.phase === 'playing' || this.phase === 'loading') return;
    if (this.sentences.length === 0) {
      // Nothing to play, and the reader has no way to know: as far as it is
      // concerned it already sent its document. Asking for it again is the only
      // thing that can still turn this click into audio — so the ids go in the
      // log, and `session-lost` goes back to the reader.
      console.warn('[SayLoud] cannot play: this session has no sentences', {
        docId: this.docId,
        tabId: this.tabId,
        phase: this.phase,
      });
      this.emit({ type: 'session-lost' });
      return;
    }

    if (this.phase === 'ended') {
      // Pressing play after the end replays from the top.
      this.index = 0;
      this.charsRead = 0;
      this.wordOffset = 0;
      this.resumeTimeMs = 0;
      this.resetTiming();
    }

    this.clearError();
    this.setPhase('loading');
    this.speakCurrent();
  }

  pause(): void {
    if (this.phase !== 'playing' && this.phase !== 'loading') return;
    // Use pause() if the speaker supports it (cloud/local providers), otherwise
    // fall back to stop() (browser voice). Cloud/local providers will emit a
    // 'paused' event with the current position, which we capture via event listener.
    if (this.speaker.pause) {
      this.speaker.pause();
    } else {
      // Browser voice doesn't support pause, so stop it. resumeTimeMs stays 0,
      // meaning it will restart from the beginning.
      this.resumeTimeMs = 0;
      this.speaker.stop();
    }
    this.setPhase('paused');
  }

  toggle(): void {
    if (this.phase === 'playing' || this.phase === 'loading') this.pause();
    else this.play();
  }

  seek(index: number): void {
    if (this.sentences.length === 0) return;

    this.index = clampIndex(index, this.sentences.length);
    this.wordOffset = 0;
    this.resumeTimeMs = 0;
    this.charsRead = this.charsBefore(this.index);

    if (this.phase === 'playing' || this.phase === 'loading') {
      this.setPhase('loading');
      this.speakCurrent();
      return;
    }

    // While paused the cursor still moves, so the highlight follows the click.
    if (this.phase === 'ended' || this.phase === 'error') this.setPhase('paused');
    else this.emitStatus();
  }

  /**
   * Change the playback speed.
   *
   * A speaker that can change the rate of audio that is already playing — the
   * cloud voice, through the offscreen player — does so without interrupting
   * the sentence. One that cannot (`chrome.tts` takes the rate per utterance)
   * gets the sentence re-spoken, which is audible as a restart from its
   * beginning; that is the only honest answer for the browser voice.
   */
  setRate(rate: number): void {
    const next = clampRate(rate);
    if (next === this.rate) return;
    this.rate = next;

    const running = this.phase === 'playing' || this.phase === 'loading';
    if (running && this.speaker.setRate?.(next) === true) {
      this.emitStatus();
      return;
    }

    if (running) {
      this.setPhase('loading');
      this.speakCurrent();
      return;
    }
    this.emitStatus();
  }

  /**
   * Change the loudness, for this and every later sentence.
   *
   * The current sentence is left alone: a speaker that can change volume while
   * it plays — the cloud voice, through the offscreen player's gain node — does
   * so from the stored value, and one that cannot reads it from the next
   * request. Re-speaking here would restart the sentence on every step of the
   * volume slider.
   */
  setVolume(volume: number): void {
    const next = clampVolume(volume);
    if (next === this.volume) return;
    this.volume = next;
    this.speaker.setVolume?.(next);
  }

  stop(): void {
    this.speaker.stop();
    this.sentences = [];
    this.starts = [];
    this.index = 0;
    this.voice = '';
    this.clearError();
    this.charsTotal = 0;
    this.charsRead = 0;
    this.wordOffset = 0;
    this.docId = '';
    this.resumeTimeMs = 0;
    this.restoredIndex = null;
    this.restoredWordOffset = 0;
    this.resetTiming();
    this.setPhase('idle');
  }

  /**
   * The content script announces which document it is after (re)connecting.
   * A different document means the page navigated, so the session is stale.
   */
  private sync(docId: string): void {
    if (this.sentences.length === 0) {
      // A different document means the restored position belongs to a page the
      // reader has left. Keeping it would answer the reader's recovery with the
      // old page's sentence, which is where a `load(resume: true)` would land.
      if (this.docId !== '' && this.docId !== docId) this.forgetRestoredPosition();
      this.docId = docId;
      // Asked to catch a reconnected reader up, with nothing to catch it up to.
      // Saying so is the only way out of the standoff: the reader believes it
      // already sent its sentences, so it will never send them again by itself.
      this.emit({ type: 'session-lost' });
      return;
    }
    if (this.docId && this.docId !== docId) {
      this.stop();
      return;
    }
    this.docId = docId;
    // Re-announce the current state so a reconnected player catches up.
    this.emitStatus();
  }

  /**
   * Warm the cache for the sentences that will play next.
   *
   * Called when a sentence starts, which is the one moment the ordering is
   * safe: the speaker has already been asked to synthesize the current
   * sentence, so a prefetch cannot supersede it. A `Speaker` without `prefetch`
   * — the browser voice — ignores this entirely.
   */
  private prefetchUpcoming(): void {
    // Only while audio is actually flowing. A paused session would warm a
    // queue that nothing is about to consume.
    if (this.phase !== 'playing') return;

    const horizonMs = PREFETCH_HORIZON_MS * (1 + this.rate * 0.5);
    const requests: PrefetchRequest[] = [];
    let estimatedMs = 0;

    for (let index = this.index + 1; index < this.sentences.length; index++) {
      if (estimatedMs >= horizonMs) break;

      const sentence = this.sentences[index];
      if (!sentence || sentence.text.length === 0) continue;

      const voice = this.resolveVoiceForSentence(sentence.lang);
      if (voice === undefined) continue;

      requests.push({ text: sentence.text, voice });
      estimatedMs += estimateSpeechMs(sentence.text);
    }

    if (requests.length > 0) this.speaker.prefetch?.(requests);
  }

  private speakCurrent(): void {
    for (let index = this.index; index < this.sentences.length; index++) {
      const sentence = this.sentences[index];
      if (!sentence || sentence.text.length === 0) continue;

      const voice = this.resolveVoiceForSentence(sentence.lang);
      if (voice === undefined) {
        this.index = index;
        this.voice = '';
        this.fail('no-voice');
        return;
      }

      this.index = index;
      this.voice = voice;
      this.wordOffset = 0;
      this.charsRead = this.charsBefore(index);
      this.speaker.speak({
        text: sentence.text,
        voice,
        rate: this.rate,
        lang: sentence.lang,
        volume: this.volume,
        resumeTimeMs: this.resumeTimeMs,
      });
      // Clear the resume position after using it once, so the next sentence
      // (or a seek/rate change that re-speaks the current one) starts from the
      // beginning rather than jumping to a stale offset.
      this.resumeTimeMs = 0;
      return;
    }

    // Nothing left to speak.
    this.finish();
  }

  private onWord(span: { charStart: number; charEnd: number }): void {
    if (!this.sentences[this.index]) return;
    this.wordOffset = span.charEnd;
    this.charsRead = this.charsBefore(this.index) + span.charEnd;
    this.emit({
      type: 'word',
      index: this.index,
      charStart: span.charStart,
      charEnd: span.charEnd,
    });
  }

  private onEnd(): void {
    const sentence = this.sentences[this.index];
    if (sentence) {
      this.charsRead = this.charsBefore(this.index) + sentence.text.length;
    }

    if (this.index >= this.sentences.length - 1) {
      this.finish();
      return;
    }

    this.index += 1;
    this.wordOffset = 0;
    // Stay in `playing` across the boundary: `chrome.tts` starts the next
    // utterance immediately, and dropping to `loading` would flash the play
    // button's spinner on every sentence. Only user-initiated restarts (load,
    // play, seek, and a rate change the speaker cannot make live) go through
    // `loading`.
    this.emitStatus();
    this.speakCurrent();
  }

  private finish(): void {
    this.charsRead = this.charsTotal;
    this.setPhase('ended');
  }

  private fail(error: EngineError, detail?: string): void {
    // The speaker's own message, logged before anything is decided about it.
    // Without this every cause — a model that was never downloaded, a worker
    // that died, a rejected key — reaches the console as the same three words,
    // "speaker failed", and the one detail that says which of them it was is
    // thrown away a frame later.
    if (detail !== undefined && detail.length > 0) {
      console.warn(`[SayLoud] the speaker reported: ${detail}`);
    }

    this.error = error;
    // Kept, not only logged: a console the reader never opens is not a report.
    // The hint shows this text, which is the only part of a `tts-error` that
    // says which service failed and why.
    this.errorDetail = detail !== undefined && detail.length > 0 ? detail : undefined;
    this.speaker.stop();
    this.setPhase('error');
  }

  /** Forget the last failure, message and all: both belong to one attempt. */
  private clearError(): void {
    this.error = undefined;
    this.errorDetail = undefined;
  }

  private resolveVoiceForSentence(lang: string): string | undefined {
    return this.resolveVoice(lang);
  }

  private bindSpeakerEvents(): void {
    this.speakerSubscriptions.push(
      this.speaker.on('start', () => {
        // Late events are the whole reason this guard exists. `chrome.tts`
        // delivers the end of a stopped utterance from another task, and the
        // offscreen document posts over `runtime.sendMessage`; a pause cannot
        // recall either. Acting on one moves a session the user paused.
        if (!this.expectingSpeech()) return;
        this.setPhase('playing');
        this.prefetchUpcoming();
      }),
      this.speaker.on('word', (span) => {
        if (!this.expectingSpeech()) return;
        this.onWord(span);
      }),
      this.speaker.on('end', () => {
        if (!this.expectingSpeech()) return;
        this.onEnd();
      }),
      this.speaker.on('error', (message) => this.fail('tts-error', message)),
      this.speaker.on('paused', (currentTimeMs) => {
        this.resumeTimeMs = currentTimeMs;
        this.emitStatus();
      })
    );
  }

  /**
   * Whether a speaker event still describes the utterance the engine awaits.
   *
   * `loading` counts: a sentence is being prepared and `speak` has been called
   * for it, so its `start` (and even a very short sentence's `end`) belongs to
   * the session. Every other phase is a session that has moved on — paused,
   * stopped, ended or failed — and a speaker event arriving there is from the
   * utterance that was abandoned.
   */
  private expectingSpeech(): boolean {
    return this.phase === 'playing' || this.phase === 'loading';
  }

  /**
   * Forget a position that belonged to a document the reader has left.
   *
   * The restored index and resume offset are only meaningful for the document
   * they were saved from: `sync` proves a different one is here, so keeping
   * them would make the reader's `load(resume: true)` resume at the old page's
   * sentence.
   */
  private forgetRestoredPosition(): void {
    this.index = 0;
    this.charsRead = 0;
    this.charsTotal = 0;
    this.wordOffset = 0;
    this.resumeTimeMs = 0;
    this.restoredIndex = null;
    this.restoredWordOffset = 0;
  }

  /** Characters before `index`, from the prefix sums built with the sentences. */
  private charsBefore(index: number): number {
    if (index <= 0) return 0;
    return this.starts[Math.min(index, this.starts.length - 1)] ?? 0;
  }

  private unbindSpeakerEvents(): void {
    for (const unsubscribe of this.speakerSubscriptions) unsubscribe();
    this.speakerSubscriptions.length = 0;
  }

  private setPhase(phase: EnginePhase): void {
    // Timing follows the phase so `charsPerSec` excludes time spent paused.
    if (phase === 'playing') this.beginTiming();
    else this.endTiming();
    this.phase = phase;
    this.emitStatus();
  }

  private emitStatus(): void {
    this.emit({ type: 'status', status: this.getStatus() });
  }

  private emit(event: EngineEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  private beginTiming(): void {
    if (this.runStartedAt === null) this.runStartedAt = this.now();
  }

  private endTiming(): void {
    if (this.runStartedAt === null) return;
    this.spokenMs += this.now() - this.runStartedAt;
    this.runStartedAt = null;
  }

  private resetTiming(): void {
    this.spokenMs = 0;
    this.runStartedAt = null;
  }

  private charsPerSec(): number {
    const elapsed =
      this.spokenMs + (this.runStartedAt === null ? 0 : this.now() - this.runStartedAt);
    if (elapsed < RATE_SAMPLE_MS || this.charsRead <= 0) return 0;
    return this.charsRead / (elapsed / 1000);
  }
}

/**
 * A rough duration for a sentence, in milliseconds.
 *
 * Used only to decide how far ahead to prefetch. The authoritative duration is
 * the media element's — several providers report `durationMs: 0` — so this
 * estimate never reaches the UI.
 */
function estimateSpeechMs(text: string): number {
  const cjk = text.match(CJK_PATTERN)?.length ?? 0;
  const other = text.length - cjk;
  return (cjk / CJK_CHARS_PER_SEC + other / OTHER_CHARS_PER_SEC) * 1000;
}

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.min(MAX_VOLUME, Math.max(MIN_VOLUME, volume));
}

function clampIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(total - 1, Math.max(0, Math.floor(index)));
}

/**
 * The prefix sums `PlaybackEngine.starts` holds.
 *
 * One entry per sentence plus a final one for the total, so the characters
 * before `i` and the document's length are both a lookup.
 */
function startsOf(sentences: EngineSentence[]): number[] {
  const starts = [0];
  for (const sentence of sentences) {
    starts.push((starts[starts.length - 1] ?? 0) + sentence.text.length);
  }
  return starts;
}
