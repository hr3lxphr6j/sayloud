import { ConfigStore, type LocalStorageArea } from './config-store';
import { type OffscreenApi, OffscreenManager, type RuntimeApi } from './offscreen-manager';
import { OffscreenSpeaker, type RuntimeEventSource } from './offscreen-speaker';
import { PlaybackEngine } from './playback-engine';
import { errorMessage } from './providers/errors';
import { SessionRouter } from './router';
import {
  DEFAULT_SETTINGS,
  type Settings,
  SettingsStore,
  type StorageChangeApi,
} from './settings-store';
import { type SessionStorageArea, SnapshotStore } from './snapshot-store';
import { BrowserSpeaker, type TtsApi } from './speaker';
import { SpeakerRouter } from './speaker-router';
import { VoiceCache } from './voice-cache';

/**
 * The offscreen document, as the service worker sees it.
 *
 * Absent when the app is built without it — which is what keeps `createApp`
 * callable from tests with two fakes and no browser APIs at all.
 */
export interface OffscreenDeps {
  offscreen: OffscreenApi;
  runtime: RuntimeApi;
  /** `chrome.runtime.onMessage`, where the document's events arrive. */
  events: RuntimeEventSource;
}

/**
 * External dependencies the app needs from the browser.
 *
 * These are the narrow interfaces the services already depend on rather than
 * `typeof chrome.tts` / `typeof chrome.storage`: the extension bundles for
 * several browsers, and a narrow slice keeps `createApp` callable from tests
 * with plain fakes.
 */
export interface AppDeps {
  tts: TtsApi;
  storage: {
    session: SessionStorageArea;
    local: LocalStorageArea & { remove(key: string): Promise<void> };
    /** Where the settings store hears about changes; absent in tests. */
    onChanged?: StorageChangeApi;
  };
  offscreen?: OffscreenDeps;
  /**
   * Called with every settings value this context reads or is told about.
   *
   * The first call happens before `ready` resolves, and that is the point: the
   * engine's volume and rate come from here, so a session started on `ready`
   * must not speak with the defaults. Applications built on top of the engine
   * — the service worker's interception rule and the offscreen document's
   * cache policy — hang off the same call for the same reason.
   *
   * A read that fails reports the defaults, which is what an unreadable
   * preference has always fallen back to: it must still be reported, because a
   * rule left installed by an earlier run is not one the new settings account
   * for.
   */
  onSettings?: (next: Settings, previous: Settings) => void;
}

/** The application container holding all core services. */
export interface AppContainer {
  router: SessionRouter;
  voices: VoiceCache;
  engine: PlaybackEngine;
  snapshots: SnapshotStore;
  speakers: SpeakerRouter;
  settings: SettingsStore;
  /**
   * Resolves once the saved settings and provider configuration have been read,
   * and the settings have been handed to `AppDeps.onSettings`.
   *
   * Reading them is asynchronous while `createApp` is not, and the engine
   * resolves a voice synchronously. Whoever starts a session waits for this
   * first, so the first sentence is not spoken in the wrong voice — or at the
   * wrong rate, which is the half that comes from the settings rather than from
   * the provider.
   */
  ready: Promise<void>;
}

/**
 * Creates the application container with all dependencies injected.
 *
 * This factory is the single place where concrete implementations are
 * instantiated, so tests can build the whole graph over fakes and the service
 * worker only wires events.
 */
export function createApp(deps: AppDeps): AppContainer {
  const voices = new VoiceCache(deps.tts);
  const snapshots = new SnapshotStore(deps.storage.session, deps.storage.local);
  const config = new ConfigStore(deps.storage.local);
  const settings = new SettingsStore(deps.storage.local, deps.storage.onChanged);

  const browserSpeaker = new BrowserSpeaker(deps.tts);
  const offscreenManager = deps.offscreen
    ? new OffscreenManager({ offscreen: deps.offscreen.offscreen, runtime: deps.offscreen.runtime })
    : null;

  const speakers = new SpeakerRouter({
    browser: browserSpeaker,
    config,
    resolveBrowserVoice: (lang) => voices.resolve(lang),
    createCloud: (providerConfig) => {
      if (!deps.offscreen || !offscreenManager) return null;
      return new OffscreenSpeaker({
        manager: offscreenManager,
        config: providerConfig,
        events: deps.offscreen.events,
      });
    },
  });

  const engine = new PlaybackEngine({
    speaker: speakers,
    resolveVoice: (lang) => speakers.resolveVoice(lang),
  });

  const router = new SessionRouter({ engine, snapshots, voices });

  // One read of the settings for this whole context: the store is the
  // authority, and a second reader would be a second copy that can land after a
  // change the first one missed. `previous` is tracked here so every subscriber
  // — the engine's playback preferences included — can tell a change from a
  // restatement.
  let applied = DEFAULT_SETTINGS;
  let heard = false;
  const applySettings = (next: Settings): void => {
    const previous = applied;
    applied = next;
    heard = true;
    deps.onSettings?.(next, previous);
  };
  settings.subscribe(applySettings);

  // Both are storage reads that the first sentence waits on. A settings read
  // that fails must not be able to stop the reader from starting, so it reports
  // the defaults and leaves them in place instead.
  const settingsReady = settings.load().then(applySettings, (error: unknown) => {
    console.error('[SayLoud] cannot read the saved settings', error);
    // Unless a change arrived while the read was in flight, this context has
    // heard nothing yet: say so with the defaults, so whatever hangs off this
    // is reconciled with the settings that are actually in force.
    if (!heard) applySettings(DEFAULT_SETTINGS);
  });

  const ready = Promise.all([
    settingsReady,
    speakers
      .refresh()
      .then(() => engine.clearConfigurationError())
      .catch((error: unknown) => {
        // If the provider has no voice selected, fail the engine immediately.
        console.error('[SayLoud] speaker refresh failed:', error);
        engine.reportError(errorMessage(error));
      }),
  ]).then(() => undefined);

  return { router, voices, engine, snapshots, speakers, settings, ready };
}
