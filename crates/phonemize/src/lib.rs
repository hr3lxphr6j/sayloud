//! Rust phonemization pipeline for SayLoud.
//!
//! Compiled to a single wasm module that replaces the JavaScript chain it was
//! ported from (kuromoji + kuroshiro + jieba + espeak + pinyin-pro). All three
//! languages are complete: Chinese, Japanese and English each turn text into the
//! phonemes one of the two Kokoro vocabularies accepts.
//!
//! # The three stages
//!
//! [`tn`] normalizes the text — numerals, dates, times, money, abbreviations —
//! through the vendored WeText grammars, with a hand-written reader per language
//! as the stand-in for a caller that never called `prepare`. [`g2p`] turns that
//! text into phonemes: segmentation, readings, the Mandarin tone rules, the kana
//! table, and the English three-layer reader (CMU dictionary, then NRL 7948
//! rules, then letters). [`pipeline`] is the orchestration — one function per
//! language, because what a language needs is what differs — and all three end at
//! [`vocab`], which refuses a phoneme the chosen voice's tokenizer would
//! otherwise delete in silence.
//!
//! # What comes in from outside
//!
//! Nothing here reads a file or a socket: `wasm32-unknown-unknown` has neither.
//! The big dictionaries arrive through [`dictionary`] — compressed, by name,
//! unpacked inside the module — and everything else is `include_str!`'d at build
//! time: the CMU dictionary, the letter-to-sound rules, the pinyin tables, the
//! kana table and both vocabularies. Which languages a vocabulary can speak, and
//! which files `prepare` has to fetch for one, is [`dictionary`]'s answer rather
//! than the caller's.
//!
//! The rendering half lives in the extension, not here: all three languages reach
//! the model as IPA through `generate_from_ids`, which is what
//! `lib/models/kokoro-engine.ts` does with what this module returns.

use std::sync::OnceLock;

use wasm_bindgen::prelude::*;

pub mod canonical;
pub mod dictionary;
pub mod g2p;
pub mod kana;
pub mod pipeline;
pub mod provenance;
pub mod text;
pub mod tn;
mod types;
pub(crate) mod unicode;
pub mod vocab;

use dictionary::{
    DictionaryError, DictionaryRegistry, JIEBA_ZH, UNIDIC_JA, WETEXT_EN_TN_TAGGER,
    WETEXT_EN_TN_VERBALIZER, WETEXT_JA_TN_TAGGER, WETEXT_JA_TN_VERBALIZER, WETEXT_TN_FULL_TO_HALF,
    WETEXT_ZH_TN_TAGGER, WETEXT_ZH_TN_TRADITIONAL_TO_SIMPLE, WETEXT_ZH_TN_VERBALIZER,
};
use g2p::en::{EnglishError, EnglishG2p};
use g2p::ja::{SegmenterError, SegmenterJa};
use g2p::zh::{SegmenterZh, SegmenterZhError};
use pipeline::PipelineError;
use tn::{Normalizer as WeTextNormalizer, WeTextError};
use vocab::{validate_phonemes, Vocab, VocabError};

pub use types::{PhonemeSpan, PhonemizeOptions, PhonemizeResult};

