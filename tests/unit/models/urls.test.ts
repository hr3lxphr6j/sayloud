import { describe, expect, it } from 'vitest';
import {
  CANONICAL_HOST,
  canonicalModelUrl,
  canonicalVoiceUrl,
  customBase,
  customRevision,
  HUGGINGFACE_HOST,
  isCanonicalModelUrl,
  isMirrorUrl,
  isModelSource,
  isOurs,
  isVoiceUrl,
  KOKORO_VOICES_CACHE,
  MODEL_HOSTS,
  MODELSCOPE_HOST,
  resolveUrl,
  TRANSFORMERS_CACHE,
  voiceUrlPrefix,
} from '~/lib/models/urls';

const REPO = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const FILE = 'onnx/model_quantized.onnx';
const CANONICAL = `https://model-cache.sayloud.invalid/${REPO}/resolve/main/${FILE}`;

describe('isMirrorUrl', () => {
  it('accepts an absolute http(s) base', () => {
    expect(isMirrorUrl('https://mirror.test/models')).toBe(true);
    expect(isMirrorUrl('http://localhost:8080')).toBe(true);
  });

  it('refuses credentials, a query or a fragment', () => {
    // The mirror URL is a base `/repo/resolve/rev/file` is appended to, and
    // credentials would go out with every download.
    expect(isMirrorUrl('https://user:pass@mirror.test')).toBe(false);
    expect(isMirrorUrl('https://user@mirror.test')).toBe(false);
    expect(isMirrorUrl('https://mirror.test/m?token=1')).toBe(false);
    expect(isMirrorUrl('https://mirror.test/m#top')).toBe(false);
  });
});

describe('canonical URLs', () => {
  it('builds a model URL on a host that can never resolve', () => {
    expect(canonicalModelUrl(REPO, FILE)).toBe(CANONICAL);
    expect(CANONICAL_HOST).toBe('https://model-cache.sayloud.invalid/');
  });

  it('always says `main`, whatever the real source calls its branch', () => {
    expect(canonicalModelUrl(REPO, 'config.json')).toContain('/resolve/main/');
  });

  it('builds the voice URL kokoro-js hardcodes for itself', () => {
    // The exact string, because the library looks the cache up by it.
    expect(canonicalVoiceUrl(REPO, 'voices/af_heart.bin')).toBe(
      'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin'
    );
    expect(voiceUrlPrefix(REPO)).toBe(
      'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/'
    );
  });

  it('refuses a voice file path that would leave the voices directory', () => {
    // The voice id the path is built from arrives from storage and from other
    // extension contexts, so `..` must not be able to read a file beside it.
    for (const path of [
      'voices/../../model.onnx',
      'voices/../af_heart.bin',
      'voices\\..\\af_heart.bin',
      '/etc/passwd',
      'voices//af_heart.bin',
    ]) {
      expect(() => canonicalVoiceUrl(REPO, path)).toThrow(/unsafe voice file path/);
    }
  });

  it('names the two buckets the way their owners do', () => {
    expect(TRANSFORMERS_CACHE).toBe('transformers-cache');
    expect(KOKORO_VOICES_CACHE).toBe('kokoro-voices');
  });
});

