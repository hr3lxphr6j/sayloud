/**
 * The PDF engine's fallback, and the two pieces of engine paperwork the page
 * does on its own: closing the document it replaced, and releasing PDFium when
 * the page goes away.
 *
 * The engines here are fakes with only the methods the module touches. The
 * tasks they hand back are the real ones (`PdfTaskHelper`), so a rejected open
 * arrives at the module with the same `TaskRejectedError` shape PDFium's own
 * tasks have.
 */

import type { PluginRegistry } from '@embedpdf/core';
import { PdfErrorCode, PdfTaskHelper } from '@embedpdf/models';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOSE_DOCUMENT_TIMEOUT_MS,
  closePdfDocument,
  createPdfEngine,
  destroyPdfEngine,
  type EmbedEngine,
  ENGINE_READY_TIMEOUT_MS,
  type PdfEngineFactories,
} from '~/lib/pdf/embed/document';

const WASM = 'chrome-extension://abc/assets/pdfium.wasm';

type FakeEngine = EmbedEngine & {
  openDocumentBuffer: ReturnType<typeof vi.fn>;
  closeDocument: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

/**
 * An engine whose probe open behaves as `probe` says.
 *
 * `silent` is the real failure of the worker engine: nothing rejects, because
 * the worker never reports its wasm failure at all.
 */
function fakeEngine(probe: 'answers' | 'silent' | 'uninitialised' | 'opens'): FakeEngine {
  const openDocumentBuffer = vi.fn(() => {
    switch (probe) {
      case 'answers':
        return PdfTaskHelper.reject({ code: PdfErrorCode.WrongFormat, message: 'not a pdf' });
      case 'uninitialised':
        return PdfTaskHelper.reject({
          code: PdfErrorCode.Initialization,
          message: 'Worker initialization failed',
        });
      case 'opens':
        return PdfTaskHelper.resolve({ id: 'sayloud-engine-probe', pages: [] });
      case 'silent':
        // A task nobody will ever settle, which is what the real worker hands
        // back when its wasm never loads.
        return PdfTaskHelper.create();
    }
  });
  const destroy = vi.fn(() => PdfTaskHelper.resolve(true));
  return {
    openDocumentBuffer,
    closeDocument: vi.fn(() => PdfTaskHelper.resolve(true)),
    destroy,
  } as unknown as FakeEngine;
}

/** The factories `createPdfEngine` picks between, with the fakes above. */
function factoriesFor(worker: FakeEngine, direct: FakeEngine) {
  const workerFactory = vi.fn(() => worker);
  const directFactory = vi.fn(() => Promise.resolve(direct));
  const factories: PdfEngineFactories = { worker: workerFactory, direct: directFactory };
  return { factories, workerFactory, directFactory };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createPdfEngine', () => {
  it('keeps the worker engine when it answers the probe', async () => {
    const worker = fakeEngine('answers');
    const direct = fakeEngine('answers');
    const { factories, directFactory } = factoriesFor(worker, direct);

    expect(await createPdfEngine(WASM, factories)).toBe(worker);
    expect(directFactory).not.toHaveBeenCalled();
    expect(worker.destroy).not.toHaveBeenCalled();
    // A document that never opened has nothing to release.
    expect(worker.closeDocument).not.toHaveBeenCalled();
  });

  it('asks the worker to open a document no parser can accept', async () => {
    const worker = fakeEngine('answers');
    const { factories } = factoriesFor(worker, fakeEngine('answers'));

    await createPdfEngine(WASM, factories);

    const [file] = worker.openDocumentBuffer.mock.calls[0] as [{ content: ArrayBuffer }, unknown];
    expect(new Uint8Array(file.content).byteLength).toBeGreaterThan(0);
  });

  it('releases a probe document that somehow opened', async () => {
    const worker = fakeEngine('opens');
    const { factories } = factoriesFor(worker, fakeEngine('answers'));

    expect(await createPdfEngine(WASM, factories)).toBe(worker);
    expect(worker.closeDocument).toHaveBeenCalledTimes(1);
  });

  it('falls back to the main thread when the worker never answers', async () => {
    // The worker engine reports an initialisation failure by saying nothing:
    // the executor waits for a `ready` that never comes, so every task hangs.
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const worker = fakeEngine('silent');
    const direct = fakeEngine('answers');
    const { factories } = factoriesFor(worker, direct);

    const created = createPdfEngine(WASM, factories);
    await vi.advanceTimersByTimeAsync(ENGINE_READY_TIMEOUT_MS);

    expect(await created).toBe(direct);
    expect(worker.destroy).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
  });

  it('falls back when the worker rejects the probe as uninitialised', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const worker = fakeEngine('uninitialised');
    const direct = fakeEngine('answers');
    const { factories } = factoriesFor(worker, direct);

    expect(await createPdfEngine(WASM, factories)).toBe(direct);
    expect(worker.destroy).toHaveBeenCalledTimes(1);
    // The reason is kept, not swallowed: it is the only clue a support report
    // has about which of the two engines the page ended up on.
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not initialise'),
      expect.anything()
    );
  });

  it('tries the worker once, then the main thread once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const worker = fakeEngine('uninitialised');
    const { factories, workerFactory, directFactory } = factoriesFor(worker, fakeEngine('answers'));

    await createPdfEngine(WASM, factories);

    // One look at the worker per engine: a wasm that will not load will not
    // load on a retry, and a retry loop would delay the document by its
    // timeout every time.
    expect(workerFactory).toHaveBeenCalledTimes(1);
    expect(directFactory).toHaveBeenCalledTimes(1);
  });
});

