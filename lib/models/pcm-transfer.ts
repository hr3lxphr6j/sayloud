/**
 * Handing a `Float32Array` to another thread.
 *
 * `postMessage` transfers an `ArrayBuffer`, not a view. A view that covers only
 * part of its buffer — a subarray, or a typed array made over a larger
 * allocation — would transfer the *whole* backing buffer, and the receiver would
 * see a `Float32Array` over all of it: the samples before the view and after it,
 * read as audio. That is a click at best and a wrong length at worst, and it is
 * silent, because the buffer that arrives is a perfectly valid one.
 *
 * The model's output is joined into a fresh buffer today, so this is a guard
 * rather than a fix for a live failure — but it is the difference between
 * "cannot happen because of how the caller allocates" and "cannot happen".
 */

/** `pcm` if its buffer is exactly its samples, a copy of it otherwise. */
export function pcmForTransfer(pcm: Float32Array): Float32Array {
  // A view that starts at zero and covers the whole buffer has nothing outside
  // it to leak into the message, so it can travel as it is.
  return pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength ? pcm : pcm.slice();
}
