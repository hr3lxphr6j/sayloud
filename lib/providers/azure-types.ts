/**
 * The contract between the Azure adapter and the SDK binding.
 *
 * Azure is bound through the Speech SDK, which is 400 KB and may only be
 * imported at synthesis time in the offscreen document (see `azure.ts`). The
 * adapter and the binding both load, so everything they must agree on lives
 * here, in a module that imports neither of them: the shape of the seam, the
 * output-format vocabulary, and the mapping from the SDK's cancellation codes
 * onto SayLoud's own error codes.
 *
 * This module exists because it used to all live in `azure.ts`, which imports
 * the binding — dynamically, but `azure-sdk.ts` imported back for these
 * declarations, so the two formed a cycle.
 */
import { ProviderError, type ProviderErrorCode } from './errors';
import type { Voice } from './types';

/**
 * Output formats SayLoud offers.
 *
 * Deliberately a small, friendly vocabulary rather than the SDK's enum names,
 * which are an implementation detail of the binding layer. The binding owns the
 * translation (`azure-sdk.ts`), the adapter owns the MIME type each one
 * produces.
 */
export type AzureOutputFormat =
  | 'mp3_24khz_48k'
  | 'mp3_16khz_32k'
  | 'wav_24khz_16bit'
  | 'ogg_16khz_opus';

/** One `WordBoundary` event, converted out of the SDK's units. */
export interface AzureWordBoundary {
  /** Offset into the text passed to `speak()`. */
  textOffset: number;
  /** Offset from the start of the audio. */
  audioOffsetMs: number;
  durationMs: number;
}

export interface AzureSpeakResult {
  audio: ArrayBuffer;
  /** 0 when the SDK reports no duration. */
  durationMs: number;
}

/** What `AzureProvider` needs from the SDK, per request. */
export interface AzureSynthesizer {
  speak(
    text: string,
    onWordBoundary: (boundary: AzureWordBoundary) => void,
    signal: AbortSignal
  ): Promise<AzureSpeakResult>;
  listVoices(locale: string | undefined, signal: AbortSignal): Promise<Voice[]>;
  /** Releases the WebSocket. Safe to call more than once. */
  close(): void;
}

export interface AzureSynthesizerOptions {
  subscriptionKey: string;
  region: string;
  /** Only needed for synthesis; voice listing and key validation omit it. */
  voiceName?: string;
  outputFormat: AzureOutputFormat;
  /** BCP-47 hint; the SDK infers the language from the voice name when omitted. */
  lang?: string;
}

/** The seam: everything `AzureProvider` uses from the Speech SDK. */
export interface AzureSpeechSdk {
  createSynthesizer(options: AzureSynthesizerOptions): Promise<AzureSynthesizer>;
}

export type AzureSdkFactory = () => Promise<AzureSpeechSdk>;

/**
 * The SDK's `CancellationErrorCode` values.
 *
 * Mirrored as plain numbers so neither module imports the SDK for them.
 */
export const AZURE_CANCELLATION_CODES = {
  noError: 0,
  authenticationFailure: 1,
  badRequestParameters: 2,
  tooManyRequests: 3,
  connectionFailure: 4,
  serviceTimeout: 5,
  serviceError: 6,
  runtimeError: 7,
  /** Documented as "quota overrun on existing key". */
  forbidden: 8,
} as const;

const CODE_TO_ERROR: Record<number, ProviderErrorCode> = {
  [AZURE_CANCELLATION_CODES.authenticationFailure]: 'invalid-key',
  [AZURE_CANCELLATION_CODES.tooManyRequests]: 'rate-limit',
  [AZURE_CANCELLATION_CODES.connectionFailure]: 'network-error',
  [AZURE_CANCELLATION_CODES.serviceTimeout]: 'service-unavailable',
  [AZURE_CANCELLATION_CODES.serviceError]: 'service-unavailable',
  [AZURE_CANCELLATION_CODES.forbidden]: 'no-quota',
  [AZURE_CANCELLATION_CODES.badRequestParameters]: 'unknown',
  [AZURE_CANCELLATION_CODES.runtimeError]: 'unknown',
};

/**
 * Map an SDK cancellation code to a unified one.
 *
 * `details` carries only the code and message: the SDK's error details can
 * echo the request URL, which contains the subscription key.
 */
export function mapCancellationError(code: number | undefined, message: string): ProviderError {
  const mapped = code === undefined ? undefined : CODE_TO_ERROR[code];
  return new ProviderError(mapped ?? 'unknown', message, { code });
}
