/**
 * The one place that knows how a model file's URL is spelled.
 *
 * Two callers have to agree on this exactly: the downloader (side panel) and
 * the fetch patch (offscreen worker). If they disagree, the cache key the
 * download wrote is not the key the engine looks up, and the failure looks
 * like "it downloaded 163 MB and then re-downloads them" — a bug that unit
 * tests on either side alone would not see. So neither side builds a URL by
 * hand: they build a *canonical* one here and hand it to `resolveUrl`.
 *
 * Canonical means the key stored in Cache Storage:
 *
 *   https://model-cache.sayloud.invalid/{repo}/resolve/main/{file}
 *
 * `.invalid` is reserved by RFC 2606 and never resolves, which is the point:
 * the key says nothing about where the bytes came from, so switching source
 * (Hugging Face → ModelScope → a company mirror) keeps the cache valid. The
 * revision in a canonical URL is always `main`; only the real URL knows that
 * ModelScope calls that branch `master`.
 *
 * Voices are the exception. `kokoro-js` hardcodes the Hugging Face URL and
 * looks the cache up with that exact string, so *that* is the canonical key —
 * it is not ours to choose.
 */

/**
 * The canonical host, as a Cache Storage key prefix. Never fetched from.
 *
 * Trailing slash included: every builder below is a plain concatenation.
 */
export const CANONICAL_HOST = 'https://model-cache.sayloud.invalid/';

/** Where the real files live when the source is Hugging Face. */
export const HUGGINGFACE_HOST = 'https://huggingface.co/';

/** Where the real files live when the source is ModelScope (note `/models/`). */
export const MODELSCOPE_HOST = 'https://modelscope.cn/models/';

/** The branch each source keeps its files on. */
export const CANONICAL_REVISION = 'main';
export const MODELSCOPE_REVISION = 'master';

/** Where transformers.js keeps the model files it downloads. */
export const TRANSFORMERS_CACHE = 'transformers-cache';

/**
 * Where `kokoro-js` keeps voice files.
 *
 * Named by `kokoro-js` itself, not by us: it opens this bucket by name.
 */
export const KOKORO_VOICES_CACHE = 'kokoro-voices';

/** Where model weights may be fetched from. `auto` picks at runtime. */
export type ModelHostId = 'auto' | 'huggingface' | 'modelscope' | 'custom';

/** Every `ModelHostId`, in the order the UI offers them. */
export const MODEL_HOSTS: readonly ModelHostId[] = ['auto', 'huggingface', 'modelscope', 'custom'];

/** A host that can be turned into a URL; `auto` cannot, it has to be resolved. */
export type ConcreteModelHost = Exclude<ModelHostId, 'auto'>;

/** A resolved download source. */
export interface ModelSource {
  readonly host: ConcreteModelHost;
  /** Required when `host` is `custom`; ignored otherwise. */
  readonly customHostUrl?: string;
  /** `custom` only — a mirror may serve any branch. Defaults to `main`. */
  readonly revision?: string;
}

/**
 * True for a URL a custom mirror can be fetched from: absolute, `http` or
 * `https`, with no credentials, query or fragment.
 *
 * `http` is allowed on purpose. A self-hosted mirror is often a local server
 * (`http://localhost:8080`) or a box on the LAN with no certificate, and
 * refusing it would leave those users no way to point the download at it. The
 * scheme check still keeps `file:`, `data:` and relative paths out of `fetch`.
 *
 * A mirror URL is a *base* that `/repo/resolve/rev/file` is appended to, so a
 * query or fragment would swallow the path that follows it. Credentials are
 * refused for the same reason they are refused in provider URLs: they would be
 * sent on every request and copied into whatever logs the request.
 */
export function isMirrorUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }

  return url.username === '' && url.password === '' && url.search === '' && url.hash === '';
}

/**
 * True for a branch name a mirror URL may carry.
 *
 * The revision is one path segment spliced into that URL, so it may not hold a
 * separator (a backslash is one to the URL parser) and may not be a `.`/`..`
 * segment that would change the path. An empty value is safe: it means
 * `main`.
 */
function isSafeRevision(revision: string): boolean {
  const trimmed = revision.trim();
  return (
    trimmed !== '.' && !trimmed.includes('..') && !trimmed.includes('/') && !trimmed.includes('\\')
  );
}

/**
 * True for a path that stays inside the directory it names.
 *
 * A voice file path is spliced into a cache key and a URL, and the voice id it
 * is built from arrives from storage or another extension context, so `../`
 * must not be able to walk out of `voices/` and read or fetch a file beside
 * it. A backslash is a slash to the URL parser, and an empty segment comes
 * from `//`; both are refused for the same reason.
 */
