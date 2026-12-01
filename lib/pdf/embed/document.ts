import type { PluginRegistry } from '@embedpdf/core';
import { createPdfiumEngine as createDirectEngine } from '@embedpdf/engines/pdfium-direct-engine';
import { createPdfiumEngine as createWorkerEngine } from '@embedpdf/engines/pdfium-worker-engine';
import {
  type PdfDocumentObject,
  type PdfEngine,
  PdfErrorCode,
  type PdfErrorReason,
  type PdfTextRectObject,
} from '@embedpdf/models';
import pdfiumWasm from '@embedpdf/pdfium/pdfium.wasm?url';
import type { DocumentManagerCapability } from '@embedpdf/plugin-document-manager';

/** The engine the viewer drives; PDFium hands back page rasters as blobs. */
export type EmbedEngine = PdfEngine<Blob>;

/** The plugin id, spelled once so a rename is a compile error everywhere. */
const DOCUMENT_MANAGER = 'document-manager';

/** How many times a password is asked for before the open is called off. */
export const MAX_PASSWORD_ATTEMPTS = 3;

/** What an open document handle carries. */
export interface OpenedDocument {
  documentId: string;
  document: PdfDocumentObject;
}

/**
 * A failed open, with the document id and PDFium's own reason.
 *
 * `DocumentManagerCapability.openDocumentBuffer` resolves with the id *before*
 * the parse finishes, so the rejection alone loses the id that
 * `retryDocument` needs for a password retry. This is what keeps the two
 * together.
 */
export class EmbedOpenError extends Error {
  constructor(
    readonly reason: PdfErrorReason | null,
    readonly documentId: string | null
  ) {
    super(reason?.message ?? 'the pdf could not be opened');
    this.name = 'EmbedOpenError';
  }
}

/** Whether a failed open is PDFium asking for (or rejecting) a password. */
export function isPasswordError(reason: PdfErrorReason | null): boolean {
  return reason?.code === PdfErrorCode.Password;
}

/**
 * Where the PDFium wasm lives inside the extension.
 *
 * Imported as an asset rather than copied into `public/`: Vite emits it once
 * under `assets/`, with a hash, and the worker bundle's own fallback URL points
 * at that same file — copying a second copy was how the POC ended up shipping
 * 4.65 MB twice. The viewer is an extension page, so the URL is same-origin and
 * needs no `web_accessible_resources` entry.
 */
export function pdfiumWasmUrl(): string {
  // `?url` yields a root-relative path. The worker engine runs in a blob
  // worker, where a relative fetch has no useful base URL, so resolve it
  // against the page before handing it over. `location` rather than
  // `runtime.getURL('/')`: under `wxt dev` the page is served by the Vite dev
  // server and the asset is there, not in the extension's own origin.
  return new URL(pdfiumWasm, location.href).toString();
}

/**
 * How long the worker engine gets to answer before it is given up on.
 *
 * The worker loads 4.6 MB of wasm from the extension's own origin on the way
 * up, which is tens of milliseconds warm and a few hundred cold; five seconds
 * is a generous ceiling that still keeps a broken worker from leaving the
 * viewer on "opening" forever.
 */
export const ENGINE_READY_TIMEOUT_MS = 5_000;

/** The two engine constructors `createPdfEngine` picks between. */
export interface PdfEngineFactories {
  /** The engine that keeps PDFium off the page's main thread; synchronous. */
  worker(wasmUrl: string): EmbedEngine;
  /** The engine that parses on the page's own thread; asynchronous. */
  direct(wasmUrl: string): Promise<EmbedEngine>;
}

/** The real constructors, injectable so the fallback is tested without wasm. */
const ENGINE_FACTORIES: PdfEngineFactories = {
  worker: (wasmUrl) => createWorkerEngine(wasmUrl, { fontFallback: null }),
  direct: (wasmUrl) => createDirectEngine(wasmUrl, { fontFallback: null }),
};

/** What the probe opens: one byte no parser can accept as a document. */
const PROBE_ID = 'sayloud-engine-probe';
const PROBE_BYTES = new Uint8Array([0]).buffer;