describe('resolveUrl', () => {
  it('resolves to Hugging Face on `main`', () => {
    expect(resolveUrl(CANONICAL, { host: 'huggingface' })).toBe(
      `https://huggingface.co/${REPO}/resolve/main/${FILE}`
    );
  });

  it('resolves to ModelScope on `master`', () => {
    expect(resolveUrl(CANONICAL, { host: 'modelscope' })).toBe(
      `https://modelscope.cn/models/${REPO}/resolve/master/${FILE}`
    );
  });

  it('resolves to a custom mirror, defaulting to `main`', () => {
    expect(resolveUrl(CANONICAL, { host: 'custom', customHostUrl: 'https://mirror.test/m' })).toBe(
      `https://mirror.test/m/${REPO}/resolve/main/${FILE}`
    );
  });

  it('uses a custom mirror revision when one is given', () => {
    expect(
      resolveUrl(CANONICAL, {
        host: 'custom',
        customHostUrl: 'https://mirror.test/m',
        revision: 'v2',
      })
    ).toBe(`https://mirror.test/m/${REPO}/resolve/v2/${FILE}`);
  });

  it('tolerates a trailing slash on the custom base', () => {
    expect(
      resolveUrl(CANONICAL, { host: 'custom', customHostUrl: 'https://mirror.test/m/' })
    ).toContain('https://mirror.test/m/onnx-community/');
  });

  it('refuses to build a custom URL with no mirror', () => {
    expect(() => resolveUrl(CANONICAL, { host: 'custom' })).toThrow(/needs a URL/);
    expect(() => customBase({ host: 'custom', customHostUrl: '   ' })).toThrow(/needs a URL/);
  });

  it('refuses a revision that would leave its path segment', () => {
    // The revision is spliced into the mirror URL as one segment.
    for (const revision of ['../x', 'a/b', 'a\\b', '..', '.']) {
      expect(() =>
        resolveUrl(CANONICAL, {
          host: 'custom',
          customHostUrl: 'https://mirror.test/m',
          revision,
        })
      ).toThrow(/unsafe download revision/);
    }
  });

  it('defaults a blank revision to `main`', () => {
    const source = { host: 'custom', customHostUrl: 'https://mirror.test/m' } as const;
    expect(customRevision(source)).toBe('main');
    expect(customRevision({ ...source, revision: '   ' })).toBe('main');
  });

  it('rewrites the voice URL to ModelScope, keeping the file path', () => {
    const voice = canonicalVoiceUrl(REPO, 'voices/af_heart.bin');
    expect(resolveUrl(voice, { host: 'modelscope' })).toBe(
      'https://modelscope.cn/models/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/master/voices/af_heart.bin'
    );
  });

  it('leaves the voice URL alone on Hugging Face, where it already points', () => {
    const voice = canonicalVoiceUrl(REPO, 'voices/af_heart.bin');
    expect(resolveUrl(voice, { host: 'huggingface' })).toBe(voice);
  });

  it('is idempotent: a URL a previous pass produced is not rewritten again', () => {
    // The fetch patch may see a URL an earlier pass produced, so resolving the
    // result again has to be a no-op rather than inventing a second prefix.
    for (const host of ['huggingface', 'modelscope'] as const) {
      const once = resolveUrl(CANONICAL, { host });
      expect(resolveUrl(once, { host })).toBe(once);
    }
  });

  it('does not re-point an already resolved URL at a different mirror', () => {
    // Deliberate: the source is decided once, by the caller, from the saved
    // setting. Re-resolving a real Hugging Face URL to ModelScope would mean
    // treating *any* Hugging Face URL as ours — which is how a request
    // belonging to another project would silently get hijacked to the mirror.
    const viaHuggingFace = resolveUrl(CANONICAL, { host: 'huggingface' });
    expect(resolveUrl(viaHuggingFace, { host: 'modelscope' })).toBe(viaHuggingFace);
  });

  it('passes a foreign URL through untouched', () => {
    const foreign = 'https://example.com/some/other/thing.json';
    expect(resolveUrl(foreign, { host: 'modelscope' })).toBe(foreign);
    expect(resolveUrl('', { host: 'modelscope' })).toBe('');

    // A real ModelScope URL is already resolved; rewriting it again would be
    // inventing a second prefix.
    const real = `https://modelscope.cn/models/${REPO}/resolve/master/${FILE}`;
    expect(resolveUrl(real, { host: 'huggingface' })).toBe(real);
  });

  it('passes through a URL that only looks like ours', () => {
    expect(resolveUrl(`${CANONICAL_HOST}${REPO}`, { host: 'modelscope' })).toBe(
      `${CANONICAL_HOST}${REPO}`
    );
    expect(resolveUrl(`${CANONICAL_HOST}${REPO}/resolve/main/`, { host: 'modelscope' })).toBe(
      `${CANONICAL_HOST}${REPO}/resolve/main/`
    );
  });

  it("leaves another project's Hugging Face URL alone", () => {
    // Voice URLs are Hugging Face URLs, so a rewrite has to be able to tell
    // ours from anybody else's: the fetch patch runs every request through
    // here, and hijacking a foreign URL to the mirror would be invisible.
    const foreign = 'https://huggingface.co/someone-else/other-model/resolve/main/weights.bin';
    expect(resolveUrl(foreign, { host: 'modelscope' })).toBe(foreign);
    expect(resolveUrl(foreign, { host: 'huggingface' })).toBe(foreign);
    expect(resolveUrl(foreign, { host: 'custom', customHostUrl: 'https://mirror.test' })).toBe(
      foreign
    );

    // Nor a file of ours that is not a voice: only `voices/*.bin` is ours on
    // that host.
    const oursButNotVoice = `https://huggingface.co/${REPO}/resolve/main/onnx/model.onnx`;
    expect(resolveUrl(oursButNotVoice, { host: 'modelscope' })).toBe(oursButNotVoice);
  });
});

