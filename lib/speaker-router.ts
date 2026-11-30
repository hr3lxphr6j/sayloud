/**
 * Decides which voice actually speaks.
 *
 * The engine holds one speaker for its whole life, so the choice between the
 * browser voice and a cloud provider cannot be made by swapping the object the
 * engine points at. This router is that one object: it re-reads the saved
 * configuration when it changes and delegates every call to whichever speaker
 * the configuration selects, forwarding events so the engine cannot tell the
 * difference.
 *
 * It also answers the engine's "which voice for this sentence" question, which
 * has to come from the same place: a cloud voice is a provider voice id chosen
 * in the settings, and a browser voice is a name from `chrome.tts.getVoices()`.
 * Keeping both in one object is what keeps the speaker and the voice in step.
 *
 * A cloud provider with no voice selected throws an error: the user must choose
 * a voice before playback can begin.
 */
import type { ProviderConfig, ProviderId } from './providers/types';
import type { PrefetchRequest, Speaker, SpeakerEvents, SpeakRequest } from './speaker';
import { SpeakerEmitter } from './speaker-emitter';

/** The saved configuration, as the router needs it. `ConfigStore` fits. */
export interface ConfigSource {
  getConfig(): Promise<ProviderConfig | null>;
  getSelectedVoice(provider: ProviderId): Promise<string | null>;
}

export interface SpeakerRouterDeps {
  /** The browser voice, used whenever no cloud provider is ready. */
  browser: Speaker;
  config: ConfigSource;
  /** Builds the cloud speaker for a config, or null when this build has none. */
  createCloud: (config: ProviderConfig) => Speaker | null;
  /** Resolves a browser voice name for a language, from the voice cache. */
  resolveBrowserVoice: (lang: string) => string | undefined;
}

interface CloudSelection {
  config: ProviderConfig;
  speaker: Speaker;
  voice: string;
}

export class SpeakerRouter implements Speaker {
  private readonly browser: Speaker;
  private readonly config: ConfigSource;
  private readonly createCloud: (config: ProviderConfig) => Speaker | null;
  private readonly resolveBrowserVoice: (lang: string) => string | undefined;
  private readonly emitter = new SpeakerEmitter();

  private cloud: CloudSelection | null = null;
  private active: Speaker;
  private unbind: (() => void) | null = null;
  /**
   * True from `speak` until the `end`, `error`, `pause` or `stop` that closes
   * the utterance.
   *
   * Not "the speaker has reported `start`": the engine calls `speak` and then
   * waits, and a switch to another speaker can land in the gap — the engine is
   * in `loading` and no sound has been made yet. Stopping the old speaker
   * silently there leaves the engine waiting for an `end` that never comes.
   */
  private speaking = false;
  private refreshing: Promise<void> = Promise.resolve();

  constructor(deps: SpeakerRouterDeps) {
    this.browser = deps.browser;
    this.config = deps.config;
    this.createCloud = deps.createCloud;
    this.resolveBrowserVoice = deps.resolveBrowserVoice;
    this.active = deps.browser;
    this.bind();
  }

  /**
   * Re-read the saved configuration and switch speakers if it changed.
   *
   * Rejects when a cloud provider is selected but no voice is chosen, or when
   * the provider is unavailable, so the engine can fail with a clear error
   * message prompting the user to fix the issue. No automatic fallback to
   * browser voice on cloud provider errors: the errors travel to the caller.
   */
  refresh(): Promise<void> {
    const next = this.refreshing.catch(() => {}).then(() => this.refreshSelection());
    this.refreshing = next;
    return next;
  }

  private async refreshSelection(): Promise<void> {
    const config = await this.config.getConfig();
    const provider = config?.provider ?? 'browser';

    if (!config || provider === 'browser') {
      this.useBrowser();
      return;
    }

    const voice = await this.config.getSelectedVoice(provider);
    if (!voice) {
      // Cloud provider requires a voice selection - throw error without
      // falling back to browser voice.
      throw new Error(`no-voice-selected:${provider}`);
    }

    if (this.unchanged(config, voice)) return;

    const speaker = this.createCloud(config);
    if (!speaker) {
      // Cloud provider is unavailable - throw error instead of falling back
      throw new Error(`provider-unavailable:${provider}`);
    }

    const replaced = this.cloud;
    // The selection is published before the switch: switching can hand the
    // engine its next sentence, and that sentence has to be resolved with the
    // voice that is about to speak it.
    this.cloud = { config, speaker, voice };
    this.switchTo(speaker);
    // The replaced speaker has no caller left, so its runtime listener has to
    // go with it. A speaker that is still the active one is not disposed: the
    // factory is free to hand back the same object.
    if (replaced && replaced.speaker !== speaker) replaced.speaker.dispose();
  }