/**
 * Create the PDF engine.
 *
 * The worker engine keeps PDFium off the page's main thread, which is what
 * keeps a heavy page from stalling the reader's UI. The direct engine is the
 * fallback, at the cost of rendering on the main thread.
 *
 * The fallback cannot be a `try`/`catch` around the constructor. The worker
 * engine is created synchronously and initialises its wasm in the background,
 * and a failed initialisation is not reported at all: the executor waits for a
 * `ready` message that never comes, so every task — including the first
 * `openDocumentBuffer` — stays pending forever. The only way to learn whether
 * the worker works is to ask it something and see whether an answer arrives, so
 * the probe below opens one byte that no parser accepts: an engine that is up
 * says so with a parse error, and one that is not says nothing at all.
 *
 * A worker that fails the probe is terminated, the reason is logged, and the
 * direct engine is used from then on. There is no second attempt at the worker:
 * a wasm that will not load will not load on a retry either, and a retry loop
 * would delay every document by its timeout.
 *
 * `fontFallback: null` keeps PDFium from fetching fonts over the network: an
 * extension page has no business making that request, and pages without
 * embedded fonts render from the system's fonts anyway (tested for CJK).
 */
export async function createPdfEngine(
  wasmUrl = pdfiumWasmUrl(),
  factories: PdfEngineFactories = ENGINE_FACTORIES
): Promise<EmbedEngine> {
  const worker = factories.worker(wasmUrl);
  if (await answersProbe(worker)) return worker;

  console.warn(
    `[SayLoud] the pdf worker did not answer within ${ENGINE_READY_TIMEOUT_MS} ms, or reported that pdfium never started; reading on the main thread instead`
  );
  destroyPdfEngine(worker);
  return factories.direct(wasmUrl);
}

/**
 * Whether the engine answers at all, with a document it cannot possibly open.
 *
 * A rejection is as good an answer as a resolution: PDFium says the byte is not
 * a document, which means the worker is up and talking. A document that does
 * open anyway (a future parser that tolerates anything) is released before the
 * answer, so the probe leaves nothing behind.
 */
async function answersProbe(engine: EmbedEngine): Promise<boolean> {
  const opened = engine
    .openDocumentBuffer({ id: PROBE_ID, content: PROBE_BYTES }, {})
    .toPromise()
    .then(
      (document) => {
        void engine
          .closeDocument(document)
          .toPromise()
          .catch(() => undefined);
        return true;
      },
      (error: unknown) => {
        // A parse failure is PDFium answering; an initialisation failure is the
        // executor saying the wasm never came up, which is the case this whole
        // dance exists for.
        if (errorCodeOf(error) === PdfErrorCode.Initialization) {
          console.warn('[SayLoud] the pdf worker could not initialise pdfium', error);
          return false;
        }
        return true;
      }
    );

  return Promise.race([opened, afterTimeout(ENGINE_READY_TIMEOUT_MS).then(() => false)]);
}