describe('destroyPdfEngine', () => {
  it('does nothing without an engine', () => {
    expect(() => destroyPdfEngine(null)).not.toThrow();
  });

  it('destroys the engine', () => {
    const engine = fakeEngine('answers');
    destroyPdfEngine(engine);
    expect(engine.destroy).toHaveBeenCalledTimes(1);
  });

  it('reports a shutdown that fails instead of throwing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = fakeEngine('answers');
    engine.destroy.mockReturnValueOnce(
      PdfTaskHelper.reject({ code: PdfErrorCode.Unknown, message: 'boom' })
    );

    expect(() => destroyPdfEngine(engine)).not.toThrow();
    expect(console.warn).toHaveBeenCalled();
  });

  it('reports a shutdown that throws synchronously instead of throwing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = fakeEngine('answers');
    engine.destroy.mockImplementationOnce(() => {
      throw new Error('the thread is already gone');
    });

    expect(() => destroyPdfEngine(engine)).not.toThrow();
    expect(console.warn).toHaveBeenCalled();
  });
});

describe('closePdfDocument', () => {
  /** A registry whose one plugin provides the document manager capability. */
  function registryWith(closeDocument: (id: string) => unknown) {
    const capability = { closeDocument };
    const registry = {
      getPlugin: () => ({ provides: () => capability }),
    };
    return registry as unknown as PluginRegistry;
  }

  it('closes the document it was given, and only that one', async () => {
    const closeDocument = vi.fn(() => PdfTaskHelper.resolve(true));

    await closePdfDocument(registryWith(closeDocument), 'doc-1');

    expect(closeDocument).toHaveBeenCalledWith('doc-1');
    expect(closeDocument).toHaveBeenCalledTimes(1);
  });

  it('does nothing without an id', async () => {
    const closeDocument = vi.fn();
    await closePdfDocument(registryWith(closeDocument), null);
    expect(closeDocument).not.toHaveBeenCalled();
  });

  it('does nothing before the embedding tree has a registry', async () => {
    await expect(closePdfDocument(null, 'doc-1')).resolves.toBeUndefined();
  });

  it('reports a close that fails without rejecting', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const closeDocument = vi.fn(() =>
      PdfTaskHelper.reject({ code: PdfErrorCode.DocNotOpen, message: 'already closed' })
    );

    await expect(closePdfDocument(registryWith(closeDocument), 'doc-1')).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });

  it('stops waiting for a close the engine never answers', async () => {
    // The next open waits for this close, so a close that hangs must not be
    // able to keep the viewer on "opening" for good.
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const closeDocument = vi.fn(() => PdfTaskHelper.create());

    const closed = closePdfDocument(registryWith(closeDocument), 'doc-1');
    await vi.advanceTimersByTimeAsync(CLOSE_DOCUMENT_TIMEOUT_MS);

    await expect(closed).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });
});
