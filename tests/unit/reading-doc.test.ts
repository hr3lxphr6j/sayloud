import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '~/lib/extractor';
import { extractBlocks } from '~/lib/extractor';
import { buildReadingDoc, detectDocumentLang, toEngineSentences } from '~/lib/reading-doc';

/** A PDF-style block: the viewer joins the page's text runs with `\n`. */
function pdfBlock(text: string): Block {
  return { text, rangeFor: () => null, offsetAt: () => null };
}

function firstTextNode(selector: string): { node: Text; element: Element } {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`fixture is missing ${selector}`);
  const node = element.firstChild;
  if (!node || node.nodeType !== Node.TEXT_NODE) {
    throw new Error(`${selector} does not start with a text node`);
  }
  return { node: node as Text, element };
}

describe('reading-doc', () => {
  beforeEach(() => {
    document.documentElement.setAttribute('lang', 'en');
    document.body.innerHTML = `
      <article>
        <p>Hello world. Goodbye now.</p>
        <p>Second block here.</p>
      </article>
    `;
  });

  it('builds one sentence list across blocks', () => {
    const doc = buildReadingDoc(extractBlocks());
    expect(doc.blocks).toHaveLength(2);
    expect(doc.sentences.map((s) => s.text)).toEqual([
      'Hello world.',
      'Goodbye now.',
      'Second block here.',
    ]);
    expect(doc.sentences.map((s) => s.blockIndex)).toEqual([0, 0, 1]);
  });

  it('hands the engine the text and language without the highlighting offsets', () => {
    const doc = buildReadingDoc(extractBlocks());

    expect(toEngineSentences(doc.sentences)).toEqual([
      { text: 'Hello world.', lang: 'en' },
      { text: 'Goodbye now.', lang: 'en' },
      { text: 'Second block here.', lang: 'en' },
    ]);
  });

  it('maps a sentence index back to a DOM range', () => {
    const doc = buildReadingDoc(extractBlocks());
    expect(doc.rangeForSentence(0)?.toString()).toBe('Hello world.');
    expect(doc.rangeForSentence(1)?.toString()).toBe('Goodbye now.');
    expect(doc.rangeForSentence(2)?.toString()).toBe('Second block here.');
    expect(doc.rangeForSentence(99)).toBeNull();
  });

  it('builds one Segmenter for the whole document', () => {
    // One per block would compile the boundary table once per paragraph; the
    // language check and every block share the same cached instance.
    const spy = vi.spyOn(Intl, 'Segmenter');
    const blocks = Array.from({ length: 20 }, (_, i) =>
      pdfBlock(`Paragraph ${i}. Second sentence.`)
    );

    buildReadingDoc(blocks, 'en-CA');

    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('maps sentence-relative word offsets to a DOM range', () => {
    const doc = buildReadingDoc(extractBlocks());
    expect(doc.rangeForWord(0, 0, 5)?.toString()).toBe('Hello');
    expect(doc.rangeForWord(0, 6, 11)?.toString()).toBe('world');
    // Offsets are relative to the sentence, not the block.
    expect(doc.rangeForWord(1, 0, 7)?.toString()).toBe('Goodbye');
  });

  it('rejects word offsets outside the sentence', () => {
    const doc = buildReadingDoc(extractBlocks());
    expect(doc.rangeForWord(0, 0, 99)).toBeNull();
    expect(doc.rangeForWord(0, 5, 2)).toBeNull();
    expect(doc.rangeForWord(0, -1, 3)).toBeNull();
    expect(doc.rangeForWord(99, 0, 3)).toBeNull();
  });

  it('resolves a caret position to a sentence index', () => {
    const doc = buildReadingDoc(extractBlocks());
    const first = firstTextNode('p');

    expect(doc.sentenceAt(first.node, 0)).toBe(0);
    expect(doc.sentenceAt(first.node, 13)).toBe(1);

    const second = firstTextNode('p + p');
    expect(doc.sentenceAt(second.node, 0)).toBe(2);
  });

  it('resolves a caret inside an inline element to its sentence', () => {
    document.body.innerHTML = '<p>Hello <b>brave</b> world.</p>';
    const doc = buildReadingDoc(extractBlocks());
    const bold = document.querySelector('b')?.firstChild;

    expect(doc.sentenceAt(bold as Text, 2)).toBe(0);
  });

  it('returns null when the position carries no block text', () => {
    const doc = buildReadingDoc(extractBlocks());
    const stray = document.createTextNode('detached');
    expect(doc.sentenceAt(stray, 0)).toBeNull();
  });

  it('detects the document language', () => {
    document.documentElement.setAttribute('lang', 'zh-CN');
    expect(detectDocumentLang()).toBe('zh-CN');

    document.documentElement.removeAttribute('lang');
    expect(detectDocumentLang()).not.toBe('');
  });

  it('segments Chinese text when the page is Chinese', () => {
    document.documentElement.setAttribute('lang', 'zh-CN');
    document.body.innerHTML = '<p>你好世界。再见。</p>';

    const doc = buildReadingDoc(extractBlocks());
    expect(doc.sentences.map((s) => s.text)).toEqual(['你好世界。', '再见。']);
    expect(doc.rangeForSentence(1)?.toString()).toBe('再见。');
  });

  it('ignores blocks that produce no sentences', () => {
    document.body.innerHTML = '<p>   </p><p>Real text.</p>';
    const doc = buildReadingDoc(extractBlocks());
    expect(doc.sentences.map((s) => s.text)).toEqual(['Real text.']);
  });

  describe('pdf line wraps', () => {
    it('does not split a sentence at a soft wrap', () => {
      const doc = buildReadingDoc([pdfBlock('第一行\n第二行。')], 'zh');

      expect(doc.sentences.map((s) => s.text)).toEqual(['第一行\n第二行。']);
      expect(doc.sentences[0]?.start).toBe(0);
      expect(doc.sentences[0]?.end).toBe('第一行\n第二行。'.length);
    });

    it('still splits at a paragraph break', () => {
      const doc = buildReadingDoc([pdfBlock('第一段。\n\n第二段。')], 'zh');

      expect(doc.sentences.map((s) => s.text)).toEqual(['第一段。', '第二段。']);
      expect(doc.sentences[1]?.start).toBe('第一段。\n\n'.length);
    });

    it('keeps sentence-relative word offsets usable across a wrap', () => {
      const doc = buildReadingDoc([pdfBlock('Hello\nworld.')], 'en');
      const sentence = doc.sentences[0];

      expect(sentence?.text).toBe('Hello\nworld.');
      expect(sentence?.text.slice(6, 11)).toBe('world');
    });
  });
});
