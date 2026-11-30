/**
 * `onAsyncMessage` is what keeps the extension working on Chrome before 144.
 *
 * Those versions ignore a promise returned from an `onMessage` listener: the
 * sender gets no reply and the request that was waiting for one hangs. The
 * contract this module has to hold is therefore not "the handler's value comes
 * back" but "the listener answers `true` and calls `sendResponse` later" —
 * which is what these tests check, on the fake browser that implements the real
 * (callback) message semantics.
 *
 * It is also the listener's only sender check. `runtime.sendMessage` is a
 * broadcast — a content script hears it exactly like the offscreen document —
 * so these tests pin down who is answered and who is not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { onAsyncMessage } from '~/lib/runtime';

interface Ping {
  type: 'ping';
  value?: number;
}

function isPing(message: unknown): message is Ping {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'ping'
  );
}

/** A sender from this extension: a content script, or a page opened in a tab. */
function ownSender(): { id: string } {
  return { id: fakeBrowser.runtime.id };
}

/** A sender from this extension that is not a tab: the worker, or the offscreen document. */
function ownNonTabSender(): { id: string; tab?: undefined } {
  return { id: fakeBrowser.runtime.id, tab: undefined };
}

/** Deliver a message the way Chrome does, collecting every reply. */
async function deliver(
  message: unknown,
  sender: unknown
): Promise<{ returned: unknown[]; replies: unknown[] }> {
  const replies: unknown[] = [];
  const returned = await fakeBrowser.runtime.onMessage.trigger(
    message as never,
    sender as never,
    ((reply: unknown) => replies.push(reply)) as never
  );
  return { returned, replies };
}

describe('onAsyncMessage', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it("answers with the handler's value", async () => {
    onAsyncMessage(isPing, async (message) => `pong:${message.value ?? 0}`);

    const { replies } = await deliver({ type: 'ping', value: 3 }, ownSender());

    await vi.waitFor(() => expect(replies).toEqual(['pong:3']));
  });

  it('returns true and replies through sendResponse, not through the promise', async () => {
    onAsyncMessage(isPing, async () => 'pong');

    // What a listener returns is exactly what Chrome before 144 checks; a
    // promise there is ignored rather than awaited.
    const { returned, replies } = await deliver({ type: 'ping' }, ownSender());

    expect(returned).toEqual([true]);
    await vi.waitFor(() => expect(replies).toEqual(['pong']));
  });

  it("ignores a message from another extension's content script", async () => {
    const handler = vi.fn(async () => 'pong');
    onAsyncMessage(isPing, handler);

    const { returned, replies } = await deliver({ type: 'ping' }, { id: 'another-extension' });

    expect(returned).toEqual([undefined]);
    expect(replies).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores a sender with no id at all', async () => {
    const handler = vi.fn(async () => 'pong');
    onAsyncMessage(isPing, handler);

    // What a page would look like if `externally_connectable` ever allowed one.
    const { returned, replies } = await deliver({ type: 'ping' }, {});

    expect(returned).toEqual([undefined]);
    expect(replies).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('requires this extension even when a filter of its own would allow the sender', async () => {
    const handler = vi.fn(async () => 'pong');
    onAsyncMessage(isPing, handler, () => true);

    const { returned } = await deliver({ type: 'ping' }, { id: 'another-extension' });

    expect(returned).toEqual([undefined]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers only the senders the filter accepts', async () => {
    onAsyncMessage(
      isPing,
      async () => 'pong',
      (sender) => sender.tab === undefined
    );

    const fromTab = await deliver({ type: 'ping' }, { ...ownSender(), tab: { id: 7 } });
    expect(fromTab.returned).toEqual([undefined]);
    expect(fromTab.replies).toEqual([]);

    const fromWorker = await deliver({ type: 'ping' }, ownNonTabSender());
    expect(fromWorker.returned).toEqual([true]);
    await vi.waitFor(() => expect(fromWorker.replies).toEqual(['pong']));
  });

  it('leaves a message the predicate rejects for the next listener', async () => {
    const handler = vi.fn(async () => 'pong');
    onAsyncMessage(isPing, handler);

    const { returned, replies } = await deliver({ type: 'pong' }, ownSender());

    expect(returned).toEqual([undefined]);
    expect(replies).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers undefined when the handler rejects, so the sender stops waiting', async () => {
    const failure = new Error('no audio');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onAsyncMessage(isPing, async () => {
      throw failure;
    });

    const { replies } = await deliver({ type: 'ping' }, ownSender());

    await vi.waitFor(() => expect(replies).toEqual([undefined]));
    expect(logged).toHaveBeenCalledWith('[SayLoud] async message handler error', failure);
    logged.mockRestore();
  });
});
