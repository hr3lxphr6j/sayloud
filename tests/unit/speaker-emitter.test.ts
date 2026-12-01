import { describe, expect, it, vi } from 'vitest';
import { SpeakerEmitter } from '~/lib/speaker-emitter';

/**
 * The listener bookkeeping every speaker shares.
 *
 * What a listener is allowed to do while it runs is part of the contract: a
 * speaker's handlers unsubscribe themselves (an ended sentence takes its
 * fragment listeners with it), and one handler can tear down another.
 */
describe('SpeakerEmitter', () => {
  it('delivers a payload to the listeners of its own event only', () => {
    const emitter = new SpeakerEmitter();
    const start = vi.fn();
    const word = vi.fn();
    emitter.on('start', start);
    emitter.on('word', word);

    emitter.emit('start', undefined);

    expect(start).toHaveBeenCalledTimes(1);
    expect(word).not.toHaveBeenCalled();
  });

  it('stops calling a listener after it unsubscribes', () => {
    const emitter = new SpeakerEmitter();
    const handler = vi.fn();
    const unsubscribe = emitter.on('end', handler);

    unsubscribe();
    // Idempotent: a handler that removes itself in an `error` branch and again
    // from the outer `finally` must not throw.
    unsubscribe();
    emitter.emit('end', undefined);

    expect(handler).not.toHaveBeenCalled();
  });

  it('finishes the delivery when a listener unsubscribes itself', () => {
    const emitter = new SpeakerEmitter();
    const calls: string[] = [];
    const unsubscribeFirst = emitter.on('word', (span) => {
      calls.push(`first:${span.charEnd}`);
      unsubscribeFirst();
    });
    emitter.on('word', (span) => calls.push(`second:${span.charEnd}`));

    emitter.emit('word', { charStart: 0, charEnd: 2 });

    expect(calls).toEqual(['first:2', 'second:2']);
  });

  it('still calls a listener another one removes mid-delivery', () => {
    // The set is copied before the loop: who receives an event is decided when
    // it is emitted, so a handler cannot uninvite one that was already queued.
    const emitter = new SpeakerEmitter();
    const calls: string[] = [];
    let unsubscribeSecond = (): void => {};
    emitter.on('end', () => {
      calls.push('first');
      unsubscribeSecond();
    });
    unsubscribeSecond = emitter.on('end', () => calls.push('second'));

    emitter.emit('end', undefined);

    expect(calls).toEqual(['first', 'second']);
    // The removal still holds for the next event.
    emitter.emit('end', undefined);
    expect(calls).toEqual(['first', 'second', 'first']);
  });

  it('does not call a listener added while the event is being delivered', () => {
    const emitter = new SpeakerEmitter();
    const late = vi.fn();
    emitter.on('start', () => emitter.on('start', late));

    emitter.emit('start', undefined);

    expect(late).not.toHaveBeenCalled();
  });
});
