import type { EngineSentence, SessionSnapshot } from './protocol';
import { isRecord } from './records';

export const SNAPSHOT_KEY = 'sayloud-session';
export const SNAPSHOT_BACKUP_KEY = 'sayloud-session-backup';

/** Which storages a save has to reach. */
export interface SaveOptions {
  /**
   * Whether this snapshot also belongs in the durable local backup.
   *
   * The session area is the fast path: it is in memory, survives a service
   * worker being recycled, and is what the engine restores from. The local area
   * is the copy that outlives the browser, and it is only read when the session
   * copy is gone. A word offset inside the current sentence is worth keeping
   * there only by accident: a browser restart resumes at a sentence boundary,
   * while writing every word to disk several times a second is what makes
   * playback wait on storage. So word progress is session-only, and the
   * sentence changes, pauses, seeks and stops that mark a position worth
   * returning to are durable. Defaults to durable, the safe direction.
   */
  durable?: boolean;
}

/** One queued change: what to store, and whether the backup needs it too. */
interface QueuedSave {
  snapshot: SessionSnapshot | null;
  durable: boolean;
}

/** The slice of `chrome.storage.session` this module needs. */
export interface SessionStorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

/** The slice of `chrome.storage.local` this module needs for backup. */
export interface LocalStorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

/**
 * Persists the session with dual-layer storage for reliability.
 *
 * Primary storage: `chrome.storage.session` - fast, in-memory, survives service
 * worker recycling but not browser restart.
 *
 * Backup storage: `chrome.storage.local` - persistent, on-disk, survives browser
 * restart and service worker termination.
 *
 * Session storage survives service worker recycling. The local backup is used
 * when session storage has no usable snapshot, including after a browser restart.
 */
export class SnapshotStore {
  /**
   * The newest snapshot not yet written.
   *
   * Latest-wins: while a write is in flight the session moves on, and every
   * snapshot in between is already out of date by the time it could be written.
   * Keeping one slot means a burst of word events costs one write with the
   * newest value, not a queue of writes that playback has to wait behind.
   */
  private pending: QueuedSave | undefined;
  private flushing: Promise<void> | null = null;
  /** What this instance last put in both areas, to skip writes that change nothing. */
  private written: QueuedSave | null = null;

  constructor(
    private readonly session: SessionStorageArea,
    private readonly local: LocalStorageArea
  ) {}

  async save(snapshot: SessionSnapshot | null, options: SaveOptions = {}): Promise<void> {
    const durable = options.durable ?? true;
    const queued = this.pending;
    this.pending = {
      snapshot,
      // A later save of the same snapshot as durable as an earlier one still
      // has to reach the backup: the write may not have run yet.
      durable: queued ? queued.durable || durable : durable,
    };
    if (this.flushing) return this.flushing;
    this.flushing = this.flush();
    return this.flushing;
  }

  private async flush(): Promise<void> {
    try {
      let queued = this.pending;
      while (queued) {
        this.pending = undefined;
        await this.write(queued);
        queued = this.pending;
      }
    } finally {
      this.flushing = null;
    }
  }

  private async write({ snapshot, durable }: QueuedSave): Promise<void> {
    if (snapshot === null) {
      if (this.written?.snapshot === null) return;
      // Clear both storages when session ends.
      await Promise.all([
        this.session.remove(SNAPSHOT_KEY),
        this.local.remove(SNAPSHOT_BACKUP_KEY),
      ]);
      this.written = { snapshot: null, durable: true };
      return;
    }

    const previous = this.written;
    const unchanged = previous !== null && sameSnapshot(previous.snapshot, snapshot);
    // Session is skipped only when it already holds this exact snapshot; the
    // local backup only when it also already has it durably.
    const needSession = !unchanged;
    const needLocal = durable && !(unchanged && previous.durable);
    if (!needSession && !needLocal) return;

    const writes: Promise<void>[] = [];
    if (needSession) writes.push(this.session.set({ [SNAPSHOT_KEY]: snapshot }));
    if (needLocal) writes.push(this.local.set({ [SNAPSHOT_BACKUP_KEY]: snapshot }));
    await Promise.all(writes);
    this.written = { snapshot, durable: unchanged ? previous.durable || durable : durable };
  }

