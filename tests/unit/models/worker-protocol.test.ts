/**
 * The kokoro worker's channel, from the side that has to trust it.
 *
 * `synthesize` carries pieces of prepared text rather than the sentence itself,
 * plus a `count`, so the guard is what keeps a stale worker from being handed a
 * message it would read as something else. A worker from a previous version
 * would see `synthesize` with no `text` and synthesize `undefined`.
 */
import { describe, expect, it } from 'vitest';
import { isWorkerReply, isWorkerRequest } from '~/lib/models/worker-protocol';

const SOURCE = { host: 'modelscope' } as const;

describe('isWorkerRequest', () => {
  it('accepts every request the engine sends', () => {
    expect(isWorkerRequest({ type: 'init', id: 1, source: SOURCE, allowFallback: false })).toBe(
      true
    );
    expect(
      isWorkerRequest({
        type: 'load',
        id: 2,
        modelId: 'kokoro-82m',
        tierId: 'fp32',
        device: 'wasm',
      })
    ).toBe(true);
    expect(isWorkerRequest({ type: 'count', id: 3, phonemes: 'həlˈoʊ' })).toBe(true);
    expect(
      isWorkerRequest({
        type: 'synthesize',
        id: 4,
        pieces: [{ ipa: 'həlˈoʊ' }],
        voiceId: 'af_heart',
        lang: 'en-US',
      })
    ).toBe(true);
    expect(isWorkerRequest({ type: 'cancel', id: 5 })).toBe(true);
    expect(isWorkerRequest({ type: 'dispose' })).toBe(true);
  });

  it('refuses a synthesize that still carries the raw sentence', () => {
    // The message a previous version of the engine sent. Accepting it would
    // mean synthesizing `undefined`.
    expect(
      isWorkerRequest({
        type: 'synthesize',
        id: 1,
        text: 'hello',
        voiceId: 'af_heart',
        lang: 'en-US',
      })
    ).toBe(false);
  });

  it('refuses pieces that are not pieces', () => {
    const base = { type: 'synthesize', id: 1, voiceId: 'af_heart', lang: 'en-US' };
    expect(isWorkerRequest({ ...base, pieces: [] })).toBe(false);
    expect(isWorkerRequest({ ...base, pieces: 'həlˈoʊ' })).toBe(false);
    // No `ipa` at all — the shape a previous version sent, when a piece carried
    // the raw text as well. It is refused for the same reason: `render` reads
    // `piece.ipa` and would tokenize `undefined`.
    expect(isWorkerRequest({ ...base, pieces: [{ text: 'hello' }] })).toBe(false);
    expect(isWorkerRequest({ ...base, pieces: [{ ipa: 7 }] })).toBe(false);
    expect(isWorkerRequest({ ...base, pieces: [{ ipa: undefined }] })).toBe(false);
    expect(isWorkerRequest({ ...base, pieces: [null] })).toBe(false);
    // And a piece that carries *only* the IPA is the shape that works.
    expect(isWorkerRequest({ ...base, pieces: [{ ipa: 'a' }] })).toBe(true);
    // Extra fields are not rejected — `isSynthesizePiece` is a type guard, not a
    // schema — so the one that used to travel is accepted as long as the IPA is
    // there. Asserted so the comment above is not mistaken for a validator.
    expect(isWorkerRequest({ ...base, pieces: [{ text: 'a', ipa: 'a' }] })).toBe(true);
  });

  it('refuses spans the engine would do arithmetic on', () => {
    // The engine maps each span onto audio time, so a missing or non-numeric
    // offset becomes a `NaN` word timing instead of an error.
    const base = { type: 'synthesize', id: 1, voiceId: 'af_heart', lang: 'en-US' };
    const span = { charStart: 0, charEnd: 5, phonemeStart: 0, phonemeEnd: 4 };
    expect(isWorkerRequest({ ...base, pieces: [{ ipa: 'a', spans: [span] }] })).toBe(true);
    expect(isWorkerRequest({ ...base, pieces: [{ ipa: 'a', spans: [] }] })).toBe(true);
    expect(isWorkerRequest({ ...base, pieces: [{ ipa: 'a', spans: {} }] })).toBe(false);
    expect(
      isWorkerRequest({ ...base, pieces: [{ ipa: 'a', spans: [{ charStart: 0, charEnd: 5 }] }] })
    ).toBe(false);
    expect(
      isWorkerRequest({
        ...base,
        pieces: [{ ipa: 'a', spans: [{ ...span, phonemeEnd: Number.NaN }] }],
      })
    ).toBe(false);
  });

  it('refuses a count with nothing to count', () => {
    expect(isWorkerRequest({ type: 'count', id: 1 })).toBe(false);
    expect(isWorkerRequest({ type: 'count', id: 1, phonemes: 7 })).toBe(false);
  });

  it('applies the same strict source rule as the offscreen document', () => {
    const init = (source: unknown): unknown => ({
      type: 'init',
      id: 1,
      source,
      allowFallback: false,
    });
    expect(isWorkerRequest(init({ host: 'custom', customHostUrl: 'https://mirror.test' }))).toBe(
      true
    );
    // Same rule as the offscreen document: a local http mirror is fine, a
    // scheme `fetch` should never see is not. A rule that differed would
    // deliver a message whose only reader silently drops it.
    expect(isWorkerRequest(init({ host: 'custom', customHostUrl: 'http://localhost:8080' }))).toBe(
      true
    );
    expect(isWorkerRequest(init({ host: 'custom', customHostUrl: 'file:///models' }))).toBe(false);
    expect(
      isWorkerRequest(init({ host: 'custom', customHostUrl: 'https://mirror.test', revision: 1 }))
    ).toBe(false);
  });
});

