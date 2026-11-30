/**
 * Which tabs hold a PDF, and the one-shot handoff of its bytes to the viewer.
 *
 * A PDF tab has no prose for the reader's extractor, and the extension cannot
 * read Chrome's built-in viewer from the inside, so the toolbar click fetches
 * the document in the tab and passes it to `pdf-viewer.html` through the
 * service worker. That handoff is a module-level map rather than storage: the
 * bytes are worth nothing after the viewer has them, and `storage` would keep a
 * copy of every PDF on disk.
 *
 * The path comes from `dnr.ts`: the rule's redirect target and this check have
 * to agree, and a viewer renamed in one place but not the other would make the
 * extension treat its own page as a readable document.
 */

import { browser } from 'wxt/browser';
import { PDF_VIEWER_PATH } from './dnr';

/** How long staged bytes wait for the viewer before they are dropped. */
export const PDF_BYTES_TTL_MS = 60_000;

/** Chrome's PDF viewer, which reports itself instead of the document it shows. */
const BUILT_IN_VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';

interface Staged {
  bytes: ArrayBuffer;
  expires: ReturnType<typeof setTimeout>;
}

const staged = new Map<string, Staged>();

/**
 * Whether the tab's URL says it is a PDF.
 *
 * `tab.url` is the document, not Chrome's viewer: under the built-in viewer it
 * is still the PDF's own URL, which is why the trailing `.pdf` check covers
 * local and online files alike. The viewer forms below are kept because older
 * Chrome builds did report the viewer page, with the document in its query.
 *
 * This is only the cheap half of the answer. Plenty of papers are served from
 * extension-less URLs (`arxiv.org/pdf/2301.12345`), and the URL cannot say what
 * the response is; the worker asks the page for `document.contentType` for
 * those (see `contentTypeOf` in `entrypoints/background.ts`).
 */
export function isPdfTab(tab: { url?: string; title?: string }): boolean {
  const url = tab.url;
  if (!url) return false;
  if (isOwnViewerUrl(url)) return false;
  return isPdfUrl(isBuiltInViewer(url) ? documentInViewer(url) : url);
}

/**
 * Whether the tab is already SayLoud's own PDF viewer.
 *
 * The comparison is against this extension's own page, not against the file
 * name: `chrome-extension://<another-id>/pdf-viewer.html` is a different
 * extension's viewer, and treating it as ours would skip the PDF it is showing
 * as if the reader were already mounted. `runtime.getURL` is the only place the
 * extension's own id exists, so the page is named that way; `viewerUrl` is a
 * parameter so a test can name it without a browser.
 *
 * Only the two suffixes a page of ours can legitimately carry are allowed: the
 * staged bytes' id in the fragment, and a query. That keeps a longer path
 * (`/pdf-viewer.html.bak`) from passing for the page itself.
 */
export function isOwnViewerUrl(
  url: string,
  viewerUrl: string = browser.runtime.getURL(PDF_VIEWER_PATH)
): boolean {
  if (!url.startsWith(viewerUrl)) return false;
  const suffix = url.slice(viewerUrl.length);
  return suffix === '' || suffix.startsWith('#') || suffix.startsWith('?');
}

/** Stage bytes for the viewer and return the id that claims them. */
export function stagePdfBytes(bytes: ArrayBuffer): string {
  const id = crypto.randomUUID();
  const expires = setTimeout(() => {
    staged.delete(id);
  }, PDF_BYTES_TTL_MS);
  // Node (and therefore the unit tests) would otherwise keep the process alive
  // for the whole minute; a browser timer has no such handle.
  unref(expires);
  staged.set(id, { bytes, expires });
  return id;
}

/** Take the bytes staged under `id`, which can only be done once. */
export function takePdfBytes(id: string): ArrayBuffer | null {
  const entry = staged.get(id);
  if (!entry) return null;
  staged.delete(id);
  clearTimeout(entry.expires);
  return entry.bytes;
}

function isBuiltInViewer(url: string): boolean {
  return url.startsWith(BUILT_IN_VIEWER) || url.includes('/pdf_viewer.html');
}

/** The document URL a built-in viewer page was opened on, or an empty string. */
function documentInViewer(url: string): string {
  const query = url.split('#')[0]?.split('?').slice(1).join('?') ?? '';
  for (const entry of query.split('&')) {
    const separator = entry.indexOf('=');
    const raw = separator === -1 ? entry : entry.slice(separator + 1);
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      continue;
    }
    if (/^(https?|file):/i.test(value)) return value;
  }
  return '';
}

/** The path of `url`, without its query or hash, ending in `.pdf`. */
function isPdfUrl(url: string): boolean {
  const path = url.split(/[?#]/)[0] ?? '';
  return path.toLowerCase().endsWith('.pdf');
}

/** `setTimeout` returns a number in a browser and a handle with `unref` in Node. */
function unref(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
}