/// Text-to-phonemes engine.
///
/// The JS side keeps one instance per phonemize worker, in
/// `lib/models/phonemize-rust.ts`.
#[wasm_bindgen]
#[derive(Default)]
pub struct Phonemizer {
    dictionaries: DictionaryRegistry,
    /// The Japanese segmenter, built once from the dictionary bytes.
    ///
    /// Not rebuilt on a later `prepare`: it is what the container became, and the
    /// container is released as soon as it exists (`build_backends`), so a second
    /// build would find nothing to read and cost another 199 MB of copying if it
    /// did. `Some` is therefore the permanent state once Japanese is prepared, and
    /// the `is_none()` check in `build_backends` is what makes the release safe.
    japanese: Option<SegmenterJa>,
    /// The Chinese segmenter, built the same way and for the same reason.
    ///
    /// A second `Option` rather than a shared one because the two are not
    /// interchangeable: they read different dictionaries and answer different
    /// questions, and a language that has been prepared keeps its segmenter when
    /// a later `prepare` is for another one.
    chinese: Option<SegmenterZh>,
    /// The English backend, built on the first use rather than on `prepare`.
    ///
    /// It needs no dictionary — the CMU dictionary is compiled into this module
    /// — but building it parses that dictionary, which is 27 ms and ~13 MB in the
    /// wasm. A Japanese sentence with no Latin text in it never uses it, and
    /// most of them have none, so the cost is paid by the text that asks for it.
    ///
    /// `None` inside the cell is a build that cannot phonemize English at all,
    /// and the error that made it is kept beside it rather than discarded; see
    /// [`Self::english_build_error`].
    english: OnceLock<Result<EnglishG2p, EnglishError>>,
    /// The English text normalizer, built by `finish_loading` from the two
    /// grammars the dictionary protocol fetched.
    ///
    /// `None` until those arrive, and `None` for a caller that never called
    /// `prepare` — which is a state `phonemize_en` is written to tolerate, since
    /// English's phonemes need no dictionary at all. Unlike
    /// `japanese`/`chinese` this is not an `Option` a caller can be refused for:
    /// the numeral reader it replaces is still here as the fallback.
    ///
    /// Held rather than rebuilt for the same reason as the segmenters: parsing
    /// 12 MB of English FST is 52 ms, and a second `prepare` for a different
    /// voice could only arrive at the same object.
    english_tn: Option<WeTextNormalizer>,

    /// The Chinese text normalizer, built the same way and held for the same
    /// reason.
    ///
    /// Its grammars are 160 KB compressed, so the parse is a fraction
    /// of English's — but it is still not per sentence.
    chinese_tn: Option<WeTextNormalizer>,

    /// The Japanese text normalizer. See [`Self::chinese_tn`].
    ///
    /// The smallest of the three (70 KB compressed). A separate field rather
    /// than one normalizer chosen by language, because the FSTs are different
    /// files and the choice would be a `match` at the use site either way.
    japanese_tn: Option<WeTextNormalizer>,
}

#[wasm_bindgen]
impl Phonemizer {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Which dictionaries this `(vocab, lang)` pair needs, by name.
    ///
    /// The JS side asks rather than decides: which files a dictionary consists
    /// of is a Rust-side detail, and a change of format should not be a change
    /// of JavaScript. Names, not URLs — the caller owns where the
    /// bytes come from, because the extension already has a resource cache and
    /// the wasm should not grow a second one.
    ///
    /// Throws for a vocabulary this build does not know, and for a language that
    /// vocabulary cannot speak.
    pub fn required_dictionaries(
        &mut self,
        vocab: &str,
        lang: &str,
    ) -> Result<Vec<String>, JsValue> {
        self.dictionaries
            .declare_required(vocab, lang)
            .map_err(dictionary_error)
    }

    /// Feed one dictionary, compressed. Repeatable, and order-independent.
    ///
    /// `name` has to be one `required_dictionaries` returned. An unknown name
    /// throws instead of being ignored, so a missing dictionary is a failure to
    /// start rather than a handful of words read wrong.
    pub fn load_dictionary(&mut self, name: &str, compressed: &[u8]) -> Result<(), JsValue> {
        self.dictionaries
            .load(name, compressed)
            .map_err(dictionary_error)
    }

    /// Everything the last request asked for has arrived; build what is built
    /// from it.
    ///
    /// Throws with the names still missing. The caller is expected to have
    /// awaited every fetch first — this is the seam that turns a partial load
    /// into an error rather than into a pipeline that runs with half its
    /// dictionary.
    ///
    /// It is also where a dictionary stops being bytes: the Japanese segmenter
    /// is constructed here, so a container that cannot be unpacked, or that
    /// lindera rejects, fails before the user picks a voice rather than in the
    /// middle of a sentence.
    pub fn finish_loading(&mut self) -> Result<(), JsValue> {
        self.dictionaries.finish().map_err(dictionary_error)?;
        self.build_backends().map_err(backend_error)
    }

