/**
 * Answering a runtime message the way every Chrome understands.
 *
 * Chrome only began accepting a promise as the return value of an `onMessage`
 * listener in 144. Before that the promise was ignored: the sender's
 * `sendMessage` never saw a reply, and the engine waited on an answer that was
 * never going to arrive. `sendResponse` plus a listener that returns `true` is
 * the one shape every version supports, so every asynchronous listener goes
 * through here instead of returning its promise.
 *
 * `runtime.sendMessage` is also not addressed to anyone in particular: every
 * extension context and every content script hears it, and the message carries
 * only what its sender chose to put in it. Who sent it is therefore a decision
 * each listener has to make for itself, which is what `accept` is for.
 */
import { type Browser, browser } from 'wxt/browser';

/** The sender Chrome describes to an `onMessage` listener. */
export type MessageSender = Browser.runtime.MessageSender;

/** A further restriction on the senders a listener answers. */
export type SenderFilter = (sender: MessageSender) => boolean;

/**
 * Whether the message came from this extension at all.
 *
 * `sender.id` is Chrome's answer and not the sender's: a content script on a
 * page SayLoud reads reports this extension's id, another extension's page
 * reports its own, and a web page's message — were one ever allowed through —
 * reports nothing. Every listener starts by requiring this.
 */
export function isOwnSender(sender: MessageSender | undefined): boolean {
  return sender?.id === browser.runtime.id;
}

/**
 * Whether the message came from this extension without being a tab.
 *
 * The service worker and the offscreen document have no `tab`; a content script
 * always does, and so does an extension page opened in a tab. A command that
 * only these two contexts send is restricted this way so a content script
 * cannot drive the audio engine on the user's behalf.
 */
export function isOwnNonTabSender(sender: MessageSender | undefined): boolean {
  return isOwnSender(sender) && sender?.tab === undefined;
}

/** A reply, handed back once; the sender may already have stopped waiting. */
function respond(sendResponse: (response?: unknown) => void, reply: unknown): void {
  try {
    sendResponse(reply);
  } catch (error) {
    // The channel closes when the other end goes away — a viewer tab that
    // navigated, a document Chrome reclaimed. There is nobody left to tell.
    console.warn('[SayLoud] the message reply could not be delivered', error);
  }
}

/**
 * Register a listener for the messages `predicate` accepts, answering with the
 * promise's value.
 *
 * A message from another extension, or from a sender `accept` turns down, is
 * ignored before the predicate is even consulted — it is not this handler's to
 * answer, and no reply channel is held open for it. `accept` can only narrow
 * the senders further: `sender.id` is checked whatever it says.
 *
 * A message the predicate rejects is left alone — the listener returns nothing,
 * so Chrome offers it to the next listener, and the reply channel is only kept
 * open for the message this handler is actually going to answer.
 *
 * A rejected handler answers with `undefined` rather than leaving the sender to
 * time out: the callers already treat a missing reply as a failure, and the
 * error is reported here where the stack still means something.
 */
export function onAsyncMessage<Message, Reply>(
  predicate: (message: unknown) => message is Message,
  handler: (message: Message) => Promise<Reply>,
  accept?: SenderFilter
): void {
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isOwnSender(sender)) return;
    if (accept && !accept(sender)) return;
    if (!predicate(message)) return;
    handler(message).then(
      (reply) => respond(sendResponse, reply),
      (error: unknown) => {
        console.error('[SayLoud] async message handler error', error);
        respond(sendResponse, undefined);
      }
    );
    // Tells Chrome the reply arrives later; without it the channel closes the
    // moment this listener returns and `sendResponse` has nowhere to go.
    return true;
  });
}
