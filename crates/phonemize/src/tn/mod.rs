//! Text normalization: text in, text out.
//!
//! The first stage of the pipeline, and the only one that is not per language: the
//! numeral step is the vendored WeText engine ([`wetext`]) for every language.
//! **It is the only reader there is** — the hand-written readers that used to stand
//! in for a caller that never called `prepare` are gone, all three of them, so a
//! numeral the engine did not read is a sentence this stage declines ([`NoReader`])
//! rather than text with its digits missing. What differs per language is only
//! *whether* the engine is asked about a sentence at all — so that is a property
//! of [`Lang`] rather than a parameter a caller supplies.
//!
//! Nothing here knows what a phoneme is: the stage after this one is the one that
//! turns this text into phonemes.

pub mod engine;
pub mod gate;
pub mod wetext;

pub use engine::{chinese, english, japanese};
pub use gate::needs_normalization;
pub use wetext::{FstTextNormalizer, Normalizer, WeTextError};

use std::borrow::Cow;

/// Which language's numerals are being read.
///
/// The thing that differs per language is a method here rather than an argument
/// to [`normalize`], because a caller that has the language in hand has no
/// business choosing it separately.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Ja,
    Zh,
    En,
}

impl Lang {
    /// Whether the engine's own digit test is enough, or a gate has to look first.
    ///
    /// English's `should_normalize` is deliberately **not** gated on digits
    /// (modification 5 in `wetext::NOTICE`), so the engine is entered for every
    /// English sentence whatever it contains — the gate is what keeps 4.6 ms per
    /// 100 characters off the sentences that have nothing for it. Chinese's and
    /// Japanese's `should_normalize` *is* the digit test, so an outer gate there
    /// could only be a second opinion about a question the engine already
    /// answers, and the two disagreeing would either cost time or lose a reading.
    /// See [`crate::tn::engine`] for the reasoning.
    fn gate(self) -> Gate {
        match self {
            Self::En => Gate::CheapSkip,
            Self::Ja | Self::Zh => Gate::EngineDecides,
        }
    }
}

/// Whether [`normalize`] consults [`gate`] before the engine.
///
/// Two values, and the difference between them is not a preference — it is
/// [`Lang::gate`]'s answer about the grammar in question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gate {
    /// Ask [`gate::needs_normalization`] first, and skip the engine on a `false`.
    /// English only.
    CheapSkip,
    /// Go straight to the engine; its own `should_normalize` decides.
    EngineDecides,
}

/// The numeral step had no engine to read a numeral with.
///
/// Every language can produce it now — there is no hand-written reader to fall
/// back to for any of them (see [`normalize`]) — and the two cases are worth
/// telling apart, because they do not have the same fix:
///
/// - [`NoReader::NoEngine`] is `prepare` not having run, or a build whose assets
///   never arrived. One call away from working, and `PhonemizeError::NotPrepared`
///   is how a caller hears about it;
/// - [`NoReader::Failed`] is the engine that *was* built giving up on this
///   sentence. Nothing a caller can do, and the cause travels with it.
#[derive(Debug)]
pub enum NoReader {
    /// No engine was built: `prepare` was not called, or its assets did not arrive.
    NoEngine,
    /// The engine was built and failed on this sentence.
    Failed(WeTextError),
}

impl std::fmt::Display for NoReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoEngine => write!(
                f,
                "no WeText engine was built for this language, so its numerals cannot be read"
            ),
            Self::Failed(error) => write!(f, "the WeText engine failed on this sentence: {error}"),
        }
    }
}

/// What the numeral step produced.
///
/// The text is what goes on to the next stage. `engine_ran` is the half a caller
/// cannot read off the text: a sentence the engine declined and a sentence the
/// engine read and found nothing in both come back unchanged, and only the second
/// one is a reading this stage failed to find.
///
/// **The flag is the engine's own answer, not "there is an engine".** That is the
/// distinction the pipeline needs for `report_unread`'s `tn-no-path`: before it
/// existed, `pipeline` passed `engine.is_some()`, so a Chinese or Japanese
/// sentence with no numeral in it — which `should_normalize` declines before the
/// tagger — was reported as an engine that found no path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Normalized<'a> {
    /// The text as the next stage should see it: the engine's output, or the
    /// input when there was nothing for the engine to do.
    pub text: Cow<'a, str>,
    /// Whether the engine's tagger and verbalizer ran on this text. `false` means
    /// the gate skipped it (English) or the engine's own `should_normalize`
    /// declined it (Chinese and Japanese).
    pub engine_ran: bool,
}

