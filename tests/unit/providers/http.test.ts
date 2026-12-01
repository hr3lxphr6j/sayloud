// @vitest-environment node
// MSW intercepts Node's global fetch; happy-dom installs its own `fetch` on
// the Window, which MSW does not patch, so provider tests run under node.
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '~/lib/providers/errors';
import {
  concatChunks,
  decodeBase64,
  isRecord,
  parseJsonChunks,
  parseSse,
  readArray,
  readBytesBody,
  readFirstNumber,
  readFirstString,
  readJsonBody,
  readNumber,
  readRecord,
  readString,
  readTextBody,
  sendRequest,
} from '~/lib/providers/http';
import { server, useMswServer } from './server';

useMswServer();

const URL_UNDER_TEST = 'https://example.test/tts';

describe('sendRequest', () => {
  it('returns the response for a successful request', async () => {
    server.use(http.post(URL_UNDER_TEST, () => HttpResponse.text('ok')));

    const response = await sendRequest(URL_UNDER_TEST, { method: 'POST' });

    expect(response.ok).toBe(true);
    await expect(response.text()).resolves.toBe('ok');
  });

  it('returns a non-2xx response instead of throwing, so callers can read the body', async () => {
    server.use(
      http.post(URL_UNDER_TEST, () => HttpResponse.json({ code: 'InvalidApiKey' }, { status: 401 }))
    );

    const response = await sendRequest(URL_UNDER_TEST, { method: 'POST' });

    expect(response.status).toBe(401);
  });

  it('maps a transport failure to a network-error', async () => {
    server.use(http.post(URL_UNDER_TEST, () => HttpResponse.error()));

    await expect(sendRequest(URL_UNDER_TEST, { method: 'POST' })).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'network-error',
    });
  });

  it('rethrows an abort untouched', async () => {
    server.use(http.post(URL_UNDER_TEST, () => HttpResponse.text('late')));

    const controller = new AbortController();
    controller.abort();

    // Aborts are a caller decision (seek/stop), so they must not be wrapped —
    // otherwise every skip would look like a provider failure.
    await expect(
      sendRequest(URL_UNDER_TEST, { method: 'POST', signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('decodeBase64', () => {
  const bytesOf = (buffer: ArrayBuffer): number[] => Array.from(new Uint8Array(buffer));

  it('decodes standard base64', () => {
    expect(bytesOf(decodeBase64(btoa('hello')))).toEqual([...'hello'].map((c) => c.charCodeAt(0)));
  });

  it('decodes URL-safe base64', () => {
    // 0xfb 0xff encodes to "+/8=" in standard base64 and "-_8=" URL-safe.
    const standard = bytesOf(decodeBase64('+/8='));
    const urlSafe = bytesOf(decodeBase64('-_8='));

    expect(urlSafe).toEqual(standard);
    expect(urlSafe).toEqual([0xfb, 0xff]);
  });

  it('tolerates missing padding and embedded whitespace', () => {
    expect(bytesOf(decodeBase64('aGVs\nbG8'))).toEqual([...'hello'].map((c) => c.charCodeAt(0)));
  });

  it('decodes an empty string to no bytes', () => {
    expect(decodeBase64('').byteLength).toBe(0);
  });

  it('reports malformed base64 as a provider failure, not a raw DOMException', () => {
    // `atob` is a browser global whose failure is an `InvalidCharacterError`;
    // escaping from here would leave a provider adapter throwing something the
    // engine cannot classify.
    expect(() => decodeBase64('not base64 at all!')).toThrowError(ProviderError);
    expect(() => decodeBase64('not base64 at all!')).toThrowError(/base64/i);
  });
});

describe('readJsonBody', () => {
  it('reads a JSON body', async () => {
    await expect(readJsonBody(new Response('{"a":1}'), 'bad body')).resolves.toEqual({ a: 1 });
  });

  it('reports a body that is not JSON with the caller wording', async () => {
    // A proxy answering with HTML must not escape as a bare SyntaxError.
    await expect(readJsonBody(new Response('<html>oops</html>'), 'bad body')).rejects.toMatchObject(
      { name: 'ProviderError', code: 'unknown', message: 'bad body' }
    );
  });

  it('passes a cancellation through untouched', async () => {
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    const response = { text: () => Promise.reject(aborted) } as unknown as Response;

    await expect(readJsonBody(response, 'bad body')).rejects.toBe(aborted);
  });

  it('reports a body that dies mid-read as a network failure', async () => {
    const response = {
      text: () => Promise.reject(new TypeError('terminated')),
    } as unknown as Response;

    await expect(readJsonBody(response, 'bad body')).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'network-error',
    });
  });
});

describe('readTextBody / readBytesBody', () => {
  it('read a successful body', async () => {
    await expect(readTextBody(new Response('hello'), 'nope')).resolves.toBe('hello');
    await expect(readBytesBody(new Response('hi'), 'nope')).resolves.toBeInstanceOf(ArrayBuffer);
  });

  it('pass a cancellation through untouched', async () => {
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    const response = { text: () => Promise.reject(aborted) } as unknown as Response;

    await expect(readTextBody(response, 'nope')).rejects.toBe(aborted);
  });

  it('classify a read that dies mid-body as a provider network error', async () => {
    const response = {
      arrayBuffer: () => Promise.reject(new TypeError('terminated')),
    } as unknown as Response;

    await expect(readBytesBody(response, 'audio download failed')).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'network-error',
      message: expect.stringContaining('audio download failed'),
    });
  });
});

describe('concatChunks', () => {
  it('joins chunks in order', () => {
    const first = new Uint8Array([1, 2]).buffer;
    const second = new Uint8Array([3]).buffer;

    expect(Array.from(new Uint8Array(concatChunks([first, second])))).toEqual([1, 2, 3]);
  });

  it('returns an empty buffer for no chunks', () => {
    expect(concatChunks([]).byteLength).toBe(0);
  });
});

describe('parseSse', () => {
  it('parses a named event', () => {
    expect(parseSse('event: result\ndata: {"a":1}\n\n')).toEqual([
      { event: 'result', data: '{"a":1}' },
    ]);
  });

  it('parses an event with no name', () => {
    expect(parseSse('data: hello\n\n')).toEqual([{ event: undefined, data: 'hello' }]);
  });

  it('joins multiple data lines with newlines', () => {
    expect(parseSse('data: a\ndata: b\n\n')).toEqual([{ event: undefined, data: 'a\nb' }]);
  });

  it('skips comment lines', () => {
    expect(parseSse(': keep-alive\ndata: x\n\n')).toEqual([{ event: undefined, data: 'x' }]);
  });

  it('handles CRLF line endings', () => {
    expect(parseSse('event: result\r\ndata: x\r\n\r\n')).toEqual([{ event: 'result', data: 'x' }]);
  });

  it('accepts a field with no space after the colon', () => {
    expect(parseSse('data:{"a":1}\n\n')).toEqual([{ event: undefined, data: '{"a":1}' }]);
  });

  it('flushes a final event that has no trailing blank line', () => {
    expect(parseSse('data: tail')).toEqual([{ event: undefined, data: 'tail' }]);
  });

  it('parses several events in one body', () => {
    expect(parseSse('data: 1\n\ndata: 2\n\n')).toEqual([
      { event: undefined, data: '1' },
      { event: undefined, data: '2' },
    ]);
  });

  it('ignores an event block with no data', () => {
    expect(parseSse('event: ping\n\ndata: x\n\n')).toEqual([{ event: undefined, data: 'x' }]);
  });

  it('returns nothing for an empty body', () => {
    expect(parseSse('')).toEqual([]);
  });
});

describe('parseJsonChunks', () => {
  it('parses newline-delimited JSON', () => {
    expect(parseJsonChunks('{"a":1}\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('parses objects that are concatenated without a separator', () => {
    expect(parseJsonChunks('{"a":1}{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('keeps nested objects as one chunk', () => {
    expect(parseJsonChunks('{"a":{"b":[1,2]}}')).toEqual([{ a: { b: [1, 2] } }]);
  });

  it('does not treat braces inside strings as structure', () => {
    expect(parseJsonChunks('{"a":"}{"}')).toEqual([{ a: '}{' }]);
  });

  it('honours escaped quotes inside strings', () => {
    expect(parseJsonChunks('{"a":"he said \\"hi\\""}')).toEqual([{ a: 'he said "hi"' }]);
  });

  it('skips a malformed frame without discarding the rest', () => {
    expect(parseJsonChunks('{bad}{"ok":1}')).toEqual([{ ok: 1 }]);
  });

  it('resyncs past an unbalanced brace instead of swallowing later frames', () => {
    // A stray `{` would otherwise open an object that never closes, hiding
    // every valid frame after it.
    expect(parseJsonChunks('{not json\n{"a":1}\n{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('resyncs after a frame whose string never closes', () => {
    // A corrupt frame can leave a quote open, which makes every following
    // brace look like string content to a single pass over the body. The old
    // scanner restarted in code context at each brace and recovered; the
    // fallback keeps that, at a bounded cost.
    expect(parseJsonChunks('{"a":"oops}{"b":2}')).toEqual([{ b: 2 }]);
  });

  it('ignores a trailing partial object', () => {
    expect(parseJsonChunks('{"a":1}{"b":')).toEqual([{ a: 1 }]);
  });

  it('ignores non-JSON noise between objects', () => {
    expect(parseJsonChunks('chunk 1\n{"a":1}\n')).toEqual([{ a: 1 }]);
  });

  it('returns nothing for an empty body', () => {
    expect(parseJsonChunks('')).toEqual([]);
  });

  it('scans a body full of unclosed braces in linear time', () => {
    // A proxy error page can be mostly CSS/JS braces that never close. The old
    // scanner restarted one character after every unclosed `{`, so each brace
    // rescanned the rest of the body: quadratic, and minutes for a megabyte.
    const body = `{\n${'{'.repeat(64 * 1024)}`;

    const started = performance.now();
    const chunks = parseJsonChunks(body);
    const elapsed = performance.now() - started;

    expect(chunks).toEqual([]);
    expect(elapsed).toBeLessThan(1_000);
  });

  it('keeps a megabyte of HTML braces cheap', () => {
    const body = `${'<div>{unclosed</div>\n'.repeat(55_000)}`;
    expect(body.length).toBeGreaterThan(1024 * 1024);

    const started = performance.now();
    expect(parseJsonChunks(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('stays linear when every brace sits inside a string', () => {
    // `"{` repeated is the shape that would make a per-brace rescan quadratic
    // again: half the braces are string content to the body's own scan. The
    // fallback budget, not the number of braces, decides the work.
    const body = '"{'.repeat(256 * 1024);

    const started = performance.now();
    expect(parseJsonChunks(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

/**
 * The scanner this one replaced, kept verbatim as an oracle.
 *
 * The linear rewrite has to return exactly what the old brace-by-brace search
 * returned, including its resynchronisation quirks, so every case above is
 * checked against it on inputs small enough that the old cost is irrelevant.
 */
function referenceParseJsonChunks(text: string): unknown[] {
  const findEnd = (start: number): number => {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index++) {
      const char = text.charAt(index);
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth++;
      else if (char === '}') {
        depth--;
        if (depth === 0) return index;
        if (depth < 0) return -1;
      }
    }
    return -1;
  };

  const chunks: unknown[] = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('{', index);
    if (start < 0) break;
    const end = findEnd(start);
    if (end < 0) {
      index = start + 1;
      continue;
    }
    try {
      chunks.push(JSON.parse(text.slice(start, end + 1)));
      index = end + 1;
    } catch {
      index = start + 1;
    }
  }
  return chunks;
}

describe('parseJsonChunks equivalence', () => {
  const cases = [
    '{"a":1}\n{"b":2}\n',
    '{"a":1}{"b":2}',
    '{"a":{"b":[1,2]}}',
    '{"a":"}{"}',
    '{"a":"he said \\"hi\\""}',
    '{bad}{"ok":1}',
    '{not json\n{"a":1}\n{"b":2}',
    '{"a":1}{"b":',
    'chunk 1\n{"a":1}\n',
    '{{}}',
    '{{"inner":1}}',
    '}{{"x":1}}',
    'noise {"a":"{"} b}',
    '{"a":"\\"}"} {"b":2}',
    '"text { \\"a\\": 1 } more"',
  ];

  it.each(cases)('agrees with the reference scan on %j', (text) => {
    expect(parseJsonChunks(text)).toEqual(referenceParseJsonChunks(text));
  });

  it('agrees with the reference scan on random brace-heavy noise', () => {
    // Deterministic pseudo-random input, so a failure is reproducible.
    let seed = 0x5eed;
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fff_ffff;
      return seed;
    };
    const alphabet = ['{', '}', '"', '\\', 'a', ':', ',', '1', ' '];

    for (let round = 0; round < 300; round++) {
      let text = '';
      const length = next() % 80;
      for (let i = 0; i < length; i++) text += alphabet[next() % alphabet.length];
      expect(parseJsonChunks(text), text).toEqual(referenceParseJsonChunks(text));
    }
  });
});

describe('record readers', () => {
  it('isRecord accepts objects only', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord('x')).toBe(false);
  });

  it('reads the right primitive type and ignores the rest', () => {
    const record = { text: 'hi', count: 3, list: [1], nested: { a: 1 }, bad: Number.NaN };

    expect(readString(record, 'text')).toBe('hi');
    expect(readString(record, 'count')).toBeUndefined();
    expect(readNumber(record, 'count')).toBe(3);
    expect(readNumber(record, 'text')).toBeUndefined();
    expect(readNumber(record, 'bad')).toBeUndefined();
    expect(readArray(record, 'list')).toEqual([1]);
    expect(readArray(record, 'text')).toBeUndefined();
    expect(readRecord(record, 'nested')).toEqual({ a: 1 });
    expect(readRecord(record, 'list')).toBeUndefined();
  });

  it('falls back across field aliases', () => {
    const record = { word: 'hi', start_time: 10 };

    expect(readFirstString(record, ['text', 'word'])).toBe('hi');
    expect(readFirstString(record, ['missing', 'word'])).toBe('hi');
    expect(readFirstString(record, ['missing'])).toBeUndefined();
    expect(readFirstNumber(record, ['startMs', 'start_time'])).toBe(10);
    expect(readFirstNumber(record, ['missing'])).toBeUndefined();
  });
});
