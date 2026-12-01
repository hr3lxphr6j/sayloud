import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { PDF_VIEWER_PATH } from '~/lib/pdf/dnr';
import {
  base64ByteLength,
  isOwnViewerUrl,
  isPdfTab,
  MAX_STAGED_BYTES,
  stagePdfBase64,
  takePdfBase64,
} from '~/lib/pdf/tab';

/** The page `runtime.getURL` is made to answer with, on the id the urls below use. */
const VIEWER_URL = 'chrome-extension://abc/pdf-viewer.html';

const getURL = vi.fn((path: string) => `chrome-extension://abc${path}`);

beforeEach(() => {
  getURL.mockClear();
  // `isOwnViewerUrl` names the viewer through `runtime.getURL`, and the fake
  // browser leaves that unimplemented.
  fakeBrowser.runtime.getURL = getURL;
});

describe('isPdfTab', () => {
  it('recognises a local pdf', () => {
    expect(isPdfTab({ url: 'file:///tmp/a.pdf' })).toBe(true);
  });

  it('recognises an online pdf and ignores its query', () => {
    expect(isPdfTab({ url: 'https://example.com/a.pdf?x=1' })).toBe(true);
  });

  it('is not fooled by an ordinary page', () => {
    expect(isPdfTab({ url: 'https://example.com/article' })).toBe(false);
  });

  it('ignores the hash and the case of the extension', () => {
    expect(isPdfTab({ url: 'https://example.com/A.PDF#page=2' })).toBe(true);
  });

  it('does not treat the pdf viewer page as a document to read', () => {
    expect(isPdfTab({ url: `${VIEWER_URL}#3f4d2c1a-0000-4000-8000-000000000000` })).toBe(false);
  });

  it('follows the built-in viewer to the document it opened', () => {
    expect(
      isPdfTab({
        url: 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?https://example.com/a.pdf',
      })
    ).toBe(true);
    expect(
      isPdfTab({
        url: 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?https://example.com/a',
      })
    ).toBe(false);
  });

  it('answers false for a tab without a url', () => {
    expect(isPdfTab({})).toBe(false);
  });
});

describe('isOwnViewerUrl', () => {
  it('recognises the viewer page itself', () => {
    expect(isOwnViewerUrl(`${VIEWER_URL}#missing`)).toBe(true);
    expect(getURL).toHaveBeenCalledWith(PDF_VIEWER_PATH);
  });

  it('recognises the viewer page with no suffix, or with a query', () => {
    expect(isOwnViewerUrl(VIEWER_URL)).toBe(true);
    expect(isOwnViewerUrl(`${VIEWER_URL}?id=1`)).toBe(true);
  });

  it("is not fooled by another extension's page of the same name", () => {
    expect(isOwnViewerUrl('chrome-extension://other-extension/pdf-viewer.html#missing')).toBe(
      false
    );
  });

  it('is not fooled by a longer path on its own origin', () => {
    expect(isOwnViewerUrl(`${VIEWER_URL}.bak`)).toBe(false);
    expect(isOwnViewerUrl(`${VIEWER_URL}/index.html`)).toBe(false);
  });

  it('is not fooled by a document or a page with the same name', () => {
    expect(isOwnViewerUrl('https://example.com/pdf-viewer.html')).toBe(false);
    expect(isOwnViewerUrl('chrome-extension://abc/reader.html')).toBe(false);
  });

  it('takes the viewer url from the caller rather than from the browser', () => {
    const injected = 'chrome-extension://other-extension/pdf-viewer.html';
    expect(isOwnViewerUrl(`${injected}#missing`, injected)).toBe(true);
    expect(isOwnViewerUrl(`${VIEWER_URL}#missing`, injected)).toBe(false);
  });
});

describe('staged pdf bytes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A base64 string for `bytes` bytes of document. */
  function encoded(bytes: number): string {
    return btoa('x'.repeat(bytes));
  }

  /**
   * A fresh copy of the staging module.
   *
   * The staged map is module state, so a budget test that reused it would be
   * measuring whatever the tests above happened to leave behind.
   */
  async function freshStaging() {
    vi.resetModules();
    return import('~/lib/pdf/tab');
  }

  it('hands the bytes over exactly once', () => {
    const id = stagePdfBase64(encoded(3));

    expect(typeof id).toBe('string');
    expect(id?.length).toBeGreaterThan(0);

    const taken = takePdfBase64(id as string);
    expect(taken).toBe(encoded(3));

    expect(takePdfBase64(id as string)).toBeNull();
  });

  it('gives every document its own id', () => {
    const first = stagePdfBase64(encoded(1));
    const second = stagePdfBase64(encoded(1));
    expect(first).not.toBe(second);
  });

  it('drops bytes nobody asked for within a minute', () => {
    vi.useFakeTimers();
    const id = stagePdfBase64(encoded(1));

    vi.advanceTimersByTime(59_000);
    expect(takePdfBase64(id as string)).not.toBeNull();
  });

  it('deletes staged bytes after sixty seconds', () => {
    vi.useFakeTimers();
    const id = stagePdfBase64(encoded(1));

    vi.advanceTimersByTime(60_000);
    expect(takePdfBase64(id as string)).toBeNull();
  });

  it('evicts the oldest document to stay inside its budget', async () => {
    // Oldest first: staged bytes are claimed within seconds, so the entry that
    // survives is the one whose viewer never opened — not the click that just
    // happened. Evicting the newest would fail that click instead.
    const { stagePdfBase64: stage, takePdfBase64: take } = await freshStaging();
    const first = stage(encoded(4), 6);
    const second = stage(encoded(4), 6);

    expect(first).not.toBeNull();
    expect(take(first as string)).toBeNull();
    expect(take(second as string)).toBe(encoded(4));
  });

  it('keeps the budget across documents rather than per document', async () => {
    const { stagePdfBase64: stage, takePdfBase64: take } = await freshStaging();
    const first = stage(encoded(6), 10);
    const second = stage(encoded(6), 10);

    // Each fits on its own; together they do not, so the older one goes.
    expect(take(first as string)).toBeNull();
    expect(take(second as string)).not.toBeNull();
  });

  it('refuses a document the whole budget cannot hold', async () => {
    const { stagePdfBase64: stage, takePdfBase64: take } = await freshStaging();
    const small = stage(encoded(4), 8);
    const tooBig = stage(encoded(40), 8);

    expect(tooBig).toBeNull();
    // The document that was already staged is still claimable: a refusal is not
    // a reason to drop somebody else's bytes.
    expect(take(small as string)).not.toBeNull();
  });

  it('holds a few hundred megabytes at most', () => {
    expect(MAX_STAGED_BYTES).toBeGreaterThanOrEqual(100 * 1024 * 1024);
    expect(MAX_STAGED_BYTES).toBeLessThanOrEqual(512 * 1024 * 1024);
  });
});

describe('base64ByteLength', () => {
  it('counts the bytes a group of four characters carries', () => {
    expect(base64ByteLength('')).toBe(0);
    expect(base64ByteLength('AAAA')).toBe(3);
    expect(base64ByteLength('AAAAAAAA')).toBe(6);
  });

  it('leaves out the padding of a final group', () => {
    expect(base64ByteLength('AAA=')).toBe(2);
    expect(base64ByteLength('AA==')).toBe(1);
  });

  it('agrees with the decoder for a document-shaped string', () => {
    const text = btoa('a document, of sorts');
    expect(base64ByteLength(text)).toBe('a document, of sorts'.length);
  });
});