  async load(): Promise<SessionSnapshot | null> {
    try {
      // Try session storage first (fast path)
      const stored = await this.session.get(SNAPSHOT_KEY);
      let snapshot = parseSnapshot(stored[SNAPSHOT_KEY], 'session');

      // Fallback to local storage if session is empty
      if (!snapshot) {
        const backup = await this.local.get(SNAPSHOT_BACKUP_KEY);
        snapshot = parseSnapshot(backup[SNAPSHOT_BACKUP_KEY], 'local');

        // Restore to session storage for future fast access
        if (snapshot) {
          await this.session.set({ [SNAPSHOT_KEY]: snapshot });
          // The areas changed behind `written`'s back; the next save has to run.
          this.written = null;
        }
      }

      return snapshot;
    } catch (error) {
      console.error('[SayLoud] snapshot load failed with exception', error);
      return null;
    }
  }
}

function parseSnapshot(value: unknown, source: 'session' | 'local'): SessionSnapshot | null {
  if (!isRecord(value)) {
    if (value !== undefined) {
      console.warn(`[SayLoud] snapshot parse failed (${source}): value is not an object`, {
        value,
      });
    }
    return null;
  }
  const raw = value;

  // Backward compatibility: if the old format (with sentences array) is found,
  // convert it to the new format. The sentences exist only here: what is stored
  // is their statistics, so the counts are computed rather than read.
  if (Array.isArray(raw.sentences)) {
    const sentences: EngineSentence[] = [];
    let skipped = 0;
    for (const item of raw.sentences) {
      if (!item || typeof item !== 'object') {
        skipped++;
        continue;
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.text !== 'string' || entry.text.length === 0) {
        skipped++;
        continue;
      }
      sentences.push({ text: entry.text, lang: readString(entry.lang, 'en') });
    }

    if (sentences.length === 0) {
      console.warn(`[SayLoud] snapshot parse failed (${source}): no valid sentences`, {
        rawCount: raw.sentences.length,
        skipped,
      });
      return null;
    }

    return readSnapshot(raw, {
      sentenceCount: sentences.length,
      charsTotal: sentences.reduce((sum, s) => sum + s.text.length, 0),
    });
  }

  // New format: just statistics, no sentences
  const sentenceCount = readNumber(raw.sentenceCount, 0);
  const charsTotal = readNumber(raw.charsTotal, 0);

  // Reject snapshots with no sentences (nothing to restore)
  if (sentenceCount === 0) {
    console.warn(`[SayLoud] snapshot parse failed (${source}): sentenceCount is 0`);
    return null;
  }

  return readSnapshot(raw, { sentenceCount, charsTotal });
}

/**
 * Build the snapshot both formats end up as.
 *
 * Everything but the two counts is stored the same way in both, so the counts
 * are the only thing a caller has to supply: the old format had to count the
 * sentences it was given, the new one reads what was written.
 */
function readSnapshot(
  raw: Record<string, unknown>,
  counts: { sentenceCount: number; charsTotal: number }
): SessionSnapshot {
  return {
    tabId: readNumber(raw.tabId, -1),
    docId: readString(raw.docId, ''),
    sentenceCount: counts.sentenceCount,
    charsTotal: counts.charsTotal,
    index: readNumber(raw.index, 0),
    resumeOffset: readNumber(raw.resumeOffset, 0),
    voice: readString(raw.voice, ''),
    rate: readNumber(raw.rate, 1),
    charsRead: readNumber(raw.charsRead, 0),
    resumeTimeMs: readNumber(raw.resumeTimeMs, 0),
  };
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/** True when two snapshots would store the same thing. */
function sameSnapshot(a: SessionSnapshot | null, b: SessionSnapshot | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.tabId === b.tabId &&
    a.docId === b.docId &&
    a.sentenceCount === b.sentenceCount &&
    a.charsTotal === b.charsTotal &&
    a.index === b.index &&
    a.resumeOffset === b.resumeOffset &&
    a.voice === b.voice &&
    a.rate === b.rate &&
    a.charsRead === b.charsRead &&
    a.resumeTimeMs === b.resumeTimeMs
  );
}
