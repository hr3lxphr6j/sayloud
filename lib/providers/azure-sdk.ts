/**
 * The concrete Azure Speech SDK binding.
 *
 * This module is reachable only through the dynamic `import()` in `azure.ts`,
 * so the SDK (~400KB) is code-split into its own chunk and never reaches the
 * content script. `azure.ts` owns the provider and `azure-types.ts` owns the
 * seam and the error vocabulary; this file owns the translation to and from the
 * SDK's types.
 *
 * Nothing here imports `./azure`: the declarations both sides share, the cancel
 * codes included, are in `./azure-types`, which is what keeps the two modules
 * from forming a cycle.
 */
import {
  AudioConfig,
  CancellationDetails,
  PropertyId,
  PushAudioOutputStreamCallback,
  ResultReason,
  SpeechConfig,
  SpeechSynthesisBoundaryType,
  SpeechSynthesisOutputFormat,
  SpeechSynthesizer,
  SynthesisVoiceGender,
} from 'microsoft-cognitiveservices-speech-sdk';
import type {
  AzureOutputFormat,
  AzureSpeakResult,
  AzureSpeechSdk,
  AzureSynthesizer,
  AzureSynthesizerOptions,
  AzureWordBoundary,
} from './azure-types';
import { mapCancellationError } from './azure-types';
import { abortError } from './errors';
import type { Voice } from './types';

/**
 * Our format vocabulary, mapped onto the SDK's enum.
 *
 * An explicit table rather than a name transform: the SDK's identifiers
 * (`Audio24Khz48KBitRateMonoMp3`) do not round-trip from ours.
 */
const OUTPUT_FORMATS: Record<AzureOutputFormat, SpeechSynthesisOutputFormat> = {
  mp3_24khz_48k: SpeechSynthesisOutputFormat.Audio24Khz48KBitRateMonoMp3,
  mp3_16khz_32k: SpeechSynthesisOutputFormat.Audio16Khz32KBitRateMonoMp3,
  wav_24khz_16bit: SpeechSynthesisOutputFormat.Riff24Khz16BitMonoPcm,
  ogg_16khz_opus: SpeechSynthesisOutputFormat.Ogg16Khz16BitMonoOpus,
};

/** The SDK measures audio positions in 100-nanosecond ticks. */
const TICKS_PER_MS = 10_000;

/** What a redacted secret is replaced with. */
const REDACTED = '***';

/**
 * Strip the subscription key out of a string the SDK produced.
 *
 * `azure.ts` promises that no key reaches an error message, and the SDK's
 * `errorDetails` is the one place that could break the promise: it is the raw
 * response text, and a failed WebSocket handshake echoes the request URL, which
 * carries the key in `Ocp-Apim-Subscription-Key`. Both that parameter and an
 * `Authorization` header are scrubbed whether or not their value is the key we
 * were configured with — the string is not ours to reason about.
 *
 * Exported for the test that pins the substitution; nothing else should need it.
 */
