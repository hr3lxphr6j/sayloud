/**
 * Azure Speech adapter.
 *
 * Azure is the odd one out: it has no HTTP TTS endpoint in this design, only
 * the Speech SDK, which opens a WebSocket and streams `WordBoundary` events
 * while it synthesizes. Those events carry a character offset and an audio
 * offset, which is exactly the `offset` timing format — so Azure gives word
 * level highlight with no text matching involved.
 *
 * The SDK itself lives behind the `AzureSpeechSdk` seam defined here and is
 * implemented in `azure-sdk.ts`, which is reachable only through a dynamic
 * `import()`. Two reasons:
 *
 * 1. The SDK is ~400KB and must never reach the content script, so
 *    it may only be loaded in the offscreen document, at synthesis time.
 * 2. Unit tests inject a fake SDK and never load the real one, which is what
 *    makes this provider testable at all — the alternative was compile-only
 *    coverage with everything deferred to E2E.
 *
 * The subscription key is appended to the WebSocket URL by the SDK. Nothing
 * here logs or includes that URL in an error: a leaked query string would leak
 * the key, so errors carry only the SDK's own code and message — and that
 * message is scrubbed of the key in `azure-sdk.ts`, because the SDK hands it
 * back with the request URL still in it.
 */

import { alignTimings } from './align-timings';
import type {
  AzureOutputFormat,
  AzureSdkFactory,
  AzureSpeechSdk,
  AzureSynthesizer,
  AzureWordBoundary,
} from './azure-types';
import { errorMessage, isProviderError, ProviderError } from './errors';
import type {
  Provider,
  ProviderCapabilities,
  ProviderConfig,
  SynthesisResult,
  SynthesizeRequest,
  Voice,
  WordTiming,
} from './types';
import { requireConfig } from './types';

/**
 * The adapter's vocabulary, re-exported from the module the binding can reach.
 *
 * `azure.ts` stays the one name a caller has to know (the provider, the
 * formats, the cancel codes); the declarations themselves live in
 * `azure-types.ts`, which both this module and the SDK binding import — and
 * which neither of them would be able to import from here without the two
 * becoming a cycle.
 */
export type {
  AzureOutputFormat,
  AzureSdkFactory,
  AzureSpeakResult,
  AzureSpeechSdk,
  AzureSynthesizer,
  AzureSynthesizerOptions,
  AzureWordBoundary,
} from './azure-types';
/** The cancel codes, and their mapping onto ours. */
export { AZURE_CANCELLATION_CODES, mapCancellationError } from './azure-types';

/** The format used when a stored config names one this build does not know. */
export const DEFAULT_OUTPUT_FORMAT: AzureOutputFormat = 'mp3_24khz_48k';

const MIME_BY_FORMAT: Record<AzureOutputFormat, string> = {
  mp3_24khz_48k: 'audio/mpeg',
  mp3_16khz_32k: 'audio/mpeg',
  wav_24khz_16bit: 'audio/wav',
  ogg_16khz_opus: 'audio/ogg',
};

/** True when `value` is one of the formats this adapter understands. */
export function isAzureOutputFormat(value: string): value is AzureOutputFormat {
  return value in MIME_BY_FORMAT;
}

/**
 * The cancel codes the binding maps onto our error codes live in
 * `azure-types.ts`, together with the seam's own types: the binding needs them
 * too, and the re-exports above keep the vocabulary under this module's name.
 */

/**
 * Load the real SDK.
 *
 * The dynamic specifier keeps the SDK in its own chunk: nothing that merely
 * imports this module pays for it.
 */
async function loadAzureSpeechSdk(): Promise<AzureSpeechSdk> {
  const module = await import('./azure-sdk');
  return module.createAzureSpeechSdk();
}

/** assumed: the per-request character cap. */
const MAX_CHARS = 5000;

const CONCURRENCY = 2;

export class AzureProvider implements Provider {
  readonly id = 'azure' as const;
  readonly name = 'Azure Speech';

  constructor(private readonly loadSdk: AzureSdkFactory = loadAzureSpeechSdk) {}

  capabilities(config: ProviderConfig): ProviderCapabilities {
    requireConfig(config, 'azure');

    return {
      // The SDK always reports WordBoundary events when they are requested.
      timings: 'exact',
      maxChars: MAX_CHARS,
      concurrency: CONCURRENCY,
    };
  }

