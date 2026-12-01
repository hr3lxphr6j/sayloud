import type { MessageKey, MessageParams, Translator } from '../i18n';

/**
 * Unified provider error codes.
 *
 * Every adapter maps its service's failures onto this closed set so the
 * playback engine can make one decision — degrade to the browser voice, retry,
 * or surface the error — without knowing which provider produced it.
 */
export type ProviderErrorCode =
  | 'invalid-key'
  | 'not-activated'
  | 'service-unavailable'
  | 'voice-mismatch'
  | 'rate-limit'
  | 'no-quota'
  | 'network-error'
  // The on-device model's own failures. They are separate codes
  // rather than `unknown` because each one has a different fix, and every fix is
  // something the user does in the extension: download, pick a source, retry,
  // delete and re-download, or change the device.
  | 'model-missing'
  | 'model-host-unreachable'
  | 'model-download-failed'
  | 'model-load-failed'
  | 'device-unavailable'
  | 'unknown';

/**
 * A TTS provider failure with a stable, provider-independent code.
 *
 * `details` carries the provider's own payload (status, error code, response
 * body) so the error UI can show something actionable without every adapter
 * inventing its own shape. Never put an API key in `details`.
 */
export class ProviderError extends Error {
  constructor(
    public readonly code: ProviderErrorCode,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError;
}

/**
 * True for the `AbortError` that `fetch` rejects with when its signal fires.
 *
 * Cancellation is a caller decision (a seek or a stop), not a provider
 * failure, so adapters rethrow it untouched instead of wrapping it in a
 * `ProviderError` — otherwise the engine would report a spurious error and
 * fall back to the browser voice every time the user skips ahead.
 */
export function isAbortError(error: unknown): boolean {
  // Deliberately structural rather than `instanceof`: a rejection reason can be
  // any value (`AbortController.abort()` takes one), and `instanceof` also
  // fails across realms — which is exactly where a signal from another context
  // would come from.
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * The rejection `isAbortError` recognises.
 *
 * Built by hand rather than by `AbortSignal.throwIfAborted()`, which is not in
 * every engine this repo builds for, and named rather than typed because
 * `isAbortError` is deliberately structural: a cancellation crosses contexts,
 * where `instanceof` does not hold.
 */
export function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/** Wrap a transport-level failure (`fetch` rejected) as a provider error. */
export function networkError(cause: unknown): ProviderError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new ProviderError('network-error', message, cause);
}

/**
 * What each unified code means, as the key of the line the panel shows.
 *
 * The code is the part a user can act on ("the key is wrong" vs "the service is
 * down"), so it leads; the provider's own message is appended as detail.
 */
const CODE_KEYS: Record<ProviderErrorCode, MessageKey> = {
  'invalid-key': 'error.invalid-key',
  'not-activated': 'error.not-activated',
  'service-unavailable': 'error.service-unavailable',
  'voice-mismatch': 'error.voice-mismatch',
  'rate-limit': 'error.rate-limit',
  'no-quota': 'error.no-quota',
  'network-error': 'error.network-error',
  'model-missing': 'error.model-missing',
  'model-host-unreachable': 'error.model-host-unreachable',
  'model-download-failed': 'error.model-download-failed',
  'model-load-failed': 'error.model-load-failed',
  'device-unavailable': 'error.device-unavailable',
  unknown: 'error.unknown',
};

/** The message of any thrown value, for logs and fallback copy. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  // A rejection reason is not necessarily an `Error` — a DOMException is not,
  // and a failed `fetch` rejects with one. Both fields are read: the message is
  // the half that says what happened (`connect ECONNREFUSED`), the name is the
  // half that says what kind (`TimeoutError`), so the message wins and the name
  // fills in when there is none.
  if (typeof error === 'object' && error !== null) {
    const { message, name } = error as { message?: unknown; name?: unknown };
    if (typeof message === 'string' && message.length > 0) return message;
    if (typeof name === 'string') return name;
  }
  return String(error);
}

/**
 * What went wrong, in a form that can be put into words later.
 *
 * A key and its parameters rather than a sentence: this module is bundled into
 * the service worker, which has no language, and a caller with a translator can
 * always turn one of these into the other.
 */
export interface ProviderErrorSummary {
  readonly key: MessageKey;
  readonly params?: MessageParams;
  /**
   * The provider's own message, untranslated. It is remote copy, so it stays in
   * whatever language the service wrote it in — and it is usually the
   * actionable half (`model not activated`, `bad gateway URL`).
   */
  readonly detail?: string;
}

/**
 * Read a thrown value as the line the settings panel should show.
 *
 * A cancellation is reported as such, because a superseded request is not a
 * failure the user can act on.
 */
export function providerErrorSummary(error: unknown): ProviderErrorSummary {
  if (isAbortError(error)) return { key: 'error.cancelled' };

  if (isProviderError(error)) {
    const key = CODE_KEYS[error.code];
    const detail = error.message.trim();
    // Whether the detail is worth showing cannot be decided here: it is dropped
    // when it repeats our own line, and only a translator knows what that says.
    return detail.length > 0 ? { key, detail } : { key };
  }

  return { key: 'error.unexpected', params: { detail: errorMessage(error) } };
}

/**
 * One line for the settings panel: the code's explanation, then the provider's
 * own message when it adds something.
 *
 * Never includes `details`: those can hold a whole response body, and echoing
 * it in the panel would be noise at best.
 */
export function formatProviderError(summary: ProviderErrorSummary, t: Translator): string {
  const text = t(summary.key, summary.params);
  const detail = summary.detail?.trim() ?? '';
  return detail.length > 0 && detail !== text ? `${text} (${detail})` : text;
}

/**
 * Map an HTTP status onto a unified code.
 *
 * This is only the default: several services report "not activated" as a 403
 * or a 400 with a specific body code, so adapters inspect their own payload
 * first and call this as the fallback.
 */
export function errorFromStatus(status: number, message: string, details?: unknown): ProviderError {
  if (status === 401 || status === 403) {
    return new ProviderError('invalid-key', message, details);
  }
  if (status === 402) {
    return new ProviderError('no-quota', message, details);
  }
  if (status === 429) {
    return new ProviderError('rate-limit', message, details);
  }
  if (status >= 500) {
    return new ProviderError('service-unavailable', message, details);
  }
  // 400 / 404 and anything else: a bad request or a misconfigured base URL.
  // Adapters that know their own error vocabulary refine this.
  return new ProviderError('unknown', message, details);
}

/**
 * Pull a human-readable message out of a provider's error body.
 *
 * Providers answer with JSON in several shapes (`message`, `error.message`,
 * `msg`, `Message`) and occasionally with plain text or HTML, so this degrades
 * to a truncated raw body rather than throwing.
 */
export function messageFromBody(body: string, fallback: string): string {
  const trimmed = body.trim();
  if (trimmed.length === 0) return fallback;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const nested = record.error;
      if (nested && typeof nested === 'object') {
        const nestedMessage = (nested as Record<string, unknown>).message;
        if (typeof nestedMessage === 'string' && nestedMessage.length > 0) return nestedMessage;
      }
      for (const key of ['message', 'msg', 'Message', 'error_msg', 'detail']) {
        const value = record[key];
        if (typeof value === 'string' && value.length > 0) return value;
      }
    }
  } catch {
    // Not JSON — fall through to the raw body.
  }

  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