    /// Resolves once the module is usable.
    ///
    /// Nothing to wait for yet: the module is usable as soon as wasm-bindgen has
    /// instantiated it, which the JS `init()` already awaits. Dictionaries are
    /// loaded later and explicitly, through `prepare()` on the JS side, so this
    /// stays a resolved promise.
    pub fn ready(&self) -> js_sys::Promise {
        js_sys::Promise::resolve(&JsValue::NULL)
    }

    /// Text to phonemes, synchronously.
    ///
    /// Throws when the vocabulary cannot speak `lang`, and when `prepare` was
    /// never called for it — a missing dictionary is a failure to phonemize, not
    /// a sentence that comes out short.
    pub fn phonemize(&self, text: &str, options: &JsValue) -> Result<JsValue, JsValue> {
        let options: PhonemizeOptions = serde_wasm_bindgen::from_value(options.clone())
            .map_err(|error| thrown_error("invalid-options", &error.to_string()))?;

        let result = self
            .phonemize_with(text, &options)
            .map_err(phonemize_error)?;

        serde_wasm_bindgen::to_value(&result)
            .map_err(|error| thrown_error("serialization", &error.to_string()))
    }
}

/// The half of the engine that does not cross the wasm boundary.
///
/// Split from the `#[wasm_bindgen]` block because these take and return plain
/// Rust types: `wasm-bindgen` can only export signatures it can express, and
/// keeping the pipeline callable from a native test is the whole reason the
/// parity corpus runs under `cargo test`.
impl Phonemizer {
    /// Text to phonemes, against a plain options struct.
    pub fn phonemize_with(
        &self,
        text: &str,
        options: &PhonemizeOptions,
    ) -> Result<PhonemizeResult, PhonemizeError> {
        // Which languages a vocabulary can speak is the dictionary table's
        // question, so ask it rather than repeating the answer — this is the
        // same check `required_dictionaries` makes, and the same one that
        // rejects a Japanese voice on v1.1-zh. The id is resolved once: `vocab`
        // is the same value the vocabulary gate at the end uses, and
        // `check_supported_vocab` takes it rather than re-matching the string.
        let vocab = Vocab::for_id(&options.vocab).ok_or_else(|| {
            PhonemizeError::Dictionary(DictionaryError::UnknownVocab {
                vocab: options.vocab.clone(),
            })
        })?;
        let language = dictionary::check_supported_vocab(vocab, &options.lang)
            .map_err(PhonemizeError::Dictionary)?;

        let phonemes = match language {
            dictionary::Language::Ja => {
                let segmenter =
                    self.japanese
                        .as_ref()
                        .ok_or_else(|| PhonemizeError::NotPrepared {
                            lang: options.lang.clone(),
                        })?;
                pipeline::phonemize_ja(text, segmenter, self.english(), self.japanese_tn.as_ref())
                    .map_err(|error| numerals_error(error, &options.lang))?
            }
            // English has no dictionary to wait for *for its phonemes* — the CMU
            // dictionary is compiled in — so this arm is not gated on `prepare`
            // the way the two around it are: prose phonemizes with `english_tn` at
            // `None` and no failure at all. What is not optional is a numeral: its
            // FSTs are a `prepare`-time dictionary like any other, and a sentence
            // whose numerals the engine did not read comes back as `Numerals` —
            // declining it is the point. The backend itself is built lazily on the
            // first call; see the `english` field.
            dictionary::Language::En => {
                pipeline::phonemize_en(text, self.english(), self.english_tn.as_ref())
                    .map_err(|error| numerals_error(error, &options.lang))?
            }
            // Chinese needs jieba's word list, so like Japanese it can be asked
            // to phonemize before `prepare` ran — and that is a failure rather
            // than a sentence read without word boundaries, because the
            // boundaries are audible (人设, 曾经).
            dictionary::Language::Zh => {
                let segmenter =
                    self.chinese
                        .as_ref()
                        .ok_or_else(|| PhonemizeError::NotPrepared {
                            lang: options.lang.clone(),
                        })?;
                // `ToneRules::On` is a decision rather than a default: see
                // `pipeline::ToneRules` for the argument against it on the v1.0
                // voices and what answers it. `Off` is the frozen pre-tone-rules
                // pipeline the JavaScript parity corpus is pinned to, kept
                // reachable because that corpus is a test of it.
                pipeline::phonemize_zh(
                    text,
                    segmenter,
                    self.english(),
                    pipeline::ToneRules::On,
                    self.chinese_tn.as_ref(),
                )
                .map_err(|error| numerals_error(error, &options.lang))?
            }
        };

        // The gate. Every pipeline ends here, so a vocabulary that does not
        // match the phonemes fails loudly instead of losing the characters the
        // tokenizer would silently delete.
        //
        // `vocab` was resolved once above, before the pipeline ran, so there is
        // no second lookup to fail — and an error rather than a panic, because a
        // panic inside the wasm takes the worker with it.
        // Repair before validating, so that a character the vocabulary cannot
        // express is rewritten rather than reported — `ɚ` → `əɹ` for v1.1-zh.
        let repaired = vocab.repair(&phonemes.phonemes);
        validate_phonemes(&repaired, vocab).map_err(PhonemizeError::Vocab)?;

        // A span's phoneme offsets were recorded against the pre-repair string;
        // the repair's substitutions move characters, so the offsets move with
        // them. `repair_offsets` walks the text once and replaces per character,
        // while `repair` runs the substitutions as a chain of passes — the two
        // agree exactly when no replacement contains a character a later pass
        // would substitute again, so when they could disagree the spans are
        // dropped rather than carried at offsets nobody verified.
        let spans =
            phonemes
                .spans
                .and_then(|spans| match vocab.repair_offsets(&phonemes.phonemes) {
                    None => Some(spans),
                    Some(offsets) => {
                        if !vocab.replacement_is_terminal() {
                            return None;
                        }
                        Some(move_spans(spans, &offsets))
                    }
                });

        Ok(PhonemizeResult {
            phonemes: repaired.into_owned(),
            spans,
            warnings: phonemes.warnings,
        })
    }

