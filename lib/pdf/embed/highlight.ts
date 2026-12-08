import type { EmbedRect, EmbedRun } from './blocks';

/**
 * Draws sentence and word highlight rectangles over PDFium-rendered pages.
 *
 * PDFium produces an `<img>`, not DOM text, so the rectangles are absolutely
 * positioned divs over the page. The text layer that makes `Block.rangeFor`
 * work is transparent and is *not* what the reader sees as a highlight: the
 * visible paint comes from here, because a run's rectangle is the line box
 * PDFium reported and therefore lines up with the pixels even when the
 * invisible glyphs would wrap differently (and avoids `::highlight()` filling
 * over the transparent text layer with opaque colour).
 *
 * The layer lives inside the page's text layer, which the viewer also rotates
 * for `/Rotate 90|180|270` pages, so the rectangles share the page's own
 * coordinate system and need no extra transform here.
 */
export class EmbedHighlightLayer {
  private readonly rects: HTMLElement[] = [];
  private readonly wordRects: HTMLElement[] = [];

  constructor(readonly container: HTMLElement) {}

  /** Replace every sentence rectangle with `rects`, in page pixels. */
  setRects(rects: readonly EmbedRect[], sentenceIndex?: number): void {
    removeNodes(this.rects);
    this.appendRects(this.rects, rects, 'pdf-highlight-rect', sentenceIndex);
  }

  /** Replace every word rectangle with `rects`, in page pixels. */
  setWordRects(rects: readonly EmbedRect[]): void {
    this.clearWord();
    this.appendRects(this.wordRects, rects, 'pdf-word-highlight-rect');
  }

  /** Remove every word rectangle without touching the sentence layer. */
  clearWord(): void {
    removeNodes(this.wordRects);
  }

  /** Remove every rectangle (both sentence and word). */
  clear(): void {
    removeNodes(this.rects);
    removeNodes(this.wordRects);
  }

  private appendRects(
    target: HTMLElement[],
    rects: readonly EmbedRect[],
    className: string,
    sentenceIndex?: number
  ): void {
    const doc = this.container.ownerDocument;
    for (const rect of rects) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      const node = doc.createElement('div');
      node.className = className;
      if (sentenceIndex !== undefined) node.dataset.sentence = String(sentenceIndex);
      node.style.left = `${rect.x}px`;
      node.style.top = `${rect.y}px`;
      node.style.width = `${rect.width}px`;
      node.style.height = `${rect.height}px`;
      this.container.appendChild(node);
      target.push(node);
    }
  }
}

function removeNodes(nodes: HTMLElement[]): void {
  for (const node of nodes) node.remove();
  nodes.length = 0;
}

/**
 * Compute clipped rectangles for `[start, end)` in block text coordinates.
 *
 * When a sentence or word covers only part of a text run, the rectangle is
 * clipped horizontally by proportional character position within the run.
 */
export function rectsForRange(runs: readonly EmbedRun[], start: number, end: number): EmbedRect[] {
  if (start >= end) return [];
  return runs
    .filter((run) => run.end > start && run.start < end)
    .map((run) => clipRectForRange(run, start, end));
}

function clipRectForRange(run: EmbedRun, start: number, end: number): EmbedRect {
  const runLength = run.end - run.start;
  if (runLength <= 0) return run.rect;

  const spanStart = Math.max(0, start - run.start);
  const spanEnd = Math.min(runLength, end - run.start);
  if (spanStart <= 0 && spanEnd >= runLength) return run.rect;

  const startRatio = spanStart / runLength;
  const endRatio = spanEnd / runLength;
  return {
    x: run.rect.x + run.rect.width * startRatio,
    y: run.rect.y,
    width: run.rect.width * (endRatio - startRatio),
    height: run.rect.height,
  };
}
