/**
 * Persistence for the provider configuration and the chosen voice.
 *
 * Everything read back is treated as untrusted: `storage.local` is shared with
 * other versions of the extension, so a value that fails validation is reported
 * as "not configured" rather than handed to an adapter. Keys are namespaced so
 * the area stays legible when a user inspects it.
 */
import { parseStoredConfig } from './providers/config-schema';
import type { ProviderConfig, ProviderId } from './providers/types';
import { asRecord, isRecord } from './records';

/** Every key this module owns. */
const NAMESPACE = 'sayloud:';

/** The active config: the one the service worker speaks with. */
export const CONFIG_KEY = `${NAMESPACE}provider-config`;
/** The last config saved for each cloud provider, active or not. */
export const PROVIDER_CONFIGS_KEY = `${NAMESPACE}provider-configs`;
export const SELECTED_VOICES_KEY = `${NAMESPACE}selected-voices`;
/**
 * The readable name of a voice the user has picked from a list, by provider.
 *
 * A separate key from `SELECTED_VOICES_KEY` on purpose: the id is the choice,
 * the name is decoration, and adding decoration must not need the stored choice
 * to be migrated.
 */
export const VOICE_NAMES_KEY = `${NAMESPACE}voice-names`;

/**
 * The Web Lock guarding writes to the config pair.
 *
 * One lock for both keys: `forgetConfig` writes them together, so a lock per
 * key would let the two halves of a forget interleave with another context's
 * save and leave a config the user deleted active again.
 */
const CONFIG_LOCK = `${NAMESPACE}lock:config`;

/**
 * The slice of `chrome.storage.local` this module needs.
 *
 * A narrow interface rather than `typeof chrome.storage.local`, so tests can
 * pass a plain object and the store stays callable without browser globals —
 * the same reason `SnapshotStore` takes `SessionStorageArea`.
 */
export interface LocalStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/** A write that reads a key, merges a change, and stores the result. */
export type WriteTask<T> = () => Promise<T>;

/** Queues `task` behind every task already running through the same queue. */
export type WriteQueue = <T>(task: WriteTask<T>) => Promise<T>;

/**
 * Creates a queue that runs one write at a time.
 *
 * The queue orders the writes of *one* store instance, which lives in one
 * JavaScript context: a slider dragged faster than storage answers must not
 * let an older read overwrite a newer write. It is also the only ordering left
 * where Web Locks are missing (unit tests run in `happy-dom`, which defines
 * `navigator.locks` without `request`), which is what `withStorageLock` falls
 * back to.
 *
 * A task that rejects does not stall the queue: the next task waits for the
 * previous one to *settle*, and the rejection reaches that task's own caller.
 */
