/**
 * Transport helpers shared by the HTTP providers.
 *
 * Adapters keep their own error vocabulary (see `mapError` in each provider)
 * but the mechanics — network failures, base64 audio, SSE framing, chunked
 * JSON — are identical across services, so they live here.
 */
import { isRecord } from '../records';
import { errorMessage, isAbortError, networkError, ProviderError } from './errors';

/**
 * Re-exported for the adapters, which read records out of a JSON body.
 *
 * The check is the same one the `chrome.storage` reads use (`lib/records.ts`),
 * and one definition is the point: an array is not a record on either path, and
 * two copies are two chances to disagree about that.
 */
export { isRecord };

/**
 * Issue a request, translating transport failures into `ProviderError`.
 *
 * A non-2xx response is returned rather than thrown: providers need the body
 * to tell "key rejected" from "service not activated", and both arrive as 403
 * on several services. Aborts pass through untouched — a cancelled request is
 * a caller decision, not a provider failure.
 */
export async function sendRequest(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw networkError(error);
  }
}

/**
 * `baseUrl` with no trailing slash, so path joining is unambiguous.
 *
 * Every provider builds its URL by appending a path that starts with `/`; a
 * config entered with a trailing slash (`https://host/`) would otherwise send
 * `//path`, which some gateways reject and some static hosts treat as a
 * protocol-relative URL.
 */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/**
 * Read a response body, translating a broken read into the same vocabulary as
 * a broken request.
 *
 * A body that dies mid-read is a transport failure, not a cache or parse
 * failure, and a cancellation belongs to the caller. Reads used to be left
 * unguarded, so a dropped connection escaped as a bare `TypeError` the engine
 * could not classify.
 */
function readFailure(error: unknown, context: string): unknown {
  if (isAbortError(error)) return error;
  const cause = errorMessage(error);
  return new ProviderError('network-error', `${context}: ${cause}`, error);
}

/**
 * Read a successful response's text body.
 *
 * Unlike `readBodyText` in `errors.ts`, which is best-effort because it feeds
 * an error message whose status already tells the story, a failure here is
 * reported: the caller asked for the payload and did not get it.
 */
export async function readTextBody(response: Response, context: string): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw readFailure(error, context);
  }
}

/** Read a successful response's binary body, with the same classification. */
export async function readBytesBody(response: Response, context: string): Promise<ArrayBuffer> {
  try {
    return await response.arrayBuffer();
  } catch (error) {
    throw readFailure(error, context);
  }
}

/**
 * Read a successful response's JSON body.
 *
 * A body that is not JSON means the server answered with something other than
 * what it advertised — an HTML error page from a proxy is the usual case — so
 * it is reported with the caller's own wording instead of escaping as a bare
 * `SyntaxError` the engine cannot classify. A read that fails is a transport
 * failure, and a cancellation is the caller's decision, so both are kept apart
 * from the parse failure.
 */
export async function readJsonBody(response: Response, invalidMessage: string): Promise<unknown> {
  const text = await readTextBody(response, 'could not read the response body');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderError('unknown', invalidMessage);
  }
}

/**
 * Decode standard or URL-safe base64 into bytes.
 *
 * Provider chunks arrive padded or not, sometimes with embedded newlines, and
 * `atob` rejects all of those, so the input is normalized first. A body that
 * is not base64 at all is reported as a provider failure: `atob` throws an
 * `InvalidCharacterError`, which is not something the engine can classify.
 */
export function decodeBase64(input: string): ArrayBuffer {
  const normalized = input.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (normalized.length === 0) return new ArrayBuffer(0);

  const padding = (4 - (normalized.length % 4)) % 4;
  let binary: string;
  try {
    binary = atob(normalized + '='.repeat(padding));
  } catch (error) {
    throw new ProviderError('unknown', 'the server returned audio that is not valid base64', {
      cause: errorMessage(error),
    });
  }

  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return buffer;
}

/** Join audio chunks in the order the provider sent them. */
export function concatChunks(chunks: ArrayBuffer[]): ArrayBuffer {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;

  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

export interface SseEvent {
  /** The `event:` field, when the provider sends one. */
  event?: string;
  /** All `data:` lines of the event, joined with newlines. */
  data: string;
}

/**
 * Parse a complete `text/event-stream` body into its events.
 *
 * Providers emit the whole stream for one sentence and the `Provider`
 * contract returns a complete result, so the body is parsed in one pass
 * rather than consumed incrementally. Handing back the first chunk before the
 * body ends would need a streaming reader here instead.
 */
export function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  let data: string[] = [];
  let event: string | undefined;

  const flush = (): void => {
    // A block with an `event:` but no `data:` carries no payload.
    if (data.length > 0) events.push({ event, data: data.join('\n') });
    data = [];
    event = undefined;
  };

  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    // `:` starts a comment; keep-alive pings arrive this way.
    if (line.startsWith(':')) continue;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
  }

  flush();
  return events;
}