function isInsideRepo(path: string): boolean {
  return (
    !path.includes('\\') &&
    // A leading `/` shows up here as an empty first segment.
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/**
 * True for a well-formed source, at either boundary it can cross.
 *
 * A source is not trusted just because it has the right field names: it can
 * arrive from another extension context, and a `custom` source is handed
 * straight to `fetch`. So `custom` requires a mirror URL (`isMirrorUrl`) and a
 * `revision` that is absent or a safe branch name (one path segment that
 * cannot walk out of it). Checked in one place because the
 * worker and the offscreen document both accept it, and a source one of them
 * accepts and the other refuses fails in the direction that is hardest to see:
 * a message that is sent, delivered, and silently ignored.
 */
export function isModelSource(value: unknown): value is ModelSource {
  if (typeof value !== 'object' || value === null) return false;
  const { host, customHostUrl, revision } = value as Record<string, unknown>;
  if (host === 'huggingface' || host === 'modelscope') return true;
  if (host !== 'custom') return false;
  return (
    isMirrorUrl(customHostUrl) &&
    (revision === undefined || (typeof revision === 'string' && isSafeRevision(revision)))
  );
}

/** The pieces of a canonical URL, once split apart. */
interface ParsedModelUrl {
  readonly repo: string;
  readonly revision: string;
  readonly file: string;
}

/** The canonical URL of one file in a model repository. */
export function canonicalModelUrl(repo: string, file: string): string {
  return `${CANONICAL_HOST}${repo}/resolve/${CANONICAL_REVISION}/${file}`;
}

/**
 * The canonical (and cached) URL of one voice file.
 *
 * This is the string `kokoro-js` builds for itself, which is why the key has
 * to stay a Hugging Face URL even when the bytes came from ModelScope: the
 * library looks up the cache before it ever calls `fetch`, and a miss there is
 * a request to Hugging Face.
 *
 * Takes the path rather than the voice id so the caller uses the model's own
 * `voiceFile` template; for Kokoro that path is `voices/{id}.bin`.
 */
export function canonicalVoiceUrl(repo: string, voiceFile: string): string {
  if (!isInsideRepo(voiceFile)) {
    throw new Error(`an unsafe voice file path: ${JSON.stringify(voiceFile)}`);
  }
  return `${HUGGINGFACE_HOST}${repo}/resolve/${CANONICAL_REVISION}/${voiceFile}`;
}

/** The canonical key prefix every voice of `repo` shares. */
export function voiceUrlPrefix(repo: string): string {
  return `${HUGGINGFACE_HOST}${repo}/resolve/${CANONICAL_REVISION}/voices/`;
}

/** True for a URL this module builds as a cache key. */
export function isCanonicalModelUrl(url: string): boolean {
  return parseFrom(CANONICAL_HOST, url) !== null;
}

/**
 * True for a voice URL, ours or Hugging Face's — they are the same string.
 *
 * Deliberately narrow: only `voices/*.bin`, so a stray Hugging Face URL for
 * anything else is left alone by the fetch patch.
 */
export function isVoiceUrl(url: string): boolean {
  const parsed = parseFrom(HUGGINGFACE_HOST, url);
  if (!parsed) return false;
  return parsed.file.startsWith('voices/') && parsed.file.endsWith('.bin');
}

/** True when a URL is one of ours and therefore has to be rewritten. */
export function isOurs(url: string): boolean {
  return isCanonicalModelUrl(url) || isVoiceUrl(url);
}

/**
 * Rewrite a canonical URL into the real one for `source`.
 *
 * Only URLs this module considers ours are rewritten — the canonical model
 * keys it builds, and voice URLs (which are Hugging Face URLs because
 * `kokoro-js` chose that spelling). Anything else is returned unchanged, so a
 * caller can pass every request through here, which is what the fetch patch
 * does.
 *
 * The `isOurs` guard is what keeps that promise. Without it a Hugging Face URL
 * belonging to somebody else — any other model, any other library — would be
 * rewritten to the selected mirror, which is both wrong and very hard to see.
 */
export function resolveUrl(url: string, source: ModelSource): string {
  if (!isOurs(url)) return url;

  const parsed = parseFrom(CANONICAL_HOST, url) ?? parseFrom(HUGGINGFACE_HOST, url);
  if (!parsed) return url;

  switch (source.host) {
    case 'huggingface':
      return `${HUGGINGFACE_HOST}${parsed.repo}/resolve/${CANONICAL_REVISION}/${parsed.file}`;
    case 'modelscope':
      return `${MODELSCOPE_HOST}${parsed.repo}/resolve/${MODELSCOPE_REVISION}/${parsed.file}`;
    case 'custom':
      return `${customBase(source)}/${parsed.repo}/resolve/${customRevision(source)}/${parsed.file}`;
  }
}

/** The base of a custom mirror, without a trailing slash. */
export function customBase(source: ModelSource): string {
  const base = source.customHostUrl?.trim().replace(/\/+$/, '') ?? '';
  if (base === '') throw new Error('a custom download source needs a URL');
  return base;
}

/** The branch to ask a custom mirror for. */
export function customRevision(source: ModelSource): string {
  const revision = source.revision?.trim();
  if (!revision || revision === '') return CANONICAL_REVISION;
  if (!isSafeRevision(revision)) {
    throw new Error(`an unsafe download revision: ${JSON.stringify(revision)}`);
  }
  return revision;
}

/**
 * Split `{prefix}{repo}/resolve/{revision}/{file}` apart.
 *
 * Returns null for anything that does not match, including a URL with an empty
 * repo, revision or file, so a malformed key is passed through rather than
 * rewritten into a nonsense URL.
 */
function parseFrom(prefix: string, url: string): ParsedModelUrl | null {
  if (!url.startsWith(prefix)) return null;

  const rest = url.slice(prefix.length);
  const marker = '/resolve/';
  const at = rest.indexOf(marker);
  if (at <= 0) return null;

  const repo = rest.slice(0, at);
  const tail = rest.slice(at + marker.length);
  const slash = tail.indexOf('/');
  if (slash <= 0) return null;

  const revision = tail.slice(0, slash);
  const file = tail.slice(slash + 1);
  if (revision === '' || file === '') return null;

  return { repo, revision, file };
}
