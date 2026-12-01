import { beforeEach, describe, expect, it } from 'vitest';
import { extractBlocks, linkNodes } from '~/lib/extractor';

/** Enough prose for `isProbablyReaderable` to accept the document. */
function longArticle(): string {
  const paragraph = 'This is a reasonably long paragraph of prose. '.repeat(6);
  return Array.from({ length: 8 }, (_, i) => `<p>${paragraph}${i}</p>`).join('');
}

describe('extractor', () => {
  describe('deep documents', () => {
    it('pairs a 20,000-level tree without recursing', () => {
      // The clone walk used to recurse once per level. A browser builds a deep
      // tree natively, so the JS stack is the only limit here and a generated
      // page can exceed it; the walk has to be iterative.
      interface FakeNode {
        childNodes: FakeNode[];
      }
      let original: FakeNode = { childNodes: [] };
      let clone: FakeNode = { childNodes: [] };
      const leafOriginal = original;
      const leafClone = clone;
      for (let i = 0; i < 20_000; i++) {
        original = { childNodes: [original] };
        clone = { childNodes: [clone] };
      }

      const map = new WeakMap<Node, Node>();
      expect(() =>
        linkNodes(original as unknown as Node, clone as unknown as Node, map)
      ).not.toThrow();
      expect(map.get(clone as unknown as Node)).toBe(original as unknown as Node);
      expect(map.get(leafClone as unknown as Node)).toBe(leafOriginal as unknown as Node);
    });
  });

  describe('Readability path', () => {
    beforeEach(() => {
      document.body.innerHTML = `<article>${longArticle()}</article>`;
    });

    it('extracts blocks for a long article', () => {
      const blocks = extractBlocks();
      expect(blocks).toHaveLength(8);
      expect(blocks[0]?.text).toContain('This is a reasonably long paragraph of prose.');
    });

    it('drops boilerplate that only Readability removes', () => {
      // The fallback scanner would also pick up the aside, so seeing it gone
      // proves the Readability path ran rather than the body scan.
      document.body.insertAdjacentHTML('beforeend', '<aside><p>Aside junk here.</p></aside>');

      const blocks = extractBlocks();
      expect(blocks.some((b) => b.text.includes('Aside junk'))).toBe(false);
      expect(blocks).toHaveLength(8);
    });
  });

  describe('fallback path', () => {
    beforeEach(() => {
      document.body.innerHTML = `
        <article>
          <p>Hello world.</p>
          <p>Goodbye <b>brave</b> new world.</p>
        </article>
      `;
    });

    it('extracts blocks with text and ranges', () => {
      const blocks = extractBlocks();
      expect(blocks).toHaveLength(2);
      expect(blocks[0]?.text).toBe('Hello world.');
      expect(blocks[1]?.text).toBe('Goodbye brave new world.');
    });

    it('builds a range spanning inline elements', () => {
      const blocks = extractBlocks();
      expect(blocks[0]?.rangeFor(0, 5)?.toString()).toBe('Hello');
      expect(blocks[1]?.rangeFor(8, 13)?.toString()).toBe('brave');
    });

    it('returns null for out-of-range or empty offsets', () => {
      const blocks = extractBlocks();
      expect(blocks[0]?.rangeFor(0, 99)).toBeNull();
      expect(blocks[0]?.rangeFor(-1, 3)).toBeNull();
      expect(blocks[0]?.rangeFor(3, 3)).toBeNull();
      expect(blocks[0]?.rangeFor(5, 2)).toBeNull();
    });

    it('returns null once the page has changed the text node under the range', () => {
      // An SPA can rewrite a text node between extraction and highlighting; the
      // offsets kept in the block are then past the new data length, and
      // `Range.setStart` would throw `IndexSizeError` straight into the reader.
      document.body.innerHTML = '<p>Hello world.</p>';
      const blocks = extractBlocks();
      const node = document.querySelector('p')?.firstChild as Text;
      node.data = 'Hi';

      expect(() => blocks[0]?.rangeFor(0, 5)).not.toThrow();
      expect(blocks[0]?.rangeFor(0, 5)).toBeNull();
    });

    it('returns null once the node is no longer in the document', () => {
      document.body.innerHTML = '<p>Hello world.</p>';
      const blocks = extractBlocks();
      document.querySelector('p')?.remove();

      expect(() => blocks[0]?.rangeFor(0, 5)).not.toThrow();
      expect(blocks[0]?.rangeFor(0, 5)).toBeNull();
    });
  });

  describe('block selection', () => {
    it('returns an empty array for an unreadable page', () => {
      document.body.innerHTML = '<div></div>';
      expect(extractBlocks()).toEqual([]);
    });

    it('returns an empty array when there is no body content', () => {
      document.body.innerHTML = '';
      expect(extractBlocks()).toEqual([]);
    });

    it('keeps only the nearest block ancestor of nested blocks', () => {
      document.body.innerHTML =
        '<blockquote><p>Quoted text here.</p></blockquote><ul><li>One</li><li>Two</li></ul>';

      expect(extractBlocks().map((b) => b.text)).toEqual(['Quoted text here.', 'One', 'Two']);
    });

    it('skips code, pre and hidden subtrees', () => {
      document.body.innerHTML = `
        <p>Inline <code>const x = 1;</code> stays</p>
        <p>Before <span hidden>hidden words</span> after</p>
        <pre>preformatted block</pre>
      `;

      expect(extractBlocks().map((b) => b.text)).toEqual(['Inline stays', 'Before after']);
    });

    it('skips subtrees hidden with display: none', () => {
      document.body.innerHTML = `
        <div style="display: none">
          <p>Hidden paragraph one.</p>
          <p>Hidden paragraph two.</p>
          <p>Hidden paragraph three.</p>
        </div>
        <p>Visible paragraph one.</p>
        <p>Visible paragraph two.</p>
        <p>Visible paragraph three.</p>
      `;

      expect(extractBlocks().map((b) => b.text)).toEqual([
        'Visible paragraph one.',
        'Visible paragraph two.',
        'Visible paragraph three.',
      ]);
    });
  });

  describe('display: contents wrappers', () => {
    /**
     * Mimic the browser's `checkVisibility`: an element with `display: contents`
     * generates no box and is reported as invisible even though its children
     * render normally. happy-dom reports it as visible, so the regression only
     * reproduces with this stub in place.
     */
    function stubCheckVisibility(): () => void {
      const original = Element.prototype.checkVisibility;
      Element.prototype.checkVisibility = function (this: Element): boolean {
        const display = getComputedStyle(this).display;
        return display !== 'contents' && display !== 'none';
      };
      return () => {
        Element.prototype.checkVisibility = original;
      };
    }

    it('keeps paragraphs nested in display: contents wrappers', () => {
      const restore = stubCheckVisibility();
      try {
        // Chat share pages wrap every message in their own `display: contents`
        // level, so a paragraph sits under several of them at once.
        document.body.innerHTML = `
          <div style="display: contents">
            <div style="display: contents">
              <div style="display: contents">
                <div style="display: contents">
                  <p>First wrapped paragraph.</p>
                  <p>Second wrapped paragraph.</p>
                  <p>Third wrapped paragraph.</p>
                </div>
              </div>
            </div>
          </div>
        `;

        expect(extractBlocks().map((b) => b.text)).toEqual([
          'First wrapped paragraph.',
          'Second wrapped paragraph.',
          'Third wrapped paragraph.',
        ]);
      } finally {
        restore();
      }
    });
  });

  describe('whitespace', () => {
    it('collapses whitespace and keeps offsets aligned', () => {
      document.body.innerHTML = '<p>Hello   <b>brave</b>\n new</p>';

      const blocks = extractBlocks();
      expect(blocks[0]?.text).toBe('Hello brave new');
      // Offsets must still address the collapsed text, not the raw source.
      expect(blocks[0]?.rangeFor(6, 11)?.toString()).toBe('brave');
      expect(blocks[0]?.rangeFor(0, 5)?.toString()).toBe('Hello');
    });

    it('drops blocks that collapse to nothing', () => {
      document.body.innerHTML = '<p>   </p><p>Real text.</p>';
      expect(extractBlocks().map((b) => b.text)).toEqual(['Real text.']);
    });
  });
});
