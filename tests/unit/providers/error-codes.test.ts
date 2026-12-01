/**
 * The provider error codes, as data.
 *
 * The codes cross a thread and a context boundary, where nothing checks their
 * type. The table is pinned to the union by the compiler; this is the test that
 * says the runtime set matches what the table lists, and that a code from
 * another version is refused rather than carried into the panel.
 */
import { describe, expect, it } from 'vitest';
import { isProviderErrorCode } from '~/lib/providers/error-codes';

describe('isProviderErrorCode', () => {
  it('knows every code a provider can answer with', () => {
    for (const code of [
      'invalid-key',
      'not-activated',
      'service-unavailable',
      'voice-mismatch',
      'rate-limit',
      'no-quota',
      'network-error',
      'model-missing',
      'model-host-unreachable',
      'model-download-failed',
      'model-load-failed',
      'device-unavailable',
      'unknown',
    ]) {
      expect(isProviderErrorCode(code)).toBe(true);
    }
  });

  it.each([
    ['a code that was renamed', 'invalid-api-key'],
    ['an audio failure, which is not a provider code', 'audio-error'],
    ['an empty string', ''],
    ['a number', 1],
    ['null', null],
    ['an object with the right shape', { code: 'unknown' }],
  ])('refuses %s', (_label, value) => {
    expect(isProviderErrorCode(value)).toBe(false);
  });
});