/**
 * How one service's error body is read.
 *
 * The vocabulary is the adapter's own; this is the little it has to say for
 * `mapHttpError` to do the rest — read the message, record the body in
 * `details`, and fall back to the HTTP status for a code we do not know.
 */
export interface HttpErrorMapping<Code extends string | number> {
  /** Read the service's own error code from the body, if it sent one. */
  readCode: (body: string) => Code | undefined;
  /** Map that code onto a unified one, or `undefined` when it is unknown. */
  mapCode: (code: Code) => ProviderErrorCode | undefined;
  /**
   * Read the message from a body whose shape is service-specific.
   *
   * Defaults to `messageFromBody`, which covers the common `message` /
   * `error.message` shapes.
   */
  readMessage?: (body: string) => string | undefined;
}

/**
 * How much of a provider's error body `details` keeps.
 *
 * Enough to recognize the gateway and its request id, not enough to turn a
 * logged error into a copy of a page (or of a request echo carrying keys).
 */
const MAX_DETAIL_BODY = 2_048;

/**
 * The field names whose value must never reach a log.
 *
 * `authorization` covers the `Authorization` header; the rest are the shapes an
 * OpenAI-compatible gateway and a cloud TTS console use for their keys.
 */
const SECRET_NAME =
  '(?:authorization|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|token|secret|password)';

/** A JSON member (`"api_key": "…"`): the value goes, the structure stays. */
const SECRET_MEMBER = new RegExp(
  String.raw`("${SECRET_NAME}"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,\s}]+)`,
  'gi'
);

/** A header line (`X-Api-Key: …`), where the value runs to the end of the line. */
const SECRET_HEADER = new RegExp(
  String.raw`^(\s*(?:[A-Za-z0-9]+-)?${SECRET_NAME}\s*:\s*).*$`,
  'gim'
);

/** A form or query field (`api_key=…`). */
const SECRET_FIELD = new RegExp(String.raw`(\b${SECRET_NAME}=)[^&\s,;]+`, 'gi');

/** An auth scheme and its credential, in prose as well as in a header value. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

/**
 * An error body with credentials removed and an over-long tail dropped.
 *
 * `details` is attached to every `ProviderError` and ends up in `console.error`
 * output (the model and provider panels log the error object), where a gateway
 * that echoes the request would also echo its `Authorization` header. The
 * rest — status, service code, message, request id — is what triage needs.
 */
function redactErrorBody(body: string): string {
  const redacted = body
    .replace(SECRET_MEMBER, '$1"[redacted]"')
    .replace(SECRET_HEADER, '$1[redacted]')
    .replace(SECRET_FIELD, '$1[redacted]')
    .replace(AUTH_SCHEME, '$1 [redacted]');
  return redacted.length > MAX_DETAIL_BODY
    ? `${redacted.slice(0, MAX_DETAIL_BODY - 1)}…`
    : redacted;
}

/**
 * Map a non-2xx response onto a `ProviderError`.
 *
 * The service's own code wins over the HTTP status: several services report
 * "not activated" as a 400 or 403 that only the body code can tell apart from
 * a rejected key. An absent or unrecognized code falls back to
 * `errorFromStatus`.
 */
export function mapHttpError<Code extends string | number>(
  status: number,
  body: string,
  mapping: HttpErrorMapping<Code>
): ProviderError {
  const read = mapping.readMessage?.(body) ?? messageFromBody(body, `HTTP ${status}`);
  // The message is shown in the panel and logged with the error, so a body that
  // was echoed back verbatim must not carry a key through either path.
  const message = redactErrorBody(read);
  const code = mapping.readCode(body);
  const details = { status, code, body: redactErrorBody(body) };

  const mapped = code === undefined ? undefined : mapping.mapCode(code);
  if (mapped) return new ProviderError(mapped, message, details);

  return errorFromStatus(status, message, details);
}

/**
 * Read a response body as text without letting a read failure mask the
 * original error.
 */
export async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