/**
 * Extract every complete JSON object from a body that carries several.
 *
 * Volcengine answers with newline-delimited JSON, but proxies and chunk
 * boundaries can deliver objects back to back or split across lines, so
 * objects are found by brace matching rather than by splitting on newlines.
 *
 * A frame that does not parse does not end the scan: the search restarts one
 * character later, so a stray `{` or a corrupt frame cannot swallow the valid
 * frames that follow it. A trailing partial object is simply left unread.
 *
 * Brace matching for a brace in code context is precomputed (`objectCloses`)
 * instead of rescanned from every `{`: a proxy error page made of CSS/JS
 * braces has thousands of objects that never close, and rescanning the rest of
 * the body for each one is quadratic — seconds for a few hundred kilobytes,
 * minutes for a megabyte. A brace *inside* a string is not a frame the service
 * sent; it is still tried (that is how a stream resynchronises after a corrupt
 * frame) with a fixed work budget, so a page made of `"{"` cannot bring the
 * quadratic cost back.
 */
export function parseJsonChunks(text: string): unknown[] {
  const chunks: unknown[] = [];
  const closes = objectCloses(text);
  /** Characters the fallback scan may still spend (see `scanObjectEnd`). */
  let fallbackBudget = Math.max(4_096, text.length * 2);
  let index = 0;

  while (index < text.length) {
    const start = text.indexOf('{', index);
    if (start < 0) break;

    let end = closes.get(start) ?? -1;
    if (end < 0 && fallbackBudget > 0) {
      // Either a brace inside a string or one that never closes in the body's
      // own scan. A fresh scan answers both the way the old scanner did, and
      // the budget keeps a page full of unmatched braces linear.
      const scan = scanObjectEnd(text, start, fallbackBudget);
      fallbackBudget -= scan.scanned;
      end = scan.end;
    }

    if (end < 0) {
      // The object never closes — treat this brace as noise and look for the
      // next one rather than giving up on the rest of the body.
      index = start + 1;
      continue;
    }

    const candidate = text.slice(start, end + 1);
    try {
      chunks.push(JSON.parse(candidate));
      index = end + 1;
    } catch {
      index = start + 1;
    }
  }

  return chunks;
}

/**
 * The matching `}` of every brace in code context, in one pass.
 *
 * A scan started at a brace begins in code context, so for a brace that is
 * also code in a scan of the body as a whole, the two scans agree from that
 * brace on and the matching `}` is the same. That covers every brace a real
 * chunk stream can start a frame at; a brace inside a string, and a brace that
 * never closes, are left to `scanObjectEnd`, which reproduces the old
 * scanner's answer for them.
 */
function objectCloses(text: string): Map<number, number> {
  const closes = new Map<number, number>();
  const stack: number[] = [];
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      stack.push(index);
      continue;
    }
    if (char === '}') {
      const start = stack.pop();
      if (start !== undefined) closes.set(start, index);
    }
  }

  return closes;
}

/**
 * The closing `}` of an object starting at `start`, or -1 within `budget`
 * characters.
 *
 * The scanner `parseJsonChunks` used to run from every brace; kept for braces
 * inside strings, where a fresh scan is the only way to reproduce the old
 * resynchronisation. Returns how much of the budget it consumed so the caller
 * can keep the total work bounded.
 */
function scanObjectEnd(
  text: string,
  start: number,
  budget: number
): { end: number; scanned: number } {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index++) {
    if (index - start >= budget) return { end: -1, scanned: budget };

    const char = text.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      depth++;
      continue;
    }
    if (char === '}') {
      depth--;
      if (depth === 0) return { end: index, scanned: index - start + 1 };
      if (depth < 0) return { end: -1, scanned: index - start + 1 };
    }
  }

  return { end: -1, scanned: text.length - start };
}

/** Read `record[key]` when it is a string. */
export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

/** Read `record[key]` when it is a finite number. */
export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Read `record[key]` when it is an array. */
export function readArray(record: Record<string, unknown>, key: string): unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

/** Read `record[key]` when it is a JSON object. */
export function readRecord(
  record: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

/** Read the first string among `keys`, for providers with field aliases. */
export function readFirstString(
  record: Record<string, unknown>,
  keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = readString(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Read the first finite number among `keys`, for providers with field aliases. */
export function readFirstNumber(
  record: Record<string, unknown>,
  keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = readNumber(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Read a time as milliseconds, from a millisecond or a seconds field.
 *
 * Volcengine and Kokoro both report seconds while some revisions report
 * milliseconds, so the millisecond alias is checked first and only then is the
 * seconds field converted — never both, and never guessed at.
 */
export function readTimeMs(
  record: Record<string, unknown>,
  msKeys: string[],
  secondKeys: string[]
): number | undefined {
  const milliseconds = readFirstNumber(record, msKeys);
  if (milliseconds !== undefined) return milliseconds;

  const seconds = readFirstNumber(record, secondKeys);
  return seconds === undefined ? undefined : seconds * 1000;
}
