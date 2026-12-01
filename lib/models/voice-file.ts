/**
 * Reading a voice's style vector, with the checks that make a bad read name
 * its cause.
 *
 * Split out of the engine because it is the one part of synthesis that talks
 * to a file rather than to the model, and because its failure modes — a mirror
 * that answers 200 with an error page, a cache entry that holds one — are
 * worth testing without an ONNX session in the room.
 */
import { errorMessage } from '../providers/errors';
import { KOKORO_VOICES_CACHE } from './urls';

/**
 * The slice of Cache Storage this module uses.
 *
 * Declared here rather than using `Cache` so the bucket can be injected: the
 * engine already owns the bucket it reads through, and a test should not have
 * to stub a global.
 */
export interface VoiceCacheBucket {
  match(key: string): Promise<Response | undefined>;
  delete(key: string): Promise<boolean>;
  put(key: string, response: Response): Promise<void>;
}

/** Opening the voice bucket by name, as the engine and the downloader do. */
export type OpenVoiceCache = (name: string) => Promise<VoiceCacheBucket>;

/** The default bucket lookup: the page's own Cache Storage. */
const openVoicesCache: OpenVoiceCache = (name) => caches.open(name);

/**
 * A style vector read out of a response, with the checks that make a bad read
 * name its cause.
 *
 * The bytes have to be a float array, or the model's `style` tensor cannot be
 * built from them — and the failure a caller would otherwise see is a bare
 * "byte length of Float32Array should be a multiple of 4" that says nothing
 * about which file, from where, was wrong. A cache hit that fails the check is
 * evicted and the fetch is retried once: a response that *looked* like a
 * success when it was downloaded (a mirror answering 200 with an error page)
 * must not be served to every sentence forever.
 *
 * The shape is deliberately the same for both sources, so the caller stays
 * ignorant of which one answered.
 *
 * @param voiceId the voice the file belongs to, for the error messages.
 * @param key the Cache Storage key the file lives under, and the URL the
 *   network fetch goes to (the engine's fetch patch resolves it).
 * @param cached the cache lookup, so the caller owns its bucket.
 * @param network the fetch, so the caller owns its patch.
 * @param openCache the bucket lookup, so the write-back lands where the caller
 *   reads from; defaults to the page's Cache Storage.
 */
export async function readStyleVector(
  voiceId: string,
  key: string,
  cached: () => Promise<Response | undefined>,
  network: () => Promise<Response>,
  openCache: OpenVoiceCache = openVoicesCache
): Promise<Float32Array> {
  const hit = await cached();
  if (hit) {
    const vector = await styleVector(voiceId, hit, `cache: ${key}`);
    if (vector) return vector;
    // The cache held bytes that are not a style vector — an error page some
    // mirror once answered with a 200. Evict it and give the network its
    // chance, instead of serving the same bad bytes to every sentence.
    const bucket = await openCache(KOKORO_VOICES_CACHE);
    await bucket.delete(key);
  }

  const response = await network();
  if (!response.ok) {
    throw new Error(`the voice file request for ${voiceId} answered ${response.status} (${key})`);
  }
  // Keep a copy for the cache before the body is read for the vector: a voice
  // fetched here (rather than by the downloader) was otherwise never written
  // back, so `kokoro-js`'s lookup missed it and the next document fetched it
  // again.
  const copy = response.clone();
  const vector = await styleVector(voiceId, response, key);
  if (!vector) {
    throw new Error(
      `the voice file for ${voiceId} is not a style vector: ${response.url} did not answer with one`
    );
  }
  await writeBack(openCache, key, copy);
  return vector;
}

/**
 * Store the fetched voice under the key the engine looks it up by.
 *
 * Best effort: the vector is already valid, and playback must not fail because
 * the cache is full. A miss only costs one refetch next session.
 */
async function writeBack(openCache: OpenVoiceCache, key: string, body: Response): Promise<void> {
  try {
    const bucket = await openCache(KOKORO_VOICES_CACHE);
    await bucket.put(key, body);
  } catch (error) {
    console.warn(`[SayLoud] could not cache the voice file ${key}: ${errorMessage(error)}`);
  }
}

/** The style vector in `response`, or `undefined` when the bytes are not one. */
async function styleVector(
  voiceId: string,
  response: Response,
  from: string
): Promise<Float32Array | undefined> {
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0 || buffer.byteLength % 4 !== 0) {
    console.warn(
      `[SayLoud] the voice file for ${voiceId} is not a style vector: ${buffer.byteLength} bytes from ${from}`
    );
    return undefined;
  }
  return new Float32Array(buffer);
}