  /**
   * The voice for a sentence.
   *
   * A cloud provider speaks one configured voice for every sentence; the
   * browser voice is picked per language.
   */
  resolveVoice(lang: string): string | undefined {
    if (this.cloud) return this.cloud.voice;
    return this.resolveBrowserVoice(lang);
  }

  speak(request: SpeakRequest): void {
    this.speaking = true;
    this.active.speak(request);
  }

  /**
   * Apply the volume to the speaker that is active, and to the browser voice
   * too.
   *
   * The browser delegate is set even when a cloud provider is speaking:
   * switching the configuration back to the browser must preserve loudness.
   */
  setVolume(volume: number): void {
    this.active.setVolume?.(volume);
    if (this.active !== this.browser) this.browser.setVolume?.(volume);
  }

  /**
   * Change the speed of the sentence the active speaker is playing.
   *
   * The method always exists, but whether it can act is the active speaker's
   * answer: the browser voice has no live rate and returns false, which tells
   * the engine to re-speak the sentence instead. Nothing is forwarded to an
   * inactive delegate — unlike the volume, the rate is not a property that has
   * to survive a switch, because every `speak` request carries it.
   */
  setRate(rate: number): boolean {
    return this.active.setRate?.(rate) === true;
  }

  /**
   * Warm the cache on whichever speaker is active.
   *
   * A no-op when that speaker has no prefetch — the browser voice — which is
   * exactly what the engine's optional call expects.
   */
  prefetch(requests: readonly PrefetchRequest[]): void {
    this.active.prefetch?.(requests);
  }

  pause(): void {
    this.speaking = false;
    if (this.active.pause) {
      this.active.pause();
    } else {
      // Browser voice doesn't support pause, so stop it instead.
      this.active.stop();
    }
  }

  getCurrentTimeMs(): number | undefined {
    return this.active.getCurrentTimeMs?.();
  }

  stop(): void {
    this.speaking = false;
    this.active.stop();
  }

  on<K extends keyof SpeakerEvents>(
    event: K,
    handler: (payload: SpeakerEvents[K]) => void
  ): () => void {
    return this.emitter.on(event, handler);
  }

  dispose(): void {
    this.speaking = false;
    this.active.stop();

    // Only the engine's own teardown disposes the router; degrading to the
    // fallback just stops it, so the cloud selection is still there to retry.
    const cloud = this.cloud;
    this.cloud = null;

    this.unbind?.();
    this.unbind = null;
    this.emitter.clear();

    cloud?.speaker.dispose();
    this.browser.dispose();
  }

  /** Whether the cloud selection already matches what was just read. */
  private unchanged(config: ProviderConfig, voice: string): boolean {
    const current = this.cloud;
    if (!current || current.voice !== voice) return false;
    // Both configs come from the same parser, which builds its fields in a
    // fixed order, so comparing their JSON compares their values.
    return JSON.stringify(current.config) === JSON.stringify(config);
  }

  private useBrowser(): void {
    const previous = this.cloud;
    if (!previous) return;

    this.cloud = null;
    this.switchTo(this.browser);
    previous.speaker.dispose();
  }

  /**
   * Make `next` the speaker.
   *
   * The outgoing speaker is stopped first: a provider change mid-sentence would
   * otherwise leave its audio playing with nothing able to stop it, because the
   * router is the only handle the engine has on it.
   *
   * A sentence that was cut off will never end on its own, and the engine waits
   * for that end before it moves on — so the router reports it, and playback
   * continues with the next sentence on the new voice. That includes a sentence
   * that had not started yet (the engine was still `loading`): the speaker was
   * stopped just the same. Nothing is reported when the engine is not
   * mid-sentence, which is what keeps a paused session paused.
   */
  private switchTo(next: Speaker): void {
    const wasSpeaking = this.speaking;
    this.speaking = false;

    // Detach first, so nothing the outgoing speaker reports on its way out is
    // forwarded: the `end` below is the one event the engine gets, and a second
    // one would move the cursor twice.
    this.unbind?.();
    this.active.stop();
    this.active = next;
    this.bind();

    if (wasSpeaking) this.emitter.emit('end', undefined);
  }

  private bind(): void {
    const subscriptions = [
      this.active.on('start', (payload) => {
        this.speaking = true;
        this.emitter.emit('start', payload);
      }),
      this.active.on('word', (payload) => this.emitter.emit('word', payload)),
      this.active.on('end', () => {
        this.speaking = false;
        this.emitter.emit('end', undefined);
      }),
      this.active.on('error', (payload) => {
        this.speaking = false;
        this.emitter.emit('error', payload);
      }),
      this.active.on('paused', (payload) => this.emitter.emit('paused', payload)),
    ];
    this.unbind = () => {
      for (const unsubscribe of subscriptions) unsubscribe();
    };
  }
}
