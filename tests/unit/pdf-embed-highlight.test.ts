/**
 * The highlight rectangles.
 *
 * PDFium renders each page as an image, so a sentence cannot be painted with
 * `::highlight()` over glyphs that do not exist; the viewer lays rectangles
 * over the rectangles PDFium reported instead. These tests pin the geometry
 * and the lifecycle (replace, not accumulate).
 */
import type { PdfTextRectObject } from '@embedpdf/models';
import { describe, expect, it } from 'vitest';
import { buildEmbedBlocks, type EmbedBlock, type EmbedRect } from '~/lib/pdf/embed/blocks';
import { EmbedHighlightLayer, rectsForRange } from '~/lib/pdf/embed/highlight';

function textRect(content: string, x: number, y: number, height = 12): PdfTextRectObject {
  return {
    content,
    font: { family: 'Helvetica', size: height },
    rect: { origin: { x, y }, size: { width: content.length * 6, height } },
  };
}

function setup(rects: PdfTextRectObject[]): {
  layer: EmbedHighlightLayer;
  container: HTMLElement;
  blocks: EmbedBlock[];
} {
  document.body.innerHTML = '';
  const container = document.createElement('div');
  document.body.append(container);
  const blocks = buildEmbedBlocks(rects, { textLayer: container, pageEl: container }, 1, 612);
  return { layer: new EmbedHighlightLayer(container), container, blocks };
}

function rectsIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.pdf-highlight-rect'));
}

function wordRectsIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.pdf-word-highlight-rect'));
}

/** The rects of every run in `blocks`, which is what a sentence covers. */
function runRects(blocks: readonly EmbedBlock[]): EmbedRect[] {
  return blocks.flatMap((block) => block.run.map((run) => run.rect));
}

describe('EmbedHighlightLayer', () => {
  it('draws a rectangle at the run position and size', () => {
    const { layer, container, blocks } = setup([textRect('Hello', 10, 20)]);

    layer.setRects(runRects(blocks), 0);

    const [rect] = rectsIn(container);
    expect(rect).toBeDefined();
    expect(rect?.style.left).toBe('10px');
    expect(rect?.style.top).toBe('20px');
    expect(rect?.style.width).toBe('30px');
    expect(rect?.style.height).toBe('12px');
    expect(rect?.dataset.sentence).toBe('0');
  });

  it('replaces the previous sentence instead of accumulating', () => {
    const { layer, container, blocks } = setup([textRect('Hello', 0, 0), textRect('World', 0, 40)]);

    layer.setRects(runRects([blocks[0] as EmbedBlock]), 0);
    layer.setRects(runRects([blocks[1] as EmbedBlock]), 1);

    const drawn = rectsIn(container);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]?.dataset.sentence).toBe('1');
    expect(drawn[0]?.style.top).toBe('40px');
  });

  it('clears everything', () => {
    const { layer, container, blocks } = setup([textRect('Hello', 0, 0)]);

    layer.setRects(runRects(blocks), 0);
    layer.clear();

    expect(rectsIn(container)).toHaveLength(0);
  });

  it('draws only the rectangles it is given', () => {
    const { layer, container, blocks } = setup([
      textRect('first line', 0, 0),
      textRect('second line', 0, 16),
    ]);
    const block = blocks[0] as EmbedBlock;

    layer.setRects([block.run[1]?.rect ?? { x: 0, y: 0, width: 0, height: 0 }], 3);

    const drawn = rectsIn(container);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]?.style.top).toBe('16px');
    expect(drawn[0]?.dataset.sentence).toBe('3');
  });

  it('skips degenerate rectangles', () => {
    const { layer, container } = setup([]);

    layer.setRects([
      { x: 0, y: 0, width: 0, height: 10 },
      { x: 0, y: 0, width: 10, height: 0 },
      { x: 5, y: 5, width: 2, height: 2 },
    ]);

    expect(rectsIn(container)).toHaveLength(1);
  });

  it('keeps the rectangles inside the page container, not the document', () => {
    const { layer, container, blocks } = setup([textRect('Hello', 1, 2)]);

    layer.setRects(runRects(blocks), 0);

    expect(container.lastElementChild?.className).toBe('pdf-highlight-rect');
  });

  it('draws and replaces word rectangles independently of sentence rectangles', () => {
    const { layer, container, blocks } = setup([textRect('Hello world', 10, 20)]);
    const block = blocks[0] as EmbedBlock;

    layer.setRects(rectsForRange(block.run, 0, 11), 0);
    layer.setWordRects(rectsForRange(block.run, 0, 5));

    expect(rectsIn(container)).toHaveLength(1);
    const firstWord = wordRectsIn(container);
    expect(firstWord).toHaveLength(1);
    expect(firstWord[0]?.style.left).toBe('10px');
    expect(firstWord[0]?.style.width).toBe(`${(11 * 6 * 5) / 11}px`);

    layer.setWordRects(rectsForRange(block.run, 6, 11));
    const secondWord = wordRectsIn(container);
    expect(secondWord).toHaveLength(1);
    expect(secondWord[0]?.style.left).toBe(`${10 + (11 * 6 * 6) / 11}px`);
    expect(rectsIn(container)).toHaveLength(1);

    layer.clearWord();
    expect(wordRectsIn(container)).toHaveLength(0);
    expect(rectsIn(container)).toHaveLength(1);
  });

  it('clears both sentence and word rectangles on clear()', () => {
    const { layer, container, blocks } = setup([textRect('Hello world', 0, 0)]);
    const block = blocks[0] as EmbedBlock;

    layer.setRects(rectsForRange(block.run, 0, 11), 0);
    layer.setWordRects(rectsForRange(block.run, 0, 5));
    layer.clear();

    expect(rectsIn(container)).toHaveLength(0);
    expect(wordRectsIn(container)).toHaveLength(0);
  });

  it('clips multi-run ranges accurately in rectsForRange', () => {
    const { blocks } = setup([textRect('first line', 0, 0), textRect('second line', 0, 16)]);
    const block = blocks[0] as EmbedBlock;
    // block.text = "first line\nsecond line" (indices 0..10, separator 10, 11..22)
    const clipped = rectsForRange(block.run, 6, 17);
    expect(clipped).toEqual([
      { x: 36, y: 0, width: 24, height: 12 },
      { x: 0, y: 16, width: 36, height: 12 },
    ]);
    expect(rectsForRange(block.run, 5, 5)).toEqual([]);
  });
});
