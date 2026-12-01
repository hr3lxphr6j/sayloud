/**
 * The phonemize worker's behaviour, without the worker.
 *
 * Split out for the same reason `KokoroEngine` is not inside `kokoro.worker.ts`:
 * a class buried in a worker module cannot have tests, and the two decisions
 * worth testing here are which errors are retried and which are remembered.
 * `phonemize.worker.ts` is left with the message switch.
 *
 * The instance is held rather than the promise that built it, so a failed
 * `init` leaves nothing behind: a `RustPhonemizer` whose `ready` rejected has
 * no wasm behind it, and handing the same rejection back would make the retry
 * meaningless.
 */
import { type PhonemizeResult, RustPhonemizer, type VocabId } from './phonemize-rust';

export interface PhonemizeServiceDeps {
  /**
   * Builds the phonemizer. Injected so a test can hand it wasm bytes and a
   * dictionary source — the real constructor resolves both from URLs that only
   * exist in the extension.
   */
  readonly create?: () => RustPhonemizer;
}

export class PhonemizeService {
  private phonemizer: RustPhonemizer | null = null;
  /**
   * The `init` in flight, so two messages arriving together pay for one
   * instantiation.
   *
   * Cleared when it settles, either way: a failed start has to be retryable,
   * and once it succeeds the instance below is the memo. Bumped over by
   * `dispose()`, so a start that outlives it does not install itself into a
   * service that has been let go.
   */
  private starting: Promise<void> | null = null;
  private generation = 0;

  constructor(private readonly deps: PhonemizeServiceDeps = {}) {}

  /**
   * Instantiate the wasm. Idempotent, and retried after a failure.
   *
   * Idempotent because `init` is the one message the coordinator may repeat —
   * its own handshake is not memoized on failure either, and both sides
   * forgetting the same way is what keeps a retry from paying for a second
   * instantiation of 5 MB of wasm.
   */
  async init(): Promise<void> {
    const existing = this.phonemizer;
    if (existing) {
      await existing.ready;
      return;
    }

    const running = this.starting;
    if (running) return running;

    const generation = this.generation;
    const created = (this.deps.create ?? (() => new RustPhonemizer()))();
    const starting = created.ready.then(
      () => {
        this.starting = null;
        // Disposed while the wasm was instantiating: the instance has no owner
        // now, and installing it would make the next `init` return as though it
        // had already been built.
        if (generation !== this.generation) return;
        this.phonemizer = created;
      },
      (error: unknown) => {
        this.starting = null;
        throw error;
      }
    );
    this.starting = starting;
    return starting;
  }

  /**
   * Load the dictionaries `(vocab, lang)` needs.
   *
   * Not cached here: the coordinator already keys its own `prepare` by
   * `(vocab, lang)`, and a second cache would be a second thing to
   * invalidate. The wasm keeps the dictionaries it has loaded, so a repeated
   * call costs a fetch that hits Cache Storage and a decompression that the
   * wasm skips.
   */
  async prepare(vocab: VocabId, lang: string): Promise<void> {
    await this.require().prepare(vocab, lang);
  }

  /** Text to phonemes. Synchronous once the wasm is instantiated. */
  phonemize(text: string, vocab: VocabId, lang: string): PhonemizeResult {
    return this.require().phonemize(text, { vocab, lang });
  }

  /**
   * Drop the instance.
   *
   * The worker is terminated straight after, which is what actually returns the
   * wasm's linear memory — wasm-bindgen frees nothing on its own. This makes
   * that ordering a fact rather than a hope, and keeps the message meaningful
   * if the coordinator ever reuses a worker instead of replacing it.
   *
   * A start that is still in flight is forgotten too, and its generation bumped:
   * otherwise the next `init` would await a start that has been disowned, and
   * the one after that would find an instance installed by a promise nobody was
   * waiting for any more.
   */
  dispose(): void {
    this.phonemizer = null;
    this.starting = null;
    this.generation += 1;
  }

  private require(): RustPhonemizer {
    if (!this.phonemizer) throw new Error('the phonemizer was not initialised');
    return this.phonemizer;
  }
}