describe('isWorkerReply', () => {
  it('accepts every reply the worker sends', () => {
    expect(isWorkerReply({ type: 'ready', id: 1 })).toBe(true);
    expect(
      isWorkerReply({ type: 'loaded', id: 1, info: { device: 'wasm', sessionInitMs: 1 } })
    ).toBe(true);
    expect(isWorkerReply({ type: 'counted', id: 1, tokens: 0 })).toBe(true);
    expect(
      isWorkerReply({ type: 'pcm', id: 1, pcm: new Float32Array(2), sampleRate: 24_000 })
    ).toBe(true);
    expect(isWorkerReply({ type: 'error', id: 1, code: 'unknown', message: 'boom' })).toBe(true);
  });

  it('refuses a reply that is not what the caller reads', () => {
    expect(isWorkerReply({ type: 'counted', id: 1 })).toBe(false);
    expect(isWorkerReply({ type: 'counted', id: 1, tokens: -1 })).toBe(false);
    expect(isWorkerReply({ type: 'counted', id: 1, tokens: '3' })).toBe(false);
  });

  it('refuses a sample rate that cannot time anything', () => {
    // The engine divides by this to turn samples into milliseconds, so zero and
    // a non-number are both unusable — and neither is a rate a real model
    // reports, so refusing them cannot drop a working sentence.
    const pcm = new Float32Array(2);
    expect(isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: 0 })).toBe(false);
    expect(isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: -24_000 })).toBe(false);
    expect(isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: Number.NaN })).toBe(false);
    expect(isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: '24000' })).toBe(false);
  });

  it('refuses timings it would have to do arithmetic on', () => {
    const pcm = new Float32Array(2);
    const timing = { charStart: 0, charEnd: 5, startMs: 0, endMs: 120 };
    expect(isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: 24_000, timings: [timing] })).toBe(
      true
    );
    expect(isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: 24_000, timings: {} })).toBe(false);
    expect(
      isWorkerReply({ type: 'pcm', id: 1, pcm, sampleRate: 24_000, timings: [{ charStart: 0 }] })
    ).toBe(false);
    expect(
      isWorkerReply({
        type: 'pcm',
        id: 1,
        pcm,
        sampleRate: 24_000,
        timings: [{ ...timing, endMs: Number.POSITIVE_INFINITY }],
      })
    ).toBe(false);
  });

  it('refuses an error code this build would have no sentence for', () => {
    expect(isWorkerReply({ type: 'error', id: 1, code: 'invalid-api-key', message: 'no' })).toBe(
      false
    );
    expect(isWorkerReply({ type: 'error', id: 1, code: 'model-load-failed', message: 'no' })).toBe(
      true
    );
  });

  it('refuses a type this build does not have', () => {
    expect(isWorkerReply({ type: 'phonemized', id: 1, phonemes: 'a' })).toBe(false);
    expect(isWorkerReply({ type: 'ready' })).toBe(false);
  });
});