  /**
   * Verify the key and region against the voices endpoint.
   *
   * This costs no synthesis quota, and unlike a probe synthesis it fails
   * cleanly for a wrong region rather than a wrong voice.
   */
  async validate(config: ProviderConfig, signal: AbortSignal): Promise<void> {
    const { synthesizer } = await this.open(config);
    try {
      await synthesizer.listVoices(requireConfig(config, 'azure').lang, signal);
    } finally {
      synthesizer.close();
    }
  }

  async listVoices(config: ProviderConfig, signal: AbortSignal): Promise<Voice[]> {
    const { synthesizer } = await this.open(config);
    try {
      return await synthesizer.listVoices(requireConfig(config, 'azure').lang, signal);
    } finally {
      synthesizer.close();
    }
  }

  async synthesize(request: SynthesizeRequest, config: ProviderConfig): Promise<SynthesisResult> {
    if (!request.voiceId) {
      throw new ProviderError('unknown', 'Azure requires a voice id');
    }

    const { synthesizer, outputFormat } = await this.open(config, request.voiceId);

    try {
      const boundaries: AzureWordBoundary[] = [];
      const result = await synthesizer.speak(
        request.text,
        (boundary) => boundaries.push(boundary),
        request.signal
      );

      const durationMs = result.durationMs > 0 ? result.durationMs : lastBoundaryEnd(boundaries);

      return {
        audio: result.audio,
        mime: MIME_BY_FORMAT[outputFormat],
        durationMs,
        timings: resolveTimings(request.text, boundaries, durationMs),
      };
    } finally {
      // Every call opens a WebSocket, and a leaked one is a memory leak, so
      // the synthesizer is always released.
      synthesizer.close();
    }
  }

  /**
   * Open a synthesizer for a config.
   *
   * `voiceName` is only meaningful for synthesis; voice listing and key
   * validation open a synthesizer without one.
   */
  private async open(
    config: ProviderConfig,
    voiceName?: string
  ): Promise<{ synthesizer: AzureSynthesizer; outputFormat: AzureOutputFormat }> {
    const azure = requireConfig(config, 'azure');
    const outputFormat = resolveOutputFormat(azure.outputFormat);

    let sdk: AzureSpeechSdk;
    try {
      sdk = await this.loadSdk();
    } catch (error) {
      // A failed chunk load is the user-visible failure mode of lazy loading,
      // so it is reported as a provider problem rather than a raw throw.
      if (isProviderError(error)) throw error;
      throw new ProviderError(
        'service-unavailable',
        `Azure Speech SDK could not be loaded: ${errorMessage(error)}`,
        error
      );
    }

    return {
      outputFormat,
      synthesizer: await sdk.createSynthesizer({
        subscriptionKey: azure.subscriptionKey,
        region: azure.region,
        outputFormat,
        ...(voiceName ? { voiceName } : {}),
        ...(azure.lang ? { lang: azure.lang } : {}),
      }),
    };
  }
}

/** Narrow a config value, falling back to the default for an unknown format. */
function resolveOutputFormat(value: string | undefined): AzureOutputFormat {
  return value !== undefined && isAzureOutputFormat(value) ? value : DEFAULT_OUTPUT_FORMAT;
}

/**
 * Align the boundary events.
 *
 * Azure reports a character offset and an audio offset per word, so the marks
 * map straight onto the sentence — no text matching, and no chance of a
 * normalized-text mismatch.
 */
function resolveTimings(
  sentenceText: string,
  boundaries: AzureWordBoundary[],
  durationMs: number
): WordTiming[] | undefined {
  if (boundaries.length === 0 || durationMs <= 0) return undefined;

  const marks = boundaries.map((boundary) => ({
    charIndex: boundary.textOffset,
    timeMs: boundary.audioOffsetMs,
  }));

  return alignTimings(sentenceText, { kind: 'offset', marks }, durationMs);
}

/** End of the last boundary, used when the SDK reports no duration. */
function lastBoundaryEnd(boundaries: AzureWordBoundary[]): number {
  let last = 0;
  for (const boundary of boundaries) {
    const end = boundary.audioOffsetMs + boundary.durationMs;
    if (end > last) last = end;
  }
  return last;
}
