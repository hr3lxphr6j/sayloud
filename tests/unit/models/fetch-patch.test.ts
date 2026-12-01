/**
 * The fetch patch, from the two sides a worker cannot show.
 *
 * Installing it is not a one-time thing: the worker installs it on every `init`
 * message, and a handshake that failed is retried on the next sentence — so the
 * second install must not put a second patch over the first. A patched fetch
 * that rewrites twice is invisible while the network works and doubles the
 * requests when the mirror is blocked, which is exactly the case `auto` exists
 * for.
 *
 * The other case is a cancellation: a request the caller already gave up on
 * must not be re-sent to the mirror, because the retry arrives after the reason
 * for the request is gone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFetchPatch, installFetchPatch } from '~/lib/models/fetch-patch';
import { canonicalModelUrl, canonicalVoiceUrl, resolveUrl } from '~/lib/models/urls';

const REPO = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const MODEL_URL = canonicalModelUrl(REPO, 'model.onnx');
const VOICE_URL = canonicalVoiceUrl(REPO, 'voices/af_heart.bin');

/** The error `fetch` throws for a cancelled request, structurally. */
function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createFetchPatch', () => {
  it('retries a blocked request against the other mirror', async () => {
    // The behaviour the idempotency test below is about: one blocked request
    // costs exactly one retry.
    const fetch = vi.fn(async (_input: RequestInfo | URL) => {
      throw new TypeError('failed to fetch');
    });
    const patched = createFetchPatch({
      source: { host: 'huggingface' },
      allowFallback: true,
      fetch,
    });

    await expect(patched(MODEL_URL)).rejects.toThrow('failed to fetch');

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[0]).toBe(resolveUrl(MODEL_URL, { host: 'modelscope' }));
  });

  it('does not re-send a cancelled request to the other mirror', async () => {
    // A cancel is the caller's decision, not a mirror that failed: retrying it
    // would resurrect a request whose reason is gone — and in the worker it
    // would keep the device busy with audio nobody will play.
    const cancelled = abortError();
    const fetch = vi.fn(async (_input: RequestInfo | URL) => {
      throw cancelled;
    });
    const patched = createFetchPatch({
      source: { host: 'huggingface' },
      allowFallback: true,
      fetch,
    });

    await expect(patched(MODEL_URL)).rejects.toBe(cancelled);

    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('installFetchPatch', () => {
  it('installs one patch however many times it is called', async () => {
    // The worker calls this on every `init`, and a failed handshake repeats
    // that message. Stacked patches would resolve the source once per layer and
    // retry a blocked voice request once per layer too.
    const blocked = new TypeError('failed to fetch');
    const fetch = vi.fn(async (_input: RequestInfo | URL) => {
      throw blocked;
    });
    vi.stubGlobal('fetch', fetch);

    installFetchPatch({ source: { host: 'huggingface' }, allowFallback: true });
    installFetchPatch({ source: { host: 'huggingface' }, allowFallback: true });

    await expect(globalThis.fetch(VOICE_URL)).rejects.toBe(blocked);

    // The original request and the one fallback retry, not one pair per install.
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps rewriting for the source of the newest install', async () => {
    const requested: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response(new Uint8Array([1, 2, 3]));
    });
    vi.stubGlobal('fetch', fetch);

    installFetchPatch({ source: { host: 'huggingface' } });
    installFetchPatch({ source: { host: 'modelscope' } });

    await globalThis.fetch(MODEL_URL);

    expect(requested).toEqual([resolveUrl(MODEL_URL, { host: 'modelscope' })]);
  });
});
