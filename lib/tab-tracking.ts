/**
 * What the service worker tracks about a tab's reader.
 *
 * Two facts with the same lifetime, kept together because both decide one
 * thing: does this tab still have the reader the extension put in it?
 *
 * - Which port the tab's content script is connected with. A reader that
 *   reconnects (a recycled service worker, a stale port) opens a new port
 *   before the old one is noticed to be dead, and the old one's `onDisconnect`
 *   fires last. Forgetting the tab on any disconnect would say "no reader" for
 *   a tab that has one, and the next toolbar click would inject a second copy.
 * - Whether an address change was a new document. `tabs.onUpdated` reports a
 *   `url` for `history.pushState` and for hash changes too, so a URL is not
 *   evidence that the document — and its reader — is gone.
 *
 * Both live here rather than in `background.ts` because a service worker
 * entrypoint has no unit test in this repo, and both are the kind of state
 * machine that a test is worth more for than three lines nobody can call.
 */

/** The tabs that have a reader, each with the port it connected with. */
export class TabPorts<Port> {
  private readonly ports = new Map<number, Port>();

  /** Record a tab's current port, replacing the one it reconnected over. */
  bind(tabId: number, port: Port): void {
    this.ports.set(tabId, port);
  }

  /** Whether the tab has a reader as far as this worker knows. */
  has(tabId: number): boolean {
    return this.ports.has(tabId);
  }

  /**
   * Forget a tab if `port` is still the one it is connected with.
   *
   * Returns whether this call is the one that forgot it, which is also the
   * answer to "was this the current port?".
   */
  release(tabId: number, port: Port): boolean {
    if (this.ports.get(tabId) !== port) return false;
    this.ports.delete(tabId);
    return true;
  }

  /** Forget a tab regardless of which port it had: it was closed or navigated. */
  forget(tabId: number): void {
    this.ports.delete(tabId);
  }
}

/** The slice of `tabs.onUpdated`'s `changeInfo` this needs. */
export interface TabChangeInfo {
  status?: string;
  url?: string;
}

/**
 * True when `tabs.onUpdated` reported a new document rather than a new address.
 *
 * Chosen over comparing `origin + pathname + search`: `pushState` to another
 * path is still the same document — the reader is still on the page, and its
 * sentence offsets still mean what they meant — so no comparison of the URL can
 * tell a navigation from an address change. `status: 'loading'` is the browser
 * saying the old document is going away.
 */
export function isDocumentLoad(changeInfo: TabChangeInfo): boolean {
  return changeInfo.status === 'loading';
}
