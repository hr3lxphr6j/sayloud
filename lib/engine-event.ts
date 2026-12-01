/**
 * The engine's events, as the reader receives them.
 *
 * A port message is not a trusted boundary, for the same reason a worker's
 * message is not: the service worker can be a version behind the content
 * script, and a message already in flight when either end was reloaded arrives
 * at code that has never seen its shape. The reader used to cast whatever
 * arrived to `EngineEvent` and switch on it, which made a `status` without a
 * `phase` the reader's own crash rather than a message it could ignore.
 *
 * The guard checks the fields the reader reads, not the whole interface: a
 * message that carries extra ones is a newer worker's, and refusing it would
 * break the pairing in the other direction.
 */
import { type EngineEvent, type EnginePhase, isVoiceSelectionError } from './protocol';

const PHASES: ReadonlySet<string> = new Set<EnginePhase>([
  'idle',
  'loading',
  'playing',
  'paused',
  'ended',
  'error',
]);

/** The errors an engine status can carry, aside from the parameterised one. */
const STATUS_ERRORS: ReadonlySet<string> = new Set(['no-content', 'no-voice', 'tts-error']);

/** True for an engine event this build understands. */
export function isEngineEvent(value: unknown): value is EngineEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as Record<string, unknown>;

  switch (event.type) {
    case 'status':
      return isStatus(event.status);
    case 'word':
      return (
        isFiniteNumber(event.index) &&
        isFiniteNumber(event.charStart) &&
        isFiniteNumber(event.charEnd)
      );
    case 'session-lost':
      return true;
    default:
      return false;
  }
}

function isStatus(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const status = value as Record<string, unknown>;

  return (
    typeof status.phase === 'string' &&
    PHASES.has(status.phase) &&
    isFiniteNumber(status.index) &&
    isFiniteNumber(status.total) &&
    isFiniteNumber(status.rate) &&
    typeof status.voice === 'string' &&
    isFiniteNumber(status.charsRead) &&
    isFiniteNumber(status.charsTotal) &&
    isFiniteNumber(status.charsPerSec) &&
    (status.error === undefined || isStatusError(status.error)) &&
    (status.errorMessage === undefined || typeof status.errorMessage === 'string')
  );
}

function isStatusError(value: unknown): boolean {
  return typeof value === 'string' && (STATUS_ERRORS.has(value) || isVoiceSelectionError(value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