    /// The English backend, built on first use.
    ///
    /// `OnceLock` rather than a field built in `build_backends`, because that
    /// runs on every `prepare` and this costs 27 ms and ~13 MB of hash map even
    /// for text that never contains a Latin character. The failure is cached too
    /// — a build whose embedded dictionary will not parse fails the same way
    /// every time, and retrying it per sentence would only be slower.
    ///
    /// The cell holds the `Result`, not `Option`: the error is what says *why*
    /// English cannot be read, and discarding it left a caller with a silent
    /// `None`. [`Self::english_build_error`] is the way back to it.
    fn english(&self) -> Option<&EnglishG2p> {
        self.english.get_or_init(EnglishG2p::new).as_ref().ok()
    }

    /// Why the English backend could not be built, if it could not.
    ///
    /// Diagnostic surface rather than a pipeline path: a caller that gets no
    /// English phonemes (`pipeline::no_pronunciation`) can ask this to learn
    /// whether the backend is missing or the word is, which the `None` from
    /// `Self::english` alone cannot say. Building happens on the first call
    /// either way, so asking after a sentence costs nothing.
    pub fn english_build_error(&self) -> Option<&EnglishError> {
        self.english.get_or_init(EnglishG2p::new).as_ref().err()
    }

    /// Build the backends the last `required_dictionaries` asked for.
    ///
    /// Idempotent, and additive: a backend that has been built stays built even
    /// when a later `prepare` is for a language that does not need it, which is
    /// the same lifetime the registry gives its bytes.
    ///
    /// **This is where a dictionary stops being bytes**, and it is the seam that
    /// turns a partial load into an error rather than into a pipeline running
    /// with half its dictionary. Both segmenters parse their whole word list, and
    /// a text normalizer parses a handful of FSTs, so a corrupt file fails here —
    /// when the voice is picked — rather than in the middle of a sentence.
    ///
    /// It is also literally where two of them stop being bytes: each segmenter
    /// copies what it needs into its own structures, and the container it read is
    /// then freed through [`DictionaryRegistry::consume`]. Japanese is the case
    /// that matters — 190 MB — and the release is what keeps the steady state at
    /// one copy instead of two. Releasing after a successful build is what makes
    /// the failure path retryable: a container that failed to parse is still
    /// loaded.
    ///
    /// The text normalizers are the one exception to "additive": for each of the
    /// three languages, a missing FST is `None` rather than an error, because the
    /// numeral reader it replaces is still the fallback. A caller that went
    /// through `prepare` cannot reach that state — `dictionaries_for` lists every
    /// FST each language needs and `finish` refuses a partial load — so reaching it
    /// means a caller that never asked, which is exactly the caller the fallback
    /// is for.
    fn build_backends(&mut self) -> Result<(), BackendError> {
        if self.japanese.is_none() {
            if let Some(bytes) = self.dictionaries.get(UNIDIC_JA) {
                self.japanese = Some(SegmenterJa::from_container(bytes)?);
            }
            // The segmenter owns its own copy of the nine components now, and the
            // container it was built from is 190 MB that nothing will read again.
            // Released *after* the `?` above: a container that failed to build
            // stays loaded, because the retry has to read the same bytes.
            self.dictionaries.consume(UNIDIC_JA);
        }
        if self.chinese.is_none() {
            if let Some(bytes) = self.dictionaries.get(JIEBA_ZH) {
                self.chinese = Some(SegmenterZh::from_dictionary(bytes)?);
            }
            // Same as Japanese, one fiftieth the size: jieba parses the word list
            // into its own structures, so the 4.8 MB of text is dead weight.
            self.dictionaries.consume(JIEBA_ZH);
        }
        // Every FST the language's configuration will ask for, or none of them:
        // a tagger with no verbalizer can only fail, and so can a configuration
        // whose preprocessor was never supplied. See `build_tn` for why the
        // failure here is `None` and not an error.
        //
        // The FST bytes are **not** consumed after the build the way the two word
        // lists are. `WETEXT_TN_FULL_TO_HALF` is shared: English and Japanese both
        // declare it, and consuming it while building one normalizer would leave
        // the other's `build_tn` reading `None` and quietly falling back to the
        // hand-written numeral reader. The whole FST set is ~14 MB against the
        // container's 190, so it is not worth a release order to save it.
        if self.english_tn.is_none() {
            self.english_tn = build_tn(
                &self.dictionaries,
                [
                    WETEXT_EN_TN_TAGGER,
                    WETEXT_EN_TN_VERBALIZER,
                    WETEXT_TN_FULL_TO_HALF,
                ],
                "English",
                |fsts| tn::english(fsts[0], fsts[1], fsts[2]),
            )?;
        }
        if self.chinese_tn.is_none() {
            self.chinese_tn = build_tn(
                &self.dictionaries,
                [
                    WETEXT_ZH_TN_TAGGER,
                    WETEXT_ZH_TN_VERBALIZER,
                    WETEXT_ZH_TN_TRADITIONAL_TO_SIMPLE,
                ],
                "Chinese",
                |fsts| tn::chinese(fsts[0], fsts[1], fsts[2]),
            )?;
        }
        if self.japanese_tn.is_none() {
            self.japanese_tn = build_tn(
                &self.dictionaries,
                [
                    WETEXT_JA_TN_TAGGER,
                    WETEXT_JA_TN_VERBALIZER,
                    WETEXT_TN_FULL_TO_HALF,
                ],
                "Japanese",
                |fsts| tn::japanese(fsts[0], fsts[1], fsts[2]),
            )?;
        }
        Ok(())
    }
}

