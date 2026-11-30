/**
 * Getting a document's bytes into the viewer page.
 *
 * The bytes come from two places — the worker, which holds the ones the icon
 * click staged, and the page's own `fetch`, for a redirect the page followed
 * itself — and both hand back something that has to be turned into an
 * `ArrayBuffer`. None of it touches the viewer's state, so it lives apart from
 * the page and is tested on its own.
 */

import { browser } from 'wxt/browser';
import { isPdfBytesResponse, PDF_BYTES } from '~/lib/pdf/protocol';

/** How long a hash id gets to be answered before it is called missing. */
const MISSING_TIMEOUT_MS = 2_000;

/** The name a download falls back to when the document arrived without one. */
export const DEFAULT_DOCUMENT_NAME = 'document.pdf';

/**
 * The largest document a redirect may hand the viewer, in bytes.
 *
 * A PDF is read into one `ArrayBuffer` and then into PDFium's wasm heap, so the
 * ceiling is about memory rather than patience. 100 MB is several times a large
 * paper and well below what a tab can hold next to the engine.
 */
export const MAX_PDF_SIZE_BYTES = 100 * 1024 * 1024;

/**
 * The five bytes every PDF starts with (`%PDF-`).
 *
 * The declared Content-Type is the server's claim; these bytes are the document
 * proving it. A redirect that lands on an HTML login page, a JSON error or a
 * ZIP dressed as a paper is refused before PDFium is given anything.
 */
export const PDF_MAGIC_BYTES: readonly number[] = [0x25, 0x50, 0x44, 0x46, 0x2d];

/**
 * Ask the service worker for the staged bytes.
 *
 * The handler belongs to a later task; until it exists a missing answer is the
 * expected one, so a rejection and a timeout are treated the same. The timeout
 * is for a worker that accepted the message and never answered.
 */
export function requestBytes(id: string): Promise<ArrayBuffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (bytes: ArrayBuffer | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(bytes);
    };
    const timer = window.setTimeout(() => finish(null), MISSING_TIMEOUT_MS);

    try {
      void browser.runtime
        .sendMessage({ type: PDF_BYTES, id })
        .then((reply: unknown) => {
          finish(
            isPdfBytesResponse(reply) && reply.type === PDF_BYTES
              ? toArrayBuffer(reply.bytes)
              : null
          );
        })
        .catch(() => finish(null));
    } catch {
      finish(null);
    }
  });
}

/**
 * Whether a response's declared type names a document the viewer can show.
 *
 * Only the two types a PDF download is actually served with are accepted. A
 * missing (or empty) header is not a rejection: the bytes are what the viewer
 * trusts — `hasPdfMagic` is the real gate — and plenty of servers send a PDF
 * without saying so. What the header *does* buy is the cheap refusal of an
 * obvious non-document before any body is read.
 */
export function isPdfContentType(value: string | null): boolean {
  if (value === null) return true;
  // `application/pdf; charset=binary` is the same type with a parameter.
  const type = (value.split(';', 1)[0] ?? '').trim().toLowerCase();
  if (type.length === 0) return true;
  return type === 'application/pdf' || type === 'application/octet-stream';
}

/** Whether `bytes` begin with the PDF header rather than merely claiming to. */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC_BYTES.length) return false;
  return PDF_MAGIC_BYTES.every((byte, index) => bytes[index] === byte);
}

/**
 * The bytes of a fetched PDF, or null when the response is not one.
 *
 * The caller has checked `response.ok`; this adds the checks a 200 alone does
 * not make. They run cheapest first: the declared type, the declared length,
 * then the body, which is read through a running counter rather than
 * `arrayBuffer()` so a missing — or lying — `Content-Length` cannot make the
 * page hold a response of unbounded size. The magic bytes are checked on what
 * was actually read, so a `Content-Length` that understates the body still
 * cannot smuggle a non-PDF past the last gate.
 */
export async function pdfBytesFromResponse(
  response: Response,
  maxBytes: number = MAX_PDF_SIZE_BYTES
): Promise<ArrayBuffer | null> {
  if (!isPdfContentType(response.headers.get('content-type'))) return null;

  const declaredHeader = response.headers.get('content-length');
  const declared = declaredHeader === null ? Number.NaN : Number.parseInt(declaredHeader, 10);
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  const buffer = await readAtMost(response, maxBytes);
  if (buffer === null || !hasPdfMagic(new Uint8Array(buffer))) return null;
  return buffer;
}

/**
 * Read the response body up to `maxBytes`, or null when it is empty or larger.
 *
 * The chunks are copied into one exactly-sized buffer: `read()` hands back
 * views that a stream may reuse, so keeping them would not be safe.
 */
async function readAtMost(response: Response, maxBytes: number): Promise<ArrayBuffer | null> {
  const body = response.body;
  if (body === null) return null;

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return null;
  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

/** A readable name from the URL's last path segment. */
export function documentNameFromUrl(url: string): string {
  try {
    const name = new URL(url).pathname.split('/').pop();
    if (name) return decodeURIComponent(name);
  } catch {
    // The fetch already succeeded, so this is only a label; fall through.
  }
  return DEFAULT_DOCUMENT_NAME;
}

export function toArrayBuffer(value: unknown): ArrayBuffer | null {
  if (value instanceof ArrayBuffer) return value;
  // The worker cannot send an `ArrayBuffer`: `runtime.sendMessage` is JSON-only,
  // so the bytes arrive as base64 and are rebuilt here.
  if (typeof value === 'string') return fromBase64(value);
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  return null;
}

export function fromBase64(encoded: string): ArrayBuffer | null {
  try {
    const binary = atob(encoded);
    const octets = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      octets[index] = binary.charCodeAt(index);
    }
    return octets.buffer;
  } catch {
    return null;
  }
}
