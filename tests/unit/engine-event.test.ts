/**
 * The reader's half of the engine channel, as a guard.
 *
 * The service worker can be a version behind the content script — a profile
 * updated while a page kept its old reader, or the other way round — and a
 * message already in flight when either end was replaced arrives at code that
 * has never seen its shape. The reader used to cast it and switch, so a
 * malformed `status` became a `TypeError` inside the panel rather than a
 * message it ignored.
 */
import { describe, expect, it } from 'vitest';
import { isEngineEvent } from '~/lib/engine-event';
import type { EngineStatus } from '~/lib/protocol';

const STATUS: EngineStatus = {
  phase: 'playing',
  index: 1,
  total: 3,
  rate: 1,
  voice: 'Samantha',
  charsRead: 20,
  charsTotal: 60,
  charsPerSec: 5,
};

describe('isEngineEvent', () => {
  it('accepts every event the engine sends', () => {
    expect(isEngineEvent({ type: 'status', status: STATUS })).toBe(true);
    expect(isEngineEvent({ type: 'word', index: 1, charStart: 0, charEnd: 5 })).toBe(true);
    expect(isEngineEvent({ type: 'session-lost' })).toBe(true);
  });

  it('accepts the errored and parameterised status fields', () => {
    expect(
      isEngineEvent({
        type: 'status',
        status: { ...STATUS, phase: 'error', error: 'no-voice-selected:dashscope' },
      })
    ).toBe(true);
    expect(
      isEngineEvent({
        type: 'status',
        status: { ...STATUS, error: 'tts-error', errorMessage: 'x' },
      })
    ).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'status'],
    ['an array', []],
    ['a type this build does not have', { type: 'command' }],
    ['no type', {}],
    ['a status with no status object', { type: 'status' }],
    ['a status that is not an object', { type: 'status', status: 'playing' }],
    ['a status with no phase', { type: 'status', status: { ...STATUS, phase: undefined } }],
    [
      'a phase this build does not have',
      { type: 'status', status: { ...STATUS, phase: 'jumping' } },
    ],
    ['a status with a text index', { type: 'status', status: { ...STATUS, index: '1' } }],
    ['a status with a NaN rate', { type: 'status', status: { ...STATUS, rate: Number.NaN } }],
    ['a status with no voice', { type: 'status', status: { ...STATUS, voice: undefined } }],
    ['a status with an unknown error', { type: 'status', status: { ...STATUS, error: 'boom' } }],
    ['a word with no offsets', { type: 'word', index: 0 }],
    ['a word with NaN offsets', { type: 'word', index: 0, charStart: 0, charEnd: Number.NaN }],
  ])('refuses %s', (_label, value) => {
    expect(isEngineEvent(value)).toBe(false);
  });

  it('keeps a newer worker able to send fields this build does not read', () => {
    expect(isEngineEvent({ type: 'session-lost', reason: 'recycled' })).toBe(true);
    expect(
      isEngineEvent({ type: 'word', index: 0, charStart: 0, charEnd: 2, confidence: 0.5 })
    ).toBe(true);
  });
});