/// What a pipeline's [`PipelineError::Numerals`] means to a caller.
///
/// Two cases, and they do not have the same fix, so they do not get the same
/// error:
///
/// - no engine was built. `prepare` is the fix and `NotPrepared` is the error the
///   JavaScript side already knows how to explain (`dictionary-not-loaded`, the
///   message the panel has for "a thing this extension ships could not be
///   loaded"), so a caller does not learn a second vocabulary for the same
///   situation;
/// - the engine was built and failed on this sentence. Nothing in a caller's hands
///   fixes that, and the engine's own error travels inside
///   [`PhonemizeError::Pipeline`] under the `numerals-unreadable` code, where a
///   log line can see it.
///
/// Everything else is left alone: this only rewrites the one variant it is about.
fn numerals_error(error: PipelineError, lang: &str) -> PhonemizeError {
    match error {
        PipelineError::Numerals(tn::NoReader::NoEngine) => PhonemizeError::NotPrepared {
            lang: lang.to_string(),
        },
        other => PhonemizeError::Pipeline(other),
    }
}

/// Move spans onto the repaired string's offsets, dropping the ones that do not
/// fit.
///
/// `offsets` is one `(start, end)` per character of the *pre-repair* phonemes,
/// from [`Vocab::repair_offsets`]; a span names a half-open range of those
/// characters, so its last character is `phoneme_end - 1` and its phoneme end is
/// that character's end.
///
/// A span whose endpoints are not in `offsets` is dropped rather than clamped.
/// Nothing here should produce one — the offsets come from the same string the
/// spans were recorded against — but this is the one place in the crate where a
/// bad index would panic the wasm worker instead of costing a highlight, and the
/// rule the rest of the crate already follows is that no highlight beats a wrong
/// one. `phoneme_end == 0` is the same case as an out-of-range index: an empty
/// range has no last character to read.
fn move_spans(spans: Vec<PhonemeSpan>, offsets: &[(usize, usize)]) -> Vec<PhonemeSpan> {
    spans
        .into_iter()
        .filter_map(|span| {
            let last = span.phoneme_end.checked_sub(1)?;
            let (_, end) = *offsets.get(last)?;
            let (start, _) = *offsets.get(span.phoneme_start)?;
            Some(PhonemeSpan {
                phoneme_start: start,
                phoneme_end: end,
                ..span
            })
        })
        .collect()
}

