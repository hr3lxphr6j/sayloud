/**
 * The PDF viewer page.
 *
 * Opened as an extension page rather than injected, because a PDF tab has no
 * prose for the content script's extractor to find. One test covers the file
 * picker, one the toolbar handoff, and one the missing-bytes screen both of
 * them fall back to; three more cover the redirect path, which is the one fed
 * by an attacker-writable URL and therefore has to check what it opened.
 */
import path from 'node:path';
import { BASE_URL, control, expect, test } from './fixtures';
import { sentenceHighlight, wordHighlight } from './helpers';

const HELLO = path.resolve(process.cwd(), 'tests/fixtures/pdf/hello.pdf');

function buildTextPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT\n/F1 18 Tf\n40 700 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf, 'ascii');
}

test.describe('the pdf viewer', () => {
  test('turns a chosen PDF into a document the bar can read', async ({ page, extensionId }) => {
    await page.goto(`chrome-extension://${extensionId}/pdf-viewer.html`);

    // The picker is the only thing to do before a document is open.
    await page.locator('input[type=file]').setInputFiles(HELLO);

    // The text layer is real DOM: its words are selectable text, which is what
    // the reader builds its sentences and highlights from.
    await expect(page.locator('.pdf-text-layer')).toContainText('Hello', { timeout: 15_000 });

    // The existing bar is mounted over the page, and it has not concluded that
    // the document is unreadable.
    await expect(page.locator('.side-player')).toBeVisible();
    await expect(page.getByText('SayLoud found no readable text on this page.')).toHaveCount(0);

    // The reading-order line is part of the page, not a dismissible hint.
    await expect(page.locator('.pdf-order-hint')).toContainText('PDF text order');
  });

  test('says the PDF could not be read when its hash has no bytes', async ({
    page,
    extensionId,
  }) => {
    await page.goto(`chrome-extension://${extensionId}/pdf-viewer.html#missing`);

    await expect(page.getByText('This PDF could not be read')).toBeVisible();
    await expect(page.locator('input[type=file]')).toBeAttached();
  });

  /**
   * The toolbar handoff: a PDF tab is opened in the viewer with its bytes, and
   * the tab the user was reading stays open. Playwright cannot click the icon,
   * so `activate` calls the same entry point the click does.
   *
   * Only online PDFs are covered here. A persistent context gives the extension
   * no access to `file:` URLs, so the injected fetch cannot succeed and the
   * click would land on the missing screen; that path, including the file
   * picker it leaves the user with, is the test above.
   */
  test('opens the viewer on the pdf the icon was clicked on', async ({
    page,
    context,
    extensionId,
    activate,
  }) => {
    await page.goto(`${BASE_URL}/pdf/hello.pdf`);

    const [viewer] = await Promise.all([context.waitForEvent('page'), activate()]);

    // The new tab is the extension's own page, with the hash the viewer reads.
    await expect(viewer).toHaveURL(
      new RegExp(`^chrome-extension://${extensionId}/pdf-viewer\\.html#`)
    );

    // The bytes made the trip: the page's text layer is built from them.
    await expect(viewer.locator('.pdf-text-layer')).toContainText('Hello', { timeout: 15_000 });

    // The PDF tab is kept, not replaced by the viewer.
    expect(page.isClosed()).toBe(false);
  });

  /**
   * A paper served from a URL that does not end in `.pdf`, the arXiv shape.
   *
   * The URL cannot say what the tab holds, so the click has to ask the document
   * for its own MIME type; Chrome renders this response with the built-in
   * viewer, and the answer is what routes the click to SayLoud's viewer.
   */
  test('opens the viewer on a pdf the url does not name', async ({
    page,
    context,
    extensionId,
    activate,
  }) => {
    await page.goto(`${BASE_URL}/paper/2301.12345v1`);

    const [viewer] = await Promise.all([context.waitForEvent('page'), activate()]);

    await expect(viewer).toHaveURL(
      new RegExp(`^chrome-extension://${extensionId}/pdf-viewer\\.html#`)
    );
    // The bytes made the trip from the extension-less URL.
    await expect(viewer.locator('.pdf-text-layer')).toContainText('Hello', { timeout: 15_000 });
    expect(page.isClosed()).toBe(false);
  });

  test('starts reading a pdf and highlights the sentence', async ({ page, extensionId }) => {
    await page.goto(`chrome-extension://${extensionId}/pdf-viewer.html`);
    await page.locator('input[type=file]').setInputFiles(HELLO);

    // Wait for the text layer to be built.
    await expect(page.locator('.pdf-text-layer')).toContainText('Hello', { timeout: 15_000 });

    // The bar starts paused on a freshly opened document.
    await expect(page.locator('.side-player')).toBeVisible();
    await expect(control(page, 'Play')).toBeVisible();

    // Click play and verify the first sentence is highlighted.
    await control(page, 'Play').click();
    await expect.poll(() => sentenceHighlight(page), { timeout: 10_000 }).toContain('Hello');
  });

  test('paints the sentence over the page and zooms the text layer with it', async ({
    page,
    extensionId,
  }) => {
    await page.goto(`chrome-extension://${extensionId}/pdf-viewer.html`);
    await page.locator('input[type=file]').setInputFiles(HELLO);
    await expect(page.locator('.pdf-text-layer')).toContainText('Hello', { timeout: 15_000 });

    // PDFium paints the page as an image, so the visible highlight is the
    // rectangle layer the viewer draws from PDFium's own text boxes. The
    // `CSS.highlights` range above is what the reader registers; this is what
    // is actually on screen.
    if (await control(page, 'Pause').count()) await control(page, 'Pause').click();
    await control(page, 'Play').click();
    await expect
      .poll(() => page.locator('.pdf-highlight-rect').count(), { timeout: 10_000 })
      .toBeGreaterThan(0);

    // Zooming is EmbedPDF's own plugin: the percentage moves and the text
    // layer is rebuilt at the new scale with the highlight still on it.
    const zoom = page.locator('.pdf-zoom-level');
    const before = await zoom.innerText();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.poll(() => zoom.innerText(), { timeout: 10_000 }).not.toBe(before);
    await expect(page.locator('.pdf-text-layer')).toContainText('Hello');
    expect(await page.locator('.pdf-highlight-rect').count()).toBeGreaterThan(0);
  });

  test('paints semi-transparent word highlight rectangles without opaque CSS overlay', async ({
    page,
    serviceWorker,
    extensionId,
  }) => {
    await page.request.post(`${BASE_URL}/tts/control`, { data: { reset: true } });
    await serviceWorker.evaluate(async (baseUrl) => {
      const chrome = (
        globalThis as unknown as {
          chrome: { storage: { local: { set(items: object): Promise<void> } } };
        }
      ).chrome;
      const config = {
        provider: 'openai-compat',
        baseUrl,
        model: 'kokoro',
        captionedSpeech: true,
      };
      await chrome.storage.local.set({
        'sayloud:provider-config': config,
        'sayloud:provider-configs': { 'openai-compat': config },
        'sayloud:selected-voices': { 'openai-compat': 'af_stub' },
      });
    }, `${BASE_URL}/tts/v1`);
    await serviceWorker.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

    await page.goto(`chrome-extension://${extensionId}/pdf-viewer.html`);
    await page.locator('input[type=file]').setInputFiles({
      name: 'words.pdf',
      mimeType: 'application/pdf',
      buffer: buildTextPdf(
        'This sample sentence has enough words to keep playing while checking highlights.'
      ),
    });
    await expect(page.locator('.pdf-text-layer')).toContainText('This sample sentence', {
      timeout: 15_000,
    });

    await expect(page.locator('.side-player')).toBeVisible();

    await expect.poll(() => wordHighlight(page), { timeout: 10_000 }).not.toBe('');
    await expect
      .poll(() => page.locator('.pdf-word-highlight-rect').count(), { timeout: 10_000 })
      .toBeGreaterThan(0);

    const styles = await page.evaluate(() => {
      const wordRect = document.querySelector('.pdf-word-highlight-rect');
      const textRun = document.querySelector('.pdf-text-run');
      return {
        wordRectBg: wordRect ? getComputedStyle(wordRect).backgroundColor : null,
        pseudoWordBg: textRun
          ? getComputedStyle(textRun, '::highlight(sayloud-word)').backgroundColor
          : null,
      };
    });

    expect(styles.wordRectBg).toMatch(/^rgba\(/);
    expect(styles.pseudoWordBg).toBe('rgba(0, 0, 0, 0)');
  });

  /**
   * The redirect path, end to end: `#url=…` is fetched by the page itself and
   * the response is what decides whether there is a document at all.
   */
  test('opens the document a redirect named in its fragment', async ({ page, extensionId }) => {
    await page.goto(
      `chrome-extension://${extensionId}/pdf-viewer.html#url=${BASE_URL}/pdf/hello.pdf`
    );

    await expect(page.locator('.pdf-text-layer')).toContainText('Hello', { timeout: 15_000 });
  });

  test('refuses a redirect that lands on a page instead of a document', async ({
    page,
    extensionId,
  }) => {
    // A 200 is not a document: this is an HTML page, and the viewer's
    // Content-Type gate is what refuses it before PDFium runs.
    await page.goto(
      `chrome-extension://${extensionId}/pdf-viewer.html#url=${BASE_URL}/pages/article.html`
    );

    await expect(page.getByText('This PDF could not be read')).toBeVisible();
    await expect(page.locator('.pdf-text-layer')).toHaveCount(0);
  });

  /**
   * The viewer is web accessible, so a page can frame it and point the fragment
   * at an arbitrary http(s) URL — which would make this extension fetch it with
   * the reader's cookies. The frame check is what stops that before the request.
   */
  test('refuses to follow a redirect from inside a frame', async ({ page, extensionId }) => {
    await page.goto(`${BASE_URL}/pages/empty.html`);
    await page.evaluate((src) => {
      const frame = document.createElement('iframe');
      frame.src = src;
      document.body.append(frame);
    }, `chrome-extension://${extensionId}/pdf-viewer.html#url=${BASE_URL}/pdf/hello.pdf`);

    const framed = page.frameLocator('iframe');
    await expect(framed.getByText('This PDF could not be read')).toBeVisible();
    await expect(framed.locator('.pdf-text-layer')).toHaveCount(0);
  });
});
