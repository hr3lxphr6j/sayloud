/**
 * What the service worker remembers about a tab, and when it forgets it.
 *
 * Both halves are about a false negative: a tab that still has a reader being
 * reported as empty. The first causes a second content script in the same page,
 * the second stops the reading in every single-page app that updates its
 * address.
 */
import { describe, expect, it } from 'vitest';
import { isDocumentLoad, TabPorts } from '~/lib/tab-tracking';

describe('TabPorts', () => {
  it('knows a tab it has bound', () => {
    const tabs = new TabPorts<string>();
    tabs.bind(7, 'first');

    expect(tabs.has(7)).toBe(true);
    expect(tabs.has(8)).toBe(false);
  });

  it('keeps the tab when the port it replaced disconnects late', () => {
    // What a reconnect looks like: the new port is opened and bound before the
    // old one's `onDisconnect` fires. Forgetting the tab here would say "no
    // reader" for a tab that has one, and the next toolbar click would inject a
    // second copy into the page.
    const tabs = new TabPorts<string>();
    tabs.bind(7, 'old');
    tabs.bind(7, 'new');

    expect(tabs.release(7, 'old')).toBe(false);
    expect(tabs.has(7)).toBe(true);

    expect(tabs.release(7, 'new')).toBe(true);
    expect(tabs.has(7)).toBe(false);
  });

  it('forgets a tab whatever port it had', () => {
    // A closed tab and a navigation are not a disconnect this class can match:
    // the port may never report one at all.
    const tabs = new TabPorts<string>();
    tabs.bind(7, 'port');

    tabs.forget(7);

    expect(tabs.has(7)).toBe(false);
  });

  it('has nothing to release for a tab that was never bound', () => {
    const tabs = new TabPorts<string>();

    expect(tabs.release(7, 'port')).toBe(false);
    expect(tabs.has(7)).toBe(false);
  });
});

describe('isDocumentLoad', () => {
  it('treats a loading status as a new document', () => {
    expect(isDocumentLoad({ status: 'loading', url: 'https://example.test/b' })).toBe(true);
  });

  it('does not treat a URL on its own as a navigation', () => {
    // Chrome reports `{ url }` for a hash change and for `history.pushState`,
    // which are the same document at a new address: the reader is still on the
    // page and its sentence offsets still mean what they meant.
    expect(isDocumentLoad({ url: 'https://example.test/article#section-2' })).toBe(false);
    expect(isDocumentLoad({ url: 'https://example.test/other-path' })).toBe(false);
    expect(isDocumentLoad({})).toBe(false);
  });

  it('does not treat a completed load as a new one', () => {
    expect(isDocumentLoad({ status: 'complete', url: 'https://example.test/b' })).toBe(false);
  });
});
