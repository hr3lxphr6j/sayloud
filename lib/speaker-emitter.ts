/**
 * The event plumbing every `Speaker` shares, and the events it is made of.
 *
 * What a speaker's events *mean* is its own business; how a listener is held is
 * not. One set per event, an unsubscribe that is safe to call twice, and a
 * payload delivered only to the listeners of the event it belongs to are the
 * same in all three speakers, and were copied into each of them.
 *
 * The sets are typed per event instead of being one `Set<(payload: never) => void>`:
 * a handler's parameter type is then checked where it is added and where it is
 * called, rather than asserted at both ends.
 *
 * `SpeakerEvents` lives here rather than next to the `Speaker` interface, which
 * is where it is used: this module would otherwise have to import it from
 * `speaker.ts`, while `speaker.ts` imports the emitter — a cycle for the sake of
 * one declaration. `speaker.ts` re-exports both types, so `~/lib/speaker` stays
 * the name callers know them by.
 */

/** Word span in sentence-relative character offsets. */
export interface WordSpan {
  charStart: number;
  charEnd: number;
}

export interface SpeakerEvents {
  start: undefined;
  word: WordSpan;
  end: undefined;
  error: string;
  /** Emitted when playback is paused, with the current position in milliseconds. */
  paused: number;
}

type Listener<K extends keyof SpeakerEvents> = (payload: SpeakerEvents[K]) => void;

/** One set per event, each typed for that event's payload. */
type ListenerSets = { [K in keyof SpeakerEvents]: Set<Listener<K>> };

export class SpeakerEmitter {
  private readonly listeners: ListenerSets = {
    start: new Set(),
    word: new Set(),
    end: new Set(),
    error: new Set(),
    paused: new Set(),
  };

  /**
   * Listen for one event.
   *
   * The unsubscribe closes over the set rather than looking it up again, so it
   * keeps working after `clear()`: the set is emptied, never replaced, and
   * removing a handler it no longer holds is a no-op.
   */
  on<K extends keyof SpeakerEvents>(event: K, handler: Listener<K>): () => void {
    const handlers = this.listeners[event];
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }

  emit<K extends keyof SpeakerEvents>(event: K, payload: SpeakerEvents[K]): void {
    // The set is copied before the loop, so the listeners of an event are the
    // ones subscribed when it was emitted. Iterating the live set instead lets
    // a handler unsubscribe another one that has not run yet, which silently
    // drops that listener's copy of an event it was already there for; it also
    // lets a handler subscribe a new one that then runs inside the same emit.
    // One array per event is cheap next to the playback it reports.
    for (const handler of [...this.listeners[event]]) handler(payload);
  }

  /** Forget every listener, without a `removeListener` for each of them. */
  clear(): void {
    for (const handlers of Object.values(this.listeners)) handlers.clear();
  }
}
