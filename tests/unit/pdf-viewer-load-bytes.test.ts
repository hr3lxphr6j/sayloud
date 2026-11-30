import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOCUMENT_NAME,
  documentNameFromUrl,
  fromBase64,
  hasPdfMagic,
  isPdfContentType,
  MAX_PDF_SIZE_BYTES,
  PDF_MAGIC_BYTES,
  pdfBytesFromResponse,
  toArrayBuffer,
} from '~/entrypoints/pdf-viewer/load-bytes';

/** The bytes of a buffer, so a test reads as the document it stands for. */
function bytesOf(buffer: ArrayBuffer | null): number[] {
  if (!buffer) throw new Error('expected bytes');
  return Array.from(new Uint8Array(buffer));
}

describe('fromBase64', () => {
  it('rebuilds the bytes the worker encoded', () => {
    // PDF's own magic is `%PDF`; `AQID` is the same idea in three bytes.
    expect(bytesOf(fromBase64('AQID'))).toEqual([1, 2, 3]);
  });

  it('keeps bytes above ascii intact', () => {
    expect(bytesOf(fromBase64('/wA='))).toEqual([255, 0]);
  });

  it('turns an empty string into an empty buffer', () => {
    expect(bytesOf(fromBase64(''))).toEqual([]);
  });

  it('reports a string that is not base64 as missing bytes', () => {
    expect(fromBase64('!!!')).toBeNull();
  });
});

describe('toArrayBuffer', () => {
  it('passes an ArrayBuffer through untouched', () => {
    const original = new Uint8Array([1, 2, 3]).buffer;
    expect(toArrayBuffer(original)).toBe(original);
  });

  it('decodes the base64 a message can carry', () => {
    expect(bytesOf(toArrayBuffer('AQID'))).toEqual([1, 2, 3]);
  });

  it('copies a view rather than its whole backing store', () => {
    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    expect(bytesOf(toArrayBuffer(backing.subarray(1, 4)))).toEqual([1, 2, 3]);
  });

  it('reports a reply that carries no bytes as missing', () => {
    expect(toArrayBuffer(null)).toBeNull();
    expect(toArrayBuffer(42)).toBeNull();
  });
});

describe('documentNameFromUrl', () => {
  it('takes the last path segment', () => {
    expect(documentNameFromUrl('https://example.com/papers/attention.pdf')).toBe('attention.pdf');
  });

  it('decodes the escapes a url carries', () => {
    expect(documentNameFromUrl('https://example.com/attention%20is%20all.pdf')).toBe(
      'attention is all.pdf'
    );
    expect(documentNameFromUrl('https://example.com/%E4%B8%AD%E6%96%87.pdf')).toBe('中文.pdf');
  });

  it('ignores the query and the fragment', () => {
    expect(documentNameFromUrl('https://example.com/a/b.pdf?x=1#page=2')).toBe('b.pdf');
  });

  it('falls back when the url names no file', () => {
    expect(documentNameFromUrl('https://example.com/')).toBe(DEFAULT_DOCUMENT_NAME);
    expect(documentNameFromUrl('https://example.com')).toBe(DEFAULT_DOCUMENT_NAME);
  });

  it('falls back when the url cannot be read at all', () => {
    expect(documentNameFromUrl('not a url')).toBe(DEFAULT_DOCUMENT_NAME);
    expect(documentNameFromUrl('https://example.com/%E4%B8.pdf')).toBe(DEFAULT_DOCUMENT_NAME);
  });
});

describe('isPdfContentType', () => {
  it('accepts the two types a pdf download is served as', () => {
    expect(isPdfContentType('application/pdf')).toBe(true);
    expect(isPdfContentType('application/octet-stream')).toBe(true);
  });

  it('ignores case and parameters', () => {
    expect(isPdfContentType('Application/PDF')).toBe(true);
    expect(isPdfContentType('application/pdf; charset=binary')).toBe(true);
  });

  it('does not reject a response that declares no type', () => {
    expect(isPdfContentType(null)).toBe(true);
    expect(isPdfContentType('')).toBe(true);
  });

  it('rejects the pages a redirect actually lands on', () => {
    expect(isPdfContentType('text/html')).toBe(false);
    expect(isPdfContentType('application/json')).toBe(false);
    expect(isPdfContentType('application/zip')).toBe(false);
  });
});

