/**
 * The provider error codes, as data.
 *
 * `ProviderErrorCode` is a union of string literals, which is enough for
 * everything that stays inside one compiled unit — but the codes also cross
 * boundaries: a worker answers with one, and the offscreen document sends one
 * to the service worker. On the receiving side of a `postMessage` there is no
 * compiler, so the set has to exist at runtime, and it has to be the same set.
 *
 * The table is `satisfies Record<ProviderErrorCode, true>`, so a code added to
 * the union without being added here — or a name that is not a code at all — is
 * a compile error rather than a message the guard quietly refuses.
 */
import type { ProviderErrorCode } from './errors';

const CODES = {
  'invalid-key': true,
  'not-activated': true,
  'service-unavailable': true,
  'voice-mismatch': true,
  'rate-limit': true,
  'no-quota': true,
  'network-error': true,
  'model-missing': true,
  'model-host-unreachable': true,
  'model-download-failed': true,
  'model-load-failed': true,
  'device-unavailable': true,
  unknown: true,
} satisfies Record<ProviderErrorCode, true>;

const KNOWN: ReadonlySet<string> = new Set(Object.keys(CODES));

/** True for a code this build knows: one a caller can act on. */
export function isProviderErrorCode(value: unknown): value is ProviderErrorCode {
  return typeof value === 'string' && KNOWN.has(value);
}