export function createWriteQueue(): WriteQueue {
  let tail: Promise<unknown> = Promise.resolve();

  return <T>(task: WriteTask<T>): Promise<T> => {
    const result = tail.then(task, task);
    tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
}

/** The part of `navigator.locks` a store uses. */
interface WebLocks {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

/**
 * The browser's Web Locks manager, or null where there is none.
 *
 * Web Locks are per origin and shared by the service worker and every extension
 * page, which is what a write any of them can make needs: two contexts that
 * read the same key before either writes lose one of the two changes, and the
 * lock is what makes the second read wait for the first write.
 *
 * The shape is checked rather than the property: `happy-dom` gives `navigator`
 * a `locks` object with no `request`, and the stores have to keep working
 * through the instance queue alone where the API is absent.
 */
function webLocks(): WebLocks | null {
  if (typeof navigator === 'undefined') return null;
  const locks = (navigator as unknown as { locks?: Partial<WebLocks> }).locks;
  return typeof locks?.request === 'function' ? (locks as WebLocks) : null;
}

/**
 * Runs `task` while holding the Web Lock named `name`.
 *
 * Without a lock manager the task runs unguarded: writes from this context are
 * still ordered by the instance queue, and writes from another context were
 * never ordered at all.
 *
 * A content script sees the page's `navigator`, so the lock it takes belongs to
 * the page's origin rather than the extension's: it orders that context against
 * the page, not against the side panel. That is no worse than before — a write
 * from the side panel at the same instant can still overwrite it — and the
 * instance queue keeps the reader's own writes in order.
 */
export function withStorageLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  return locks ? locks.request(name, task) : task();
}

/** Saved configs by provider; the browser voice has nothing to save. */
export type SavedConfigs = Partial<Record<ProviderId, ProviderConfig>>;

/** Voices the user picked from a list, provider → voice id → the listed name. */
export type VoiceNames = Record<string, Record<string, string>>;

/**
 * The provider configuration and the voice chosen for each provider.
 *
 * Every write here is a read-modify-write of a key another context also writes
 * (the side panel and the options page are both live), so each one runs through
 * `writes` — this context, in order — and `withStorageLock` — every context,
 * through Web Locks.
 */
export class ConfigStore {
  /** This context's writes, one at a time; see `createWriteQueue`. */
  private readonly writes = createWriteQueue();

  constructor(private readonly area: LocalStorageArea) {}

  /** The active config, or null when none is saved or the saved one is unusable. */
  async getConfig(): Promise<ProviderConfig | null> {
    const stored = await this.area.get(CONFIG_KEY);
    return parseStoredConfig(stored[CONFIG_KEY]);
  }

  /**
   * Remember `config` for its provider, without changing what is in use.
   *
   * Every provider keeps its own last-saved config, key included, so switching
   * to another provider and back does not mean typing the key in again. A key
   * is dropped with `forgetConfig`, not by switching away. Which provider is
   * *used* is a separate choice (`setActiveConfig`), so pressing Save on a
   * provider the user is not reading with cannot change what they hear.
   */
  async saveConfig(config: ProviderConfig): Promise<void> {
    return this.writes(() =>
      withStorageLock(CONFIG_LOCK, async () => {
        const saved = await this.getSavedConfigs();
        if (config.provider !== 'browser') saved[config.provider] = config;
        await this.area.set({ [PROVIDER_CONFIGS_KEY]: saved });
      })
    );
  }

  /**
   * Make one provider the active one, from the config it was last saved with.
   *
   * Returns false, and writes nothing, when that provider has nothing saved:
   * the browser voice is the only one that can be activated without a config,
   * and inventing an empty one for the others would only fail later, mid-read.
   */
  async setActiveConfig(provider: ProviderId): Promise<boolean> {
    return this.writes(() =>
      withStorageLock(CONFIG_LOCK, async () => {
        if (provider === 'browser') {
          await this.area.set({ [CONFIG_KEY]: { provider: 'browser' } });
          return true;
        }

        const config = (await this.getSavedConfigs())[provider];
        if (!config) return false;

        await this.area.set({ [CONFIG_KEY]: config });
        return true;
      })
    );
  }

  /**
   * The last config saved for each provider, valid entries only.
   *
   * A config saved before configs were kept per provider is counted too, so
   * upgrading does not hide the key the user already entered.
   */
  async getSavedConfigs(): Promise<SavedConfigs> {
    const stored = await this.area.get([CONFIG_KEY, PROVIDER_CONFIGS_KEY]);
    const saved: SavedConfigs = {};

    const raw = stored[PROVIDER_CONFIGS_KEY];
    if (isRecord(raw)) {
      for (const [provider, value] of Object.entries(raw)) {
        const config = parseStoredConfig(value);
        // Filed under the wrong provider is as unusable as malformed.
        if (config && config.provider === provider && provider !== 'browser') {
          saved[config.provider] = config;
        }
      }
    }

    const active = parseStoredConfig(stored[CONFIG_KEY]);
    if (active && active.provider !== 'browser' && !saved[active.provider]) {
      saved[active.provider] = active;
    }
    return saved;
  }

  /**
   * Delete the saved config (and key) for one provider.
   *
   * If it is the active one, the browser voice takes over: an active config
   * whose key the user just deleted must not keep being used.
   */
  async forgetConfig(provider: ProviderId): Promise<void> {
    return this.writes(() =>
      withStorageLock(CONFIG_LOCK, async () => {
        const saved = await this.getSavedConfigs();
        delete saved[provider];

        const items: Record<string, unknown> = { [PROVIDER_CONFIGS_KEY]: saved };
        const active = await this.getConfig();
        if (active?.provider === provider) items[CONFIG_KEY] = { provider: 'browser' };
        await this.area.set(items);
      })
    );
  }

  /**
   * The voice id chosen for `provider`, or null.
   *
   * Kept per provider so switching providers, or switching back, does not lose
   * the voice that was picked for each.
   */
  async getSelectedVoice(provider: ProviderId): Promise<string | null> {
    const voices = await this.readSelectedVoices();
    return voices[provider] ?? null;
  }

  /**
   * Every chosen voice at once, by provider.
   *
   * The settings list shows a voice for each configured provider, and asking
   * per row would read the same storage key once per provider.
   */
  getSelectedVoices(): Promise<Record<string, string>> {
    return this.readSelectedVoices();
  }

  /** Remember the voice for one provider, leaving the others alone. */
  async saveSelectedVoice(provider: ProviderId, voiceId: string): Promise<void> {
    return this.writes(() =>
      withStorageLock(SELECTED_VOICES_KEY, async () => {
        const voices = await this.readSelectedVoices();
        voices[provider] = voiceId;
        await this.area.set({ [SELECTED_VOICES_KEY]: voices });
      })
    );
  }

  /**
   * The names of voices the user has picked from a list, by provider.
   *
   * Picked, not looked up: a provider's catalogue costs a network call, and the
   * row summary and the voice card have to render without one. A voice typed in
   * by id was never listed, so it has no name here and shows its id instead.
   */
  async getVoiceNames(): Promise<VoiceNames> {
    const stored = await this.area.get(VOICE_NAMES_KEY);

    const names: VoiceNames = {};
    for (const [provider, value] of Object.entries(asRecord(stored[VOICE_NAMES_KEY]))) {
      if (!isRecord(value)) continue;
      const voices: Record<string, string> = {};
      for (const [voiceId, name] of Object.entries(value)) {
        if (typeof name === 'string' && name !== '') voices[voiceId] = name;
      }
      if (Object.keys(voices).length > 0) names[provider] = voices;
    }
    return names;
  }

  /** Remember what one voice was called in the list it was picked from. */
  async saveVoiceName(provider: ProviderId, voiceId: string, name: string): Promise<void> {
    if (voiceId === '' || name === '') return;

    return this.writes(() =>
      withStorageLock(VOICE_NAMES_KEY, async () => {
        const names = await this.getVoiceNames();
        names[provider] = { ...names[provider], [voiceId]: name };
        await this.area.set({ [VOICE_NAMES_KEY]: names });
      })
    );
  }

  /** The voice map, with anything that is not a non-empty string discarded. */
  private async readSelectedVoices(): Promise<Record<string, string>> {
    const stored = await this.area.get(SELECTED_VOICES_KEY);

    const voices: Record<string, string> = {};
    for (const [provider, voiceId] of Object.entries(asRecord(stored[SELECTED_VOICES_KEY]))) {
      if (typeof voiceId === 'string' && voiceId !== '') voices[provider] = voiceId;
    }
    return voices;
  }
}