/** A promise that settles once `ms` have passed, and carries no answer. */
function afterTimeout(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Terminate PDFium and release its heap.
 *
 * The engine owns a worker thread and, in the direct engine, a wasm heap of
 * several hundred megabytes. Neither is reclaimed with the page's JavaScript
 * objects: `destroy` is what terminates the thread and frees the module, and a
 * page that goes away without calling it leaves the tab's memory at the size
 * the last document left it. Safe on the null an engine-less page has, and safe
 * to call twice — the second call finds no engine.
 */
export function destroyPdfEngine(engine: EmbedEngine | null): void {
  if (!engine) return;
  try {
    // `destroy` is optional on the engine interface; an engine without one has
    // no thread or heap of its own to release.
    engine.destroy?.().wait(
      () => undefined,
      (error) => console.warn('[SayLoud] the pdf engine did not shut down cleanly', error)
    );
  } catch (error) {
    console.warn('[SayLoud] the pdf engine did not shut down cleanly', error);
  }
}

/** The `PdfErrorCode` a rejected task carries, if it carries one. */
function errorCodeOf(error: unknown): PdfErrorCode | null {
  const reason = reasonOf(error);
  return reason?.code ?? null;
}

/** The document manager's capability, or null before the plugin is ready. */
export function documentManager(registry: PluginRegistry | null): DocumentManagerCapability | null {
  if (!registry) return null;
  const plugin = registry.getPlugin(DOCUMENT_MANAGER);
  const provides = plugin?.provides?.() as DocumentManagerCapability | undefined;
  return provides ?? null;
}

/**
 * Open bytes as a document, reporting failures with their document id.
 *
 * The outer task allocates the id immediately; the inner task is the parse.
 * Both can reject, and only the inner one carries PDFium's reason, so the
 * outer's id is kept even when the inner one fails.
 */
export async function openPdfDocument(
  registry: PluginRegistry | null,
  bytes: ArrayBuffer,
  name: string,
  password?: string
): Promise<OpenedDocument> {
  const capability = documentManager(registry);
  if (!capability) throw new EmbedOpenError(null, null);

  let documentId: string | null = null;
  try {
    const opened = await capability
      .openDocumentBuffer({ buffer: bytes, name, ...(password ? { password } : {}) })
      .toPromise();
    documentId = opened.documentId;
    const document = await opened.task.toPromise();
    return { documentId, document };
  } catch (error) {
    throw new EmbedOpenError(reasonOf(error), documentId);
  }
}

/** Retry a document that failed to open, with another password. */
export async function retryPdfDocument(
  registry: PluginRegistry | null,
  documentId: string,
  password: string
): Promise<OpenedDocument> {
  const capability = documentManager(registry);
  if (!capability) throw new EmbedOpenError(null, documentId);

  try {
    const opened = await capability.retryDocument(documentId, { password }).toPromise();
    const document = await opened.task.toPromise();
    return { documentId, document };
  } catch (error) {
    throw new EmbedOpenError(reasonOf(error), documentId);
  }
}

/**
 * How long the page waits for a document close before it opens the next one.
 *
 * Closing is an engine task like any other, and an engine that stopped
 * answering would otherwise leave the viewer on "opening" forever — the close
 * is awaited precisely so the next open does not race it. Three seconds is far
 * more than freeing a document's memory takes; past it, the close is left to
 * finish in the background and the page gets on with the document the reader
 * just asked for.
 */
export const CLOSE_DOCUMENT_TIMEOUT_MS = 3_000;

/**
 * Close one document, by the id the page held on to.
 *
 * Deliberately narrower than "close everything open": the caller is the page,
 * and a page that closes by id can only ever close a document it opened. A
 * close-all helper reads as safer and is the opposite — every in-flight open
 * from an older run is in that list, and closing one of those leaves the plugin
 * with a document nobody will ever render.
 */
export async function closePdfDocument(
  registry: PluginRegistry | null,
  documentId: string | null
): Promise<void> {
  if (!documentId) return;
  const capability = documentManager(registry);
  if (!capability) return;
  try {
    const closing = capability.closeDocument(documentId).toPromise();
    const timedOut = await Promise.race([
      closing.then(() => false),
      afterTimeout(CLOSE_DOCUMENT_TIMEOUT_MS).then(() => true),
    ]);
    if (timedOut) {
      console.warn(
        `[SayLoud] the previous pdf did not close within ${CLOSE_DOCUMENT_TIMEOUT_MS} ms; carrying on`
      );
    }
  } catch (error) {
    console.warn('[SayLoud] could not close a previous pdf', error);
  }
}

/**
 * One page's text rectangles, cached per document.
 *
 * The viewer rebuilds its spans on every zoom, and a rebuild must not re-run
 * PDFium's text extraction: the text does not change, only the scale. The
 * cache is dropped with the document, so a second file never reads the first
 * one's geometry.
 */
const rectCache = new WeakMap<PdfDocumentObject, Map<number, PdfTextRectObject[]>>();

/** Text rectangles of a page, in PDF points, in PDFium's text order. */
export async function pageTextRects(
  engine: EmbedEngine,
  doc: PdfDocumentObject,
  pageIndex: number
): Promise<PdfTextRectObject[]> {
  let pages = rectCache.get(doc);
  if (!pages) {
    pages = new Map();
    rectCache.set(doc, pages);
  }
  const cached = pages.get(pageIndex);
  if (cached) return cached;

  const page = doc.pages[pageIndex];
  if (!page) return [];
  const rects = await engine.getPageTextRects(doc, page).toPromise();
  pages.set(pageIndex, rects);
  return rects;
}

/** PDFium hands its reason through a `TaskError`; unwrap it for callers. */
function reasonOf(error: unknown): PdfErrorReason | null {
  if (error && typeof error === 'object') {
    const candidate = error as { reason?: unknown; code?: unknown; message?: unknown };
    if (candidate.reason && typeof candidate.reason === 'object') {
      return candidate.reason as PdfErrorReason;
    }
    if (typeof candidate.code === 'number') {
      return candidate as PdfErrorReason;
    }
  }
  return null;
}