describe('hasPdfMagic', () => {
  it('accepts the header every pdf starts with', () => {
    expect(hasPdfMagic(new TextEncoder().encode('%PDF-1.7'))).toBe(true);
  });

  it('rejects a document that only looks like a pdf', () => {
    expect(hasPdfMagic(new TextEncoder().encode('%PDX-1.7'))).toBe(false);
    expect(hasPdfMagic(new TextEncoder().encode('<!doctype html>'))).toBe(false);
  });

  it('rejects a body shorter than the header', () => {
    expect(hasPdfMagic(new TextEncoder().encode('%PDF'))).toBe(false);
    expect(hasPdfMagic(new Uint8Array(PDF_MAGIC_BYTES.length - 1))).toBe(false);
    expect(hasPdfMagic(new Uint8Array())).toBe(false);
  });
});

describe('pdfBytesFromResponse', () => {
  const pdf = new TextEncoder().encode('%PDF-1.7\nbody');

  function response(body: BodyInit | null, headers: Record<string, string>): Response {
    return new Response(body, { headers });
  }

  it('returns the bytes of a pdf', async () => {
    const bytes = await pdfBytesFromResponse(response(pdf, { 'content-type': 'application/pdf' }));
    expect(bytesOf(bytes)).toEqual(Array.from(pdf));
  });

  it('accepts an octet-stream and the missing header a server may send', async () => {
    expect(
      bytesOf(
        await pdfBytesFromResponse(response(pdf, { 'content-type': 'application/octet-stream' }))
      )
    ).toEqual(Array.from(pdf));
    expect(bytesOf(await pdfBytesFromResponse(response(pdf, {})))).toEqual(Array.from(pdf));
  });

  it('refuses an html page served in place of the document', async () => {
    const html = '<!doctype html><title>login</title>';
    expect(await pdfBytesFromResponse(response(html, { 'content-type': 'text/html' }))).toBeNull();
  });

  it('refuses a body without the pdf header, whatever its type claims', async () => {
    expect(
      await pdfBytesFromResponse(response('not a pdf', { 'content-type': 'application/pdf' }))
    ).toBeNull();
  });

  it('refuses a declared length beyond the limit without reading it', async () => {
    expect(
      await pdfBytesFromResponse(
        response(pdf, {
          'content-type': 'application/pdf',
          'content-length': String(MAX_PDF_SIZE_BYTES + 1),
        })
      )
    ).toBeNull();
  });

  it('stops at the limit when the declared length understates the body', async () => {
    const body = new TextEncoder().encode('%PDF-understated');
    expect(
      await pdfBytesFromResponse(
        response(body, {
          'content-type': 'application/pdf',
          'content-length': '5',
        }),
        body.byteLength - 1
      )
    ).toBeNull();
  });

  it('refuses an empty or absent body', async () => {
    expect(
      await pdfBytesFromResponse(response('', { 'content-type': 'application/pdf' }))
    ).toBeNull();
    expect(
      await pdfBytesFromResponse(response(null, { 'content-type': 'application/pdf' }))
    ).toBeNull();
  });

  it('honours a limit smaller than the document', async () => {
    expect(
      await pdfBytesFromResponse(
        response(pdf, { 'content-type': 'application/pdf' }),
        pdf.byteLength - 1
      )
    ).toBeNull();
    expect(
      bytesOf(
        await pdfBytesFromResponse(
          response(pdf, { 'content-type': 'application/pdf' }),
          pdf.byteLength
        )
      )
    ).toEqual(Array.from(pdf));
  });
});
