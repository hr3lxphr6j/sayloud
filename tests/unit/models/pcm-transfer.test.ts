/**
 * Handing PCM to the main thread.
 *
 * `postMessage` transfers a buffer, not a view. The guard is the difference
 * between "the caller happens to allocate a fresh buffer" and "a view cannot
 * leak the samples around it into the message".
 */
import { describe, expect, it } from 'vitest';
import { pcmForTransfer } from '~/lib/models/pcm-transfer';

describe('pcmForTransfer', () => {
  it('passes a whole-buffer array through without copying', () => {
    const pcm = new Float32Array([0.1, 0.2]);

    expect(pcmForTransfer(pcm)).toBe(pcm);
  });

  it('copies a view so only its own samples are transferred', () => {
    // A three-sample view over a five-sample allocation: transferring
    // `view.buffer` would send all five, and the receiver would play the two
    // samples before the view as if they were part of it.
    const backing = new Float32Array([9, 9, 0.1, 0.2, 9]);
    const view = backing.subarray(2, 4);

    const result = pcmForTransfer(view);

    expect(result).not.toBe(view);
    // Float32 rounds the literals; compare as float32 rather than as text.
    expect([...result]).toEqual([Math.fround(0.1), Math.fround(0.2)]);
    // The copy is what makes the transfer a whole buffer: offset 0, and a
    // buffer no larger than the samples.
    expect(result.byteOffset).toBe(0);
    expect(result.buffer.byteLength).toBe(view.byteLength);
    // And it is a copy, so the original is left as it was.
    expect([...backing]).toEqual([9, 9, Math.fround(0.1), Math.fround(0.2), 9]);
  });

  it('copies an empty view rather than transferring the allocation behind it', () => {
    const backing = new Float32Array([1, 2, 3]);
    const empty = backing.subarray(1, 1);

    const result = pcmForTransfer(empty);

    expect(result).toHaveLength(0);
    expect(result.buffer.byteLength).toBe(0);
  });
});
