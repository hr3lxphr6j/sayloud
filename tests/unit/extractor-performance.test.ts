/**
 * The extractor's cost has to follow the number of elements on the page, not
 * the number of text nodes times the page's depth.
 *
 * `buildBlock()` asks the browser whether an ancestor is visible once per
 * *text node*, and answering that means `getComputedStyle` plus
 * `checkVisibility` — both of which force style work in a real browser. A page
 * with many text nodes under a shared deep ancestor chain therefore paid the
 * same walk over and over. These tests pin the number of style queries to the
 * number of elements rather than to (text nodes × depth).
 *
 * `<blockquote>` is the block element here on purpose: Readability's
 * `isProbablyReaderable` only looks at `p, pre, article`, so its parser stays
 * out of the measurement and what is timed is the extractor's own walk.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractBlocks } from '~/lib/extractor';

/** One block whose text sits under `depth` inline ancestors. */
function block(depth: number, textNodes: number): string {
  const open = '<span>'.repeat(depth);
  const close = '</span>'.repeat(depth);
  const words = Array.from({ length: textNodes }, (_, i) => `<b>Word ${i}. </b>`).join('');
  return `<blockquote>${open}${words}${close}</blockquote>`;
}

/** Replace the page and return the number of `getComputedStyle` calls. */
function styleQueriesFor(html: string): number {
  document.body.innerHTML = html;
  const spy = vi.spyOn(window, 'getComputedStyle');
  try {
    extractBlocks();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

describe('extractor visibility checks', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('queries each element once, however many text nodes share it', () => {
    const shallow = styleQueriesFor(block(2, 40));
    const deep = styleQueriesFor(block(20, 40));

    // Same text nodes, 18 more ancestors: memoized, the extra cost is those 18
    // elements. Without the memo it is 40 text nodes × 18 levels.
    expect(deep).toBeLessThanOrEqual(shallow + 40);
  });

  it('stays within the number of elements on the page', () => {
    document.body.innerHTML = block(10, 40);
    // The paragraph, ten spans and forty <b>s.
    const elements = document.querySelectorAll('*').length;

    const queries = styleQueriesFor(block(10, 40));

    expect(queries).toBeLessThanOrEqual(elements + 2);
  });

  it('extracts a large, deeply nested page', () => {
    document.body.innerHTML = Array.from({ length: 2_000 }, () => block(10, 10)).join('');

    const started = performance.now();
    const blocks = extractBlocks();
    const elapsed = performance.now() - started;

    expect(blocks).toHaveLength(2_000);
    // Measured on this machine (happy-dom): 2.13–2.47 s memoized against
    // 2.49–2.63 s un-memoized, because happy-dom's `cloneNode` dominates and
    // its `getComputedStyle` costs ~10 ns. What the memo removes is 244,000
    // style queries → 42,001; in Chrome each of those can force a style
    // recalculation, so the wall-clock difference is larger there. The bound
    // is a smoke check under parallel test load; the call counts above are the
    // real guard.
    expect(elapsed).toBeLessThan(30_000);
  }, 60_000);
});