/// One language's text normalizer, or `None` when any of its FSTs did not arrive.
///
/// A free function rather than a method because it needs `&self.dictionaries`
/// while its caller writes `self.english_tn`: disjoint fields do not borrow-check
/// through a method call on `self`, and threading the registry through as an
/// argument is cheaper than a bespoke split-borrow helper.
///
/// `asset_names` is an array rather than a slice, so the number of FSTs is part
/// of the type: `build` indexes `fsts[0..3]` (or however many the language has)
/// and the array makes that count a compile-time fact instead of a run-time slice
/// bound. All of them or nothing, and the list is every FST the configuration
/// will ask for in the order its builder takes them. All-or-nothing is what keeps
/// a missing file from becoming a *silent* wrong answer: the configuration asks
/// for each of them by name, and a name that was never supplied is a
/// [`WeTextError::FstNotFound`] at the first sentence rather than here — which is
/// a [`tn::NoReader::Failed`] and therefore a refusal, not a sentence read some
/// worse way: there is no hand-written reader left to swallow it. A caller that
/// went through `prepare` cannot reach that state, because `dictionary_names`
/// lists every one of them and `finish` refuses a partial load.
fn build_tn<const N: usize>(
    dictionaries: &DictionaryRegistry,
    asset_names: [&str; N],
    lang: &'static str,
    build: fn(&[&[u8]; N]) -> Result<WeTextNormalizer, WeTextError>,
) -> Result<Option<WeTextNormalizer>, BackendError> {
    let mut fsts: [&[u8]; N] = [&[][..]; N];
    for (slot, name) in fsts.iter_mut().zip(asset_names) {
        let Some(bytes) = dictionaries.get(name) else {
            return Ok(None);
        };
        *slot = bytes;
    }

    build(&fsts)
        .map(Some)
        .map_err(|source| BackendError::TextNormalization { lang, source })
}

/// Why phonemizing failed.
#[derive(Debug, thiserror::Error)]
pub enum PhonemizeError {
    /// The vocabulary is unknown, or cannot speak the language.
    #[error("{}: {error}", self.code(), error = .0)]
    Dictionary(#[from] DictionaryError),
    /// The language's dictionary was never loaded — `prepare` was not called, or
    /// the caller did not check its result.
    ///
    /// Reached for two different reasons, and both are the same fix: a dictionary
    /// the language declares (`dictionary_names`) never arrived, or a *sentence*
    /// needs a numeral read and no WeText engine was built — the engine is one of
    /// those declared dictionaries, and every language reads its numerals with it
    /// (`tn::NoReader::NoEngine`). A sentence the engine was not needed for does not
    /// get this error, so an unprepared English call still phonemizes prose.
    #[error(
        "dictionary-not-loaded: nothing was prepared for {lang:?} — call prepare() before phonemize()"
    )]
    NotPrepared { lang: String },
    /// The pipeline itself failed.
    #[error("{}: {error}", self.code(), error = .0)]
    Pipeline(#[from] PipelineError),
    /// The phonemes do not belong to the vocabulary, and the tokenizer
    /// would drop the characters it does not know without saying so.
    #[error("{}: {error}", self.code(), error = .0)]
    Vocab(#[from] VocabError),
}

impl PhonemizeError {
    /// A stable code for the JavaScript side.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Dictionary(error) => error.code(),
            Self::NotPrepared { .. } => "dictionary-not-loaded",
            Self::Pipeline(error) => error.code(),
            Self::Vocab(error) => error.code(),
        }
    }
}

