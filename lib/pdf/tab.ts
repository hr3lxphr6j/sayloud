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
 * What is staged is the base64 text the tab sent, not the decoded document.
 * `runtime.sendMessage` is JSON-only, so base64 is the form the bytes cross
 * every boundary in; decoding them here only to re-encode the same bytes for
 * the viewer would pay for two copies of a 100 MB document in the worker. The
 * viewer decodes the text it receives, once, exactly as it did before.
 *
 * The path comes from `dnr.ts`: the rule's redirect target and this check have
 * to agree, and a viewer renamed in one place but not the other would make the
 * extension treat its own page as a readable document.
 */

import { browser } from 'wxt/browser';
import { PDF_VIEWER_PATH } from './dnr';

/** How long staged bytes wait for the viewer before they are dropped. */
export const PDF_BYTES_TTL_MS = 60_000;

/**
 * The most document the worker holds staged at once, in bytes.
 *
 * Nothing else bounds these bytes: the toolbar click reads whatever the tab
 * serves, and the viewer's own 100 MB gate applies to the redirect path, which
 * never comes through here. What bounds a *single* document is the transport —
 * `runtime.sendMessage` refuses a message over 64 MiB and base64 is a third
 * larger than the document — so this budget is about the sum: a handful of
 * paid-for documents staged by repeated clicks, sitting in an MV3 worker's
 * heap until their viewers claim them or the minute-long TTL runs out.
 *
 * 128 MB is two documents at the largest size the message ceiling lets
 * through, and a hard bound on however many smaller ones a run of clicks
 * leaves behind. Counted in the document's own bytes, which is what the base64
 * text decodes to; the text itself is about a third larger than the number
 * here.
 */
export const MAX_STAGED_BYTES = 128 * 1024 * 1024;

/** Chrome's PDF viewer, which reports itself instead of the document it shows. */
const BUILT_IN_VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';

interface Staged {
  /** The document as base64, exactly the text the tab handed over. */
  encoded: string;
  /** What that text decodes to, for the budget below. */
  bytes: number;
  expires: ReturnType<typeof setTimeout>;
}

/** Insertion order is the eviction order, which is why this is a `Map`. */
const staged = new Map<string, Staged>();
/** The sum of `staged`'s entries' `bytes`, kept in step with the map. */
let stagedBytes = 0;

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

/**
 * Stage the base64 text of a document and return the id that claims it.
 *
 * Refusing (null) is reserved for the one document the budget cannot hold at
 * all; anything else makes room by evicting the oldest entry. Oldest-first is
 * the right order here because the entries are one-shot: the viewer claims its
 * bytes within the two seconds its request waits, so an entry that is still
 * staged is almost certainly one whose viewer never opened. Evicting the
 * newest instead would fail the click that just happened in order to keep a
 * document nobody is going to read.
 */
export function stagePdfBase64(
  encoded: string,
  maxBytes: number = MAX_STAGED_BYTES
): string | null {
  const bytes = base64ByteLength(encoded);
  if (bytes > maxBytes) {
    console.warn(`[SayLoud] not staging a ${bytes}-byte pdf; the worker may hold ${maxBytes}`);
    return null;
  }

  for (const [oldestId, oldest] of staged) {
    if (stagedBytes + bytes <= maxBytes) break;
    drop(oldestId, oldest);
  }

  const id = crypto.randomUUID();
  const expires = setTimeout(() => {
    const entry = staged.get(id);
    if (entry) drop(id, entry);
  }, PDF_BYTES_TTL_MS);
  // Node (and therefore the unit tests) would otherwise keep the process alive
  // for the whole minute; a browser timer has no such handle.
  unref(expires);
  staged.set(id, { encoded, bytes, expires });
  stagedBytes += bytes;
  return id;
}

/** Take the base64 text staged under `id`, which can only be done once. */
export function takePdfBase64(id: string): string | null {
  const entry = staged.get(id);
  if (!entry) return null;
  drop(id, entry);
  return entry.encoded;
}

/**
 * The number of bytes a base64 string encodes, without decoding it.
 *
 * The four characters of a base64 group carry three bytes, and a trailing `=`
 * (or `==`) pads a group that is missing one or two of them. A string that is
 * not base64 at all still gets an answer: this only sizes a budget, and the
 * viewer's `atob` is what decides whether the text was ever a document.
 */
export function base64ByteLength(encoded: string): number {
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
}

/** Remove one entry and keep the running total in step. */
function drop(id: string, entry: Staged): void {
  staged.delete(id);
  stagedBytes -= entry.bytes;
  clearTimeout(entry.expires);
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