/// The numeral step: WeText if there is one, and a refusal if there is not.
///
/// `text` is the text as the stage's caller wants the engine to see it — for
/// Chinese that is the raw sentence, for Japanese the punctuation-mapped one,
/// because that is the order each pipeline has always run its steps in.
///
/// Three ways the engine is not the one writing the numerals, and only the last is
/// a failure:
///
/// - it was never built (`None`), which is the caller that never called
///   `prepare` and the build whose assets were not fetched — a [`NoReader::NoEngine`]
///   for a sentence that needs it, and the text unchanged for one that does not;
/// - the gate says there is nothing here for it, which is only reachable for
///   English, and the text goes on unchanged;
/// - it failed on this sentence. The engine can fail — a composition that will
///   not build, a grammar that cannot produce a path — and with no reader behind
///   it that is [`NoReader::Failed`] rather than a sentence read without the
///   numerals.
///
/// **The line is [`gate::drops_without_engine`], not the gate.** A sentence with a
/// digit, a symbol the grammar maps to a word, or a full-width form in it is a
/// sentence something would leave unspoken; a contraction, a capital run or an
/// abbreviation is a *worse reading* of ordinary letters, and every language has
/// always read those with no engine loaded.
pub fn normalize<'a>(
    text: &'a str,
    lang: Lang,
    engine: Option<&Normalizer>,
) -> Result<Normalized<'a>, NoReader> {
    // The engine is there and the gate says there is nothing here for it.
    // Skipping is then the same as running it, because `gate` only returns
    // `false` for text whose digits the tagger would have passed through.
    // `tests/tn_gate.rs` asserts that rather than assuming it — and it is also
    // why a skip is not a `NoReader`: there is nothing to read.
    let skipped = lang.gate() == Gate::CheapSkip && !gate::needs_normalization(text);

    match engine {
        Some(engine) if !skipped => match engine.normalize_with_report(text) {
            Ok(normalized) => Ok(Normalized {
                text: Cow::Owned(normalized.text),
                engine_ran: normalized.engine_ran,
            }),
            Err(error) => unread(text, Some(error)),
        },
        Some(_) => Ok(Normalized {
            text: Cow::Borrowed(text),
            engine_ran: false,
        }),
        None => unread(text, None),
    }
}

/// No engine wrote them: `error` is why, or `None` for "there was no engine at
/// all".
///
/// One predicate for both cases, because the question is the same one — would
/// something in this text go unspoken without the engine
/// ([`gate::drops_without_engine`]) — and the answer decides between a refusal and
/// the text as it is. Only the *reason* travels differently, because only one of
/// the two is a caller's to fix.
fn unread(text: &str, error: Option<WeTextError>) -> Result<Normalized<'_>, NoReader> {
    if !gate::drops_without_engine(text) {
        return Ok(Normalized {
            text: Cow::Borrowed(text),
            engine_ran: false,
        });
    }
    Err(match error {
        Some(error) => NoReader::Failed(error),
        None => NoReader::NoEngine,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tn::wetext::fst_names::EN_TN_TAGGER;
    use crate::tn::wetext::{Language, NormalizerConfig};
    use rustfst::fst_impls::VectorFst;
    use rustfst::fst_traits::{MutableFst, SerializableFst};
    use rustfst::semirings::TropicalWeight;
    use rustfst::{Semiring, Tr, EPS_LABEL};

    /// An English engine whose only FST cannot produce a cheapest path.
    ///
    /// The FST is an epsilon cycle with a negative weight, which composes through
    /// the input acceptor because it consumes nothing; the relaxation bound in
    /// `FstTextNormalizer::cheapest_path_labels` is what turns it into an error.
    /// Nothing else is supplied and nothing else is switched on, so the failure
    /// happens at the first FST the engine asks for.
    fn failing_engine() -> Normalizer {
        let mut fst = VectorFst::<TropicalWeight>::new();
        let start = fst.add_state();
        fst.set_start(start).unwrap();
        // Every byte, so the composition accepts whatever the test sentence is:
        // the cycle is on a state the composed FST keeps only if it can still
        // reach a final state with the input that is left.
        for byte in 1..=255 {
            fst.add_tr(start, Tr::new(byte, byte, TropicalWeight::one(), start))
                .unwrap();
        }
        fst.add_tr(
            start,
            Tr::new(EPS_LABEL, EPS_LABEL, TropicalWeight::new(-1.0), start),
        )
        .unwrap();
        fst.set_final(start, TropicalWeight::one()).unwrap();

        let mut bytes = Vec::new();
        fst.store(&mut bytes).expect("the FST serializes");
        // Leaked rather than kept alive beside the normalizer: the parse borrows
        // the bytes, and a test-only leak is simpler than a struct that owns both.
        let bytes: &'static [u8] = bytes.leak();

        Normalizer::from_bytes(
            NormalizerConfig::new().with_lang(Language::En),
            [(EN_TN_TAGGER.to_string(), bytes)],
        )
        .expect("the FST parses")
    }

    /// An engine that failed on a sentence is [`NoReader::Failed`], and that is a
    /// refusal rather than a sentence read with its numerals missing — the same
    /// answer the pipeline gave when there was no engine at all.
    #[test]
    fn an_engine_failure_is_a_refusal_when_a_character_would_go_unspoken() {
        let engine = failing_engine();

        match normalize("I have 3 cats", Lang::En, Some(&engine)) {
            Err(NoReader::Failed(WeTextError::FstOperationError(message))) => {
                assert!(message.contains("negative cycle"), "{message}");
            }
            other => panic!("expected NoReader::Failed, got {other:?}"),
        }
    }

    /// And a failure on text with nothing to lose is not a refusal: no digit, no
    /// symbol the grammar reads and no full-width form means the engine's answer
    /// would have been the text anyway, so the text goes on and `engine_ran` says
    /// the reading is not the engine's.
    #[test]
    fn an_engine_failure_leaves_text_that_would_not_lose_anything_alone() {
        let engine = failing_engine();

        let normalized = normalize("Mr Smith", Lang::En, Some(&engine))
            .expect("nothing in this text has no reading of its own");
        assert_eq!(normalized.text, "Mr Smith");
        assert!(!normalized.engine_ran);
    }
}