describe('the predicates', () => {
  it('recognises our own keys', () => {
    expect(isCanonicalModelUrl(CANONICAL)).toBe(true);
    expect(isOurs(CANONICAL)).toBe(true);
    expect(isVoiceUrl(canonicalVoiceUrl(REPO, 'voices/af_heart.bin'))).toBe(true);
    expect(isOurs(canonicalVoiceUrl(REPO, 'voices/af_heart.bin'))).toBe(true);
  });

  it('does not claim anything else', () => {
    expect(isCanonicalModelUrl('https://huggingface.co/x/y/resolve/main/z')).toBe(false);
    expect(isVoiceUrl('https://huggingface.co/x/y/resolve/main/z.onnx')).toBe(false);
    // Only voice files, so a stray Hugging Face URL is left alone.
    expect(isVoiceUrl('https://huggingface.co/x/y/resolve/main/model.onnx')).toBe(false);
    expect(isVoiceUrl(`${HUGGINGFACE_HOST}${REPO}/resolve/main/voices/`)).toBe(false);
    expect(isOurs('https://example.com/whatever')).toBe(false);
    expect(isOurs('')).toBe(false);
  });

  it('knows the shape of the host enum the UI offers', () => {
    expect([...MODEL_HOSTS]).toEqual(['auto', 'huggingface', 'modelscope', 'custom']);
    expect(MODELSCOPE_HOST).toBe('https://modelscope.cn/models/');
  });
});

describe('isModelSource', () => {
  it('accepts both mirrors without a custom url', () => {
    expect(isModelSource({ host: 'huggingface' })).toBe(true);
    expect(isModelSource({ host: 'modelscope' })).toBe(true);
  });

  it('accepts a custom source over http or https', () => {
    // A self-hosted mirror is often a local server without a certificate, so
    // http is allowed; other schemes never reach `fetch`. Both protocols use
    // this one rule.
    expect(isModelSource({ host: 'custom', customHostUrl: 'https://mirror.test' })).toBe(true);
    expect(isModelSource({ host: 'custom', customHostUrl: 'http://localhost:8080' })).toBe(true);
    expect(isModelSource({ host: 'custom', customHostUrl: 'file:///models' })).toBe(false);
    expect(isModelSource({ host: 'custom', customHostUrl: 'http://' })).toBe(false);
    expect(isModelSource({ host: 'custom' })).toBe(false);
    expect(isModelSource({ host: 'custom', customHostUrl: 7 })).toBe(false);
  });

  it('accepts a revision only when it is a safe branch name', () => {
    expect(
      isModelSource({ host: 'custom', customHostUrl: 'https://mirror.test', revision: 'dev' })
    ).toBe(true);
    expect(
      isModelSource({ host: 'custom', customHostUrl: 'https://mirror.test', revision: undefined })
    ).toBe(true);
    expect(
      isModelSource({ host: 'custom', customHostUrl: 'https://mirror.test', revision: 1 })
    ).toBe(false);

    // A separator or a `..` would change which file the mirror URL names.
    for (const revision of ['../main', 'a/b', 'a\\b', '..', '.']) {
      expect(
        isModelSource({ host: 'custom', customHostUrl: 'https://mirror.test', revision })
      ).toBe(false);
    }
  });

  it('refuses an unknown host or a value that is not an object', () => {
    expect(isModelSource({ host: 'auto' })).toBe(false);
    expect(isModelSource({ host: 'elsewhere' })).toBe(false);
    expect(isModelSource(null)).toBe(false);
    expect(isModelSource('huggingface')).toBe(false);
  });
});