export function redactSubscriptionKey(message: string, subscriptionKey: string): string {
  let redacted = message;

  if (subscriptionKey !== '') {
    redacted = redacted.split(subscriptionKey).join(REDACTED);
    // A query string in an error message is often already percent-encoded.
    const encoded = encodeURIComponent(subscriptionKey);
    if (encoded !== subscriptionKey) redacted = redacted.split(encoded).join(REDACTED);
  }

  return redacted
    .replace(/(ocp-apim-subscription-key\s*=\s*)[^&\s"'<>]+/gi, `$1${REDACTED}`)
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^,\s"'}]+/gi, `$1${REDACTED}`);
}

/**
 * Swallows the SDK's audio output in place of a speaker.
 *
 * Without an `AudioConfig` the SDK plays through the default speaker while
 * also handing the bytes back in `result.audioData`. SayLoud plays the audio
 * itself in the offscreen document, so the default produced two voices at
 * once — and pausing stopped only ours, since `speakTextAsync` cannot be
 * paused.
 *
 * The streamed bytes are discarded rather than used: for RIFF formats the SDK
 * writes headerless PCM to the stream and adds the WAV header only to
 * `result.audioData` (`SynthesisTurn.getAllReceivedAudioWithHeader`), so the
 * stream is not a playable file while `audioData` always is.
 */
class DiscardingSink extends PushAudioOutputStreamCallback {
  write(_dataBuffer: ArrayBuffer): void {}

  close(): void {}
}

/** Create the real SDK binding. */
export function createAzureSpeechSdk(): AzureSpeechSdk {
  return {
    async createSynthesizer(options: AzureSynthesizerOptions): Promise<AzureSynthesizer> {
      const speechConfig = SpeechConfig.fromSubscription(options.subscriptionKey, options.region);

      if (options.voiceName) speechConfig.speechSynthesisVoiceName = options.voiceName;
      if (options.lang) speechConfig.speechSynthesisLanguage = options.lang;
      speechConfig.speechSynthesisOutputFormat = OUTPUT_FORMATS[options.outputFormat];

      // Word boundary events are off by default in the JS SDK — without this
      // property the `wordBoundary` handler never fires.
      speechConfig.setProperty(PropertyId.SpeechServiceResponse_RequestWordBoundary, 'true');
      // Punctuation boundaries are requested by default and would arrive as
      // extra "words"; SayLoud only wants word boundaries.
      speechConfig.setProperty(
        PropertyId.SpeechServiceResponse_RequestPunctuationBoundary,
        'false'
      );

      const audioConfig = AudioConfig.fromStreamOutput(new DiscardingSink());
      return new SdkSynthesizer(
        new SpeechSynthesizer(speechConfig, audioConfig),
        // Kept so the one string the SDK hands back verbatim can be scrubbed of
        // it: see `redactSubscriptionKey`.
        options.subscriptionKey
      );
    },
  };
}

class SdkSynthesizer implements AzureSynthesizer {
  private closed = false;

  constructor(
    private readonly synthesizer: SpeechSynthesizer,
    private readonly subscriptionKey: string
  ) {}

  speak(
    text: string,
    onWordBoundary: (boundary: AzureWordBoundary) => void,
    signal: AbortSignal
  ): Promise<AzureSpeakResult> {
    return new Promise<AzureSpeakResult>((resolve, reject) => {
      let settled = false;

      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        finish();
      };

      const onAbort = (): void => {
        // The SDK exposes no cancellation API for synthesis — only
        // AvatarSynthesizer has stopSpeakingAsync — so closing the synthesizer
        // is the only way to stop the request. It also tears down the
        // WebSocket, which is what we want.
        this.close();
        settle(() => reject(abortError()));
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      this.synthesizer.wordBoundary = (_sender, event) => {
        // Punctuation boundaries are disabled above; filtering again keeps a
        // service-side change from injecting non-words into the timeline.
        if (event.boundaryType !== SpeechSynthesisBoundaryType.Word) return;

        onWordBoundary({
          textOffset: event.textOffset,
          audioOffsetMs: ticksToMs(event.audioOffset),
          durationMs: ticksToMs(event.duration),
        });
      };

      this.synthesizer.speakTextAsync(
        text,
        (result) => {
          if (result.reason === ResultReason.SynthesizingAudioCompleted) {
            settle(() =>
              resolve({
                audio: result.audioData,
                durationMs: ticksToMs(result.audioDuration),
              })
            );
            return;
          }

          const details = CancellationDetails.fromResult(result);
          settle(() =>
            reject(
              mapCancellationError(
                details.ErrorCode,
                redactSubscriptionKey(
                  details.errorDetails || `Azure synthesis ended with reason ${result.reason}`,
                  this.subscriptionKey
                )
              )
            )
          );
        },
        (error) => {
          settle(() =>
            reject(
              mapCancellationError(undefined, redactSubscriptionKey(error, this.subscriptionKey))
            )
          );
        }
      );
    });
  }

  async listVoices(locale: string | undefined, signal: AbortSignal): Promise<Voice[]> {
    // `getVoicesAsync` takes no signal and the SDK offers no cancellation for
    // it, so the request itself cannot be stopped — but the caller must not be
    // held until it answers either.
    const result = await raceAbort(this.synthesizer.getVoicesAsync(locale), signal);

    const voices: Voice[] = [];
    for (const info of result.voices ?? []) {
      const gender = genderOf(info.gender);
      voices.push({
        id: info.name,
        name: info.localName || info.name,
        ...(info.locale ? { lang: info.locale } : {}),
        ...(gender ? { gender } : {}),
        supportsTimings: true,
      });
    }

    return voices;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.synthesizer.close();
  }
}

function ticksToMs(ticks: number): number {
  return typeof ticks === 'number' && Number.isFinite(ticks) ? ticks / TICKS_PER_MS : 0;
}

/**
 * Settle with `work`, or reject as soon as `signal` aborts — whichever is first.
 *
 * The work promise keeps its handlers attached after the abort, so a rejection
 * that arrives once nobody is listening does not become an unhandled one.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function genderOf(gender: SynthesisVoiceGender): Voice['gender'] {
  switch (gender) {
    case SynthesisVoiceGender.Female:
      return 'female';
    case SynthesisVoiceGender.Male:
      return 'male';
    case SynthesisVoiceGender.Neutral:
      return 'neutral';
    default:
      return undefined;
  }
}