/// Why a backend could not be built from the dictionaries that arrived.
///
/// One type for both segmenters, because `finish_loading` is one seam and has to
/// report one failure: which language's dictionary was unusable is part of the
/// message, and the `code` is the one the JavaScript side switches on.
#[derive(Debug, thiserror::Error)]
enum BackendError {
    #[error("{0}")]
    Japanese(#[from] SegmenterError),
    #[error("{0}")]
    Chinese(#[from] SegmenterZhError),
    /// The grammars arrived but are not usable FSTs. `lang` names which
    /// language's pair, because the message is the only thing that says so.
    #[error("the {lang} text-normalization grammars are unusable: {source}")]
    TextNormalization {
        lang: &'static str,
        #[source]
        source: WeTextError,
    },
}

impl BackendError {
    fn code(&self) -> &'static str {
        match self {
            Self::Japanese(error) => error.code(),
            Self::Chinese(error) => error.code(),
            // `dictionary-format` rather than a code of its own: from the
            // caller's side this is the same failure as a decompressed
            // dictionary that will not parse, and the JavaScript side's
            // reason-to-message table already has an arm for it.
            Self::TextNormalization { .. } => "dictionary-format",
        }
    }
}

/// A failure, as the JavaScript wrapper sees it.
///
/// An `Error` rather than the bare string wasm-bindgen would throw for
/// `JsValue::from_str`: the wrapper has to tell a network failure from a corrupt
/// file to pick the right message, and a `code` property is a
/// contract the message text is not. The message keeps the same code as a
/// prefix, so a log line says which failure it was without a lookup table.
fn thrown_error(code: &str, message: &str) -> JsValue {
    let thrown = js_sys::Error::new(message);
    let _ = js_sys::Reflect::set(
        &thrown,
        &JsValue::from_str("code"),
        &JsValue::from_str(code),
    );
    thrown.into()
}

fn dictionary_error(error: DictionaryError) -> JsValue {
    thrown_error(error.code(), &error.to_string())
}

fn backend_error(error: BackendError) -> JsValue {
    thrown_error(error.code(), &error.to_string())
}

fn phonemize_error(error: PhonemizeError) -> JsValue {
    thrown_error(error.code(), &error.to_string())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    /// One shipped dictionary asset, still compressed.
    fn asset(name: &str) -> Vec<u8> {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../public/dictionaries")
            .join(format!("{name}.bin.zst"));
        std::fs::read(&path).unwrap_or_else(|error| {
            panic!(
                "no dictionary at {} ({error}); run scripts/setup/setup-lindera-dict.sh",
                path.display()
            )
        })
    }

    /// The production `prepare` flow for Japanese: declare, load, finish.
    fn prepared_japanese() -> Phonemizer {
        let mut phonemizer = Phonemizer::new();
        let names = phonemizer
            .required_dictionaries("kokoro-v1", "ja-JP")
            .expect("kokoro-v1 speaks ja");
        for name in names {
            phonemizer
                .load_dictionary(&name, &asset(&name))
                .unwrap_or_else(|_| panic!("{name} loads"));
        }
        phonemizer
            .finish_loading()
            .expect("every declared dictionary arrived");
        phonemizer
    }

    fn japanese_options() -> PhonemizeOptions {
        PhonemizeOptions {
            vocab: "kokoro-v1".to_string(),
            lang: "ja-JP".to_string(),
        }
    }

    #[test]
    fn building_the_japanese_segmenter_releases_its_container() {
        let mut phonemizer = prepared_japanese();

        // The assertion this test exists for: the 190 MB tar is not still
        // resident under the name it was loaded as. `get` is the same accessor
        // `build_backends` read it through.
        assert!(
            phonemizer.dictionaries.get(UNIDIC_JA).is_none(),
            "the container is still held after the segmenter was built"
        );

        // Releasing is only safe because lindera owns its copy of the nine
        // components — so the pipeline has to still work.
        let result = phonemizer
            .phonemize_with("学校", &japanese_options())
            .expect("the segmenter built from the released container still reads");
        assert!(!result.phonemes.is_empty(), "{result:?}");

        // And the second `prepare` a voice switch causes must neither fail nor
        // re-decompress. Garbage stands in for the asset: a `load` that decoded
        // it would reject it, which is the cost this pins away (34 MB of fetch
        // and 190 MB of decoding, for bytes that would be dropped again).
        let names = phonemizer
            .required_dictionaries("kokoro-v1", "ja-JP")
            .expect("kokoro-v1 speaks ja");
        for name in &names {
            phonemizer
                .load_dictionary(name, b"not a frame at all")
                .expect("already arrived");
        }
        phonemizer
            .finish_loading()
            .expect("the consumed names still count as arrived");

        assert!(phonemizer.dictionaries.get(UNIDIC_JA).is_none());
        assert!(phonemizer
            .phonemize_with("学校", &japanese_options())
            .is_ok());
    }

    /// A span over `phoneme_start..phoneme_end`; the input range is not what
    /// these tests are about.
    fn span(phoneme_start: usize, phoneme_end: usize) -> PhonemeSpan {
        PhonemeSpan {
            char_start: 0,
            char_end: 1,
            phoneme_start,
            phoneme_end,
        }
    }

    #[test]
    fn spans_move_onto_the_offsets_the_repair_produced() {
        // `ɚ` → `əɹ`: two characters where there was one, so everything after it
        // shifts right by one.
        let offsets = [(0, 1), (1, 2), (2, 4), (4, 5)];

        let moved = move_spans(vec![span(0, 2), span(2, 3)], &offsets);

        assert_eq!(moved, vec![span(0, 2), span(2, 4)]);
    }

    #[test]
    fn a_span_that_does_not_fit_the_offsets_is_dropped_rather_than_indexed() {
        let offsets = [(0, 1), (1, 2)];

        // In range; ends past the string; starts past it; and empty, whose
        // `phoneme_end - 1` used to underflow before it could be out of bounds.
        let moved = move_spans(
            vec![span(0, 2), span(1, 9), span(7, 8), span(0, 0)],
            &offsets,
        );

        assert_eq!(moved, vec![span(0, 2)]);
    }

    /// The error chain is `Error::source()`-walkable rather than a bag of
    /// strings: a caller that wants the cause (the FST name that was missing, the
    /// component that failed) can reach it without parsing the message.
    #[test]
    fn a_phonemize_error_keeps_the_cause_it_was_built_from() {
        let error = PhonemizeError::from(PipelineError::Numerals(tn::NoReader::NoEngine));
        assert!(std::error::Error::source(&error).is_some());

        let failed = tn::NoReader::Failed(WeTextError::FstNotFound("en/tn/tagger.fst".into()));
        assert!(std::error::Error::source(&failed).is_some());

        // And the vocabulary gate's error is a `VocabError`, not a message.
        let error = PhonemizeError::from(VocabError {
            vocab: Vocab::V1_0,
            characters: vec!['A'],
            phonemes: "A".to_string(),
        });
        assert!(std::error::Error::source(&error).is_some());
    }

    /// The English backend's failure is kept, not collapsed into `None`.
    ///
    /// The embedded dictionary builds in every shipped configuration, so this
    /// asserts the healthy half of the cell: the error slot exists and is empty
    /// after the same lazy build a sentence would trigger.
    #[test]
    fn the_english_backend_keeps_its_build_error() {
        let phonemizer = Phonemizer::new();
        assert!(phonemizer.english().is_some());
        assert!(phonemizer.english_build_error().is_none());
    }
}
