//! The chain: text in, phonemes out.
//!
//! One function per `(frontend, lang)` pair today, because what a language needs
//! is what differs: [`phonemize_ja`] has a dictionary to segment with,
//! [`phonemize_en`] does not, and only [`phonemize_zh`] has word boundaries to
//! respect and a Latin run to hand to another language's engine. The steps around
//! those differences are the same on all three sides, and the order they run in is
//! the same too — see [`phonemize_ja`].
//!
//! All three share one step: [`crate::tn::normalize`] runs the vendored WeText
//! engine on the sentences that need it. There is no hand-written reader for any
//! of the three languages, so when no engine was built — or the engine fails on
//! a sentence — the sentence is declined ([`crate::tn::NoReader`]) rather than
//! read with its numerals missing. What is left language-specific about it is
//! *where* in the sequence it runs — which is the caller's business and not the
//! step's.

use std::borrow::Cow;
use std::iter::once;

use crate::canonical;
use crate::g2p::en::{EnglishError, EnglishG2p};
use crate::g2p::ja::ipa::{fix_numeral_sound_changes, kana_to_ipa};
use crate::g2p::ja::segmenter::{SegmenterError, SegmenterJa};
use crate::g2p::zh::pinyin::{ChinesePinyin, PinyinError};
use crate::g2p::zh::segmenter::{SegmenterZh, SegmenterZhError};
use crate::g2p::zh::text as zh_text;
use crate::g2p::zh::text::{SpannedZhRun, ZhRun};
use crate::g2p::zh::tone_sandhi;
use crate::provenance::SpannedText;
use crate::text::{
    collapse_whitespace_with_map, keep_punctuation, normalize_ja_punctuation_spanned,
    normalize_punctuation_spanned, segment_japanese_spanned, segment_text_spanned,
    to_half_width_spanned, ScriptRun, SpannedRun,
};
use crate::tn::{self, Normalizer as WeTextNormalizer};
use crate::types::PhonemeSpan;

/// Why text could not be turned into phonemes.
#[derive(Debug, thiserror::Error)]
pub enum PipelineError {
    /// The Japanese segmenter failed.
    #[error("{0}")]
    Segmenter(#[from] SegmenterError),
    /// The Chinese segmenter failed.
    #[error("{0}")]
    ZhSegmenter(#[from] SegmenterZhError),
    /// The Chinese readings or the word grouping failed.
    #[error("{0}")]
    Pinyin(#[from] PinyinError),
    /// The English backend failed.
    #[error("{0}")]
    English(#[from] EnglishError),
    /// The sentence has numerals and the engine did not read them.
    ///
    /// [`tn::NoReader`] carries why: no engine was built — a caller that never
    /// called `prepare`, a build whose assets did not arrive — or the engine itself
    /// gave up on this sentence. There is no hand-written reader behind it for any
    /// of the three languages, so a numeral the engine does not read is a numeral
    /// nobody reads, and declining the sentence is the point: reading it without
    /// the numerals is the failure this step exists to prevent.
    ///
    /// `PhonemizeError` splits the two cases, because they do not have the same
    /// fix: a missing engine is one `prepare` away from working and is reported as
    /// such, and a failed one is nobody's to fix.
    #[error("{0}")]
    Numerals(#[source] tn::NoReader),
}

impl PipelineError {
    /// A stable code for the JavaScript side.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Segmenter(error) => error.code(),
            Self::ZhSegmenter(error) => error.code(),
            Self::Pinyin(error) => error.code(),
            Self::English(error) => error.code(),
            Self::Numerals(_) => "numerals-unreadable",
        }
    }
}

/// The numeral step, with its one failure lifted into this module's error type.
///
/// `tn::normalize` fails for exactly one reason now — the engine did not write the
/// numerals, either because none was built or because it gave up on this sentence
/// ([`tn::NoReader`]) — and every pipeline has to say so rather than continue: the
/// sentence would otherwise be read with the characters the engine was needed for
/// missing from it, which is the failure this whole stage exists to prevent.
/// **There is no reader to fall back to for any of the three languages** (the
/// hand-written ones were deleted, English's and then Chinese's and Japanese's),
/// so this is a real failure path in all three pipelines and not a formality.
fn read_numerals<'a>(
    text: &'a str,
    lang: tn::Lang,
    engine: Option<&WeTextNormalizer>,
) -> Result<tn::Normalized<'a>, PipelineError> {
    tn::normalize(text, lang, engine).map_err(PipelineError::Numerals)
}

/// Phonemes, and what was left out to get them.
///
/// The warnings are the second half of the answer rather than a log line,
/// because everything they describe is audible: a run that produced no phonemes
/// contributes nothing to the sentence, and a missing word is the failure mode
/// this pipeline exists to avoid. Nothing here is fatal — a sentence with one
/// word missing still plays — so they travel with the result instead of being
/// returned as an error, and the JavaScript side decides what to do with them.
///
/// **An English warning is all but unreachable.**
/// A Latin run has three chances — the CMU dictionary, the NRL 7948 rules, and
/// the letters, all 26 of which are in the dictionary — so producing nothing takes
/// a run whose every letter is absent from all three. The channel is kept because
/// that is the honest answer for one, and because the other two languages drop
/// runs routinely (a `Han` run in an English sentence).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Phonemized {
    /// Exactly what goes into the tokenizer.
    pub phonemes: String,
    /// One entry per distinct warning: the same gap named twice is one entry.
    pub warnings: Vec<String>,
    /// Where each word's phonemes came from, when the pipeline could trace
    /// them. `None` is the honest answer for a sentence whose numerals the
    /// engine rewrote, and for one whose per-word mapping did not reproduce
    /// the phonemes byte for byte; see [`Accumulator::push_words`].
    pub spans: Option<Vec<PhonemeSpan>>,
}

/// One word's phonemes: the input range it came from (UTF-16, `None` when the
/// rewrite made it untraceable) and its half-open character range in the part
/// being pushed.
type SpannedWord = (Option<(u32, u32)>, (usize, usize));

/// What a pipeline has read so far, and what it had to leave out.
///
/// All three pipelines accumulate the same two things in the same way. A Latin run
/// that produces nothing is warned about rather than dropped silently, and
/// [`Self::finish`] is the one place every pipeline ends, warning deduplication
/// included.
#[derive(Default)]
struct Accumulator {
    parts: Vec<String>,
    warnings: Vec<String>,
    /// One entry per word whose phonemes were traced to the input, recorded
    /// against the parts as they are concatenated — [`Self::finish`] is what
    /// turns them into offsets in the final string.
    spans: Vec<PhonemeSpan>,
    /// Characters accumulated so far, so a span's phoneme offsets can be
    /// recorded without re-reading the parts.
    phonemes_len: usize,
}

impl Accumulator {
    /// Keep a run's phonemes, in the order the runs came in.
    fn push(&mut self, phonemes: String) {
        self.phonemes_len += phonemes.chars().count();
        self.parts.push(phonemes);
    }

    /// Keep a run's phonemes and record where each of its words came from.
    ///
    /// `words` is one entry per word: `(input range, phoneme range)`, the input
    /// range in UTF-16 units of the original text (what [`SpannedText`]
    /// tracks) and the phoneme range in characters of `phonemes`, the string
    /// being pushed. Offsets into the *final* phonemes string are
    /// [`Self::finish`]'s job, because the final collapse is what moves them.
    ///
    /// A word the pipeline could not trace to one input range contributes no
    /// entry, which is how a sentence loses its timings word by word instead of
    /// whole: the words around an unreadable run keep theirs.
    fn push_words(&mut self, phonemes: String, words: Vec<SpannedWord>) {
        let base = self.phonemes_len;
        for (input, (phoneme_start, phoneme_end)) in words {
            let Some((char_start, char_end)) = input else {
                continue;
            };
            self.spans.push(PhonemeSpan {
                char_start: char_start as usize,
                char_end: char_end as usize,
                phoneme_start: base + phoneme_start,
                phoneme_end: base + phoneme_end,
            });
        }
        self.push(phonemes);
    }

    /// Record something the sentence had to leave out.
    fn warn(&mut self, warning: String) {
        self.warnings.push(warning);
    }

    /// Read a Latin run through the English backend, or warn that it produced
    /// nothing.
    ///
    /// `english` is `None` when the backend could not be built at all; the run
    /// then contributes nothing and the warning is the honest answer, because
    /// one unusable word must not cost the caller the sentence around it. A run
    /// that produced phonemes contributes one span: a Latin run is one word by
    /// construction (the segmenter sends every space to an `other` run), and
    /// its whole reading came from that word.
    fn push_latin(
        &mut self,
        run_text: &str,
        english: Option<&EnglishG2p>,
        input: Option<(u32, u32)>,
    ) -> Result<(), PipelineError> {
        let phonemes = match english {
            Some(english) => english.phonemize(run_text)?,
            None => String::new(),
        };

        if phonemes.is_empty() {
            self.warnings.push(no_pronunciation(run_text));
        } else if input.is_some_and(|(start, end)| start < end) {
            let phoneme_end = phonemes.chars().count();
            self.push_words(phonemes, vec![(input, (0, phoneme_end))]);
        } else {
            // An untraceable range: pushed, but not highlighted.
            self.push(phonemes);
        }

        Ok(())
    }

    /// The sentence, with the steps every pipeline ends with.
    ///
    /// The collapse is where a span's phoneme offsets stop being about the
    /// parts and start being about the final string: whitespace the collapse
    /// removes has no position to map to, so a span is dropped when its start
    /// was whitespace (a span never starts on one, but the filter is what makes
    /// that true rather than assumed) and its end is the first surviving
    /// character after it — a word's phonemes end where the next thing begins,
    /// whatever happened to the space between them.
    fn finish(self) -> Phonemized {
        let joined = self.parts.concat();
        let (phonemes, remap, length) = collapse_whitespace_with_map(&joined);
        let spans = if self.spans.is_empty() {
            None
        } else {
            let spans: Vec<PhonemeSpan> = self
                .spans
                .into_iter()
                .filter_map(|span| {
                    let phoneme_start = remap.get(span.phoneme_start).copied().flatten()?;
                    let phoneme_end = remap[span.phoneme_end.min(remap.len())..]
                        .iter()
                        .filter_map(|mapped| *mapped)
                        .next()
                        .unwrap_or(length);
                    (phoneme_end > phoneme_start).then_some(PhonemeSpan {
                        phoneme_start,
                        phoneme_end,
                        ..span
                    })
                })
                .collect();
            if spans.is_empty() {
                None
            } else {
                Some(spans)
            }
        };

        Phonemized {
            phonemes,
            warnings: dedupe_warnings(self.warnings),
            spans,
        }
    }
}

/// Japanese text to IPA, for the v1.0 frontend.
///
/// The order of the steps is load-bearing:
///
/// 1. **Punctuation first**, because it decides where the pauses are, because the
///    comma-to-period rewrite has to happen before anything reads the text as
///    words, and because `・` has to stop being a character the dictionary and the
///    tokenizer disagree about
///    ([`normalize_ja_punctuation`] says what it becomes and why).
/// 2. **Numerals before the dictionary**, not after: a digit belongs to no script
///    the segmenter knows, so it would land in the `other` run and be dropped as
///    punctuation — unheard, and silently. Reading them as kanji here also keeps
///    a numeral in the same Han run as what it counts, which is what decides how
///    that reads (「年」 alone is とし, 「二十二年」 is ネン).
///
///    The reading is [`crate::tn::japanese`]'s, applied to the punctuation-mapped
///    text — the order above is what it has always been, so the grammar sees `,`
///    where the source had `、`. That is not the Python reference's input, and it
///    is the one place this pipeline departs from it; the readings are pinned in
///    `tests/wetext_ja.rs` and the whole-pipeline effect in `tests/ja_pipeline.rs`.
///    It used to be the deleted reader's reading, which the same tests now record
///    the differences from.
/// 3. **Then split into runs, with the kanji and kana runs kept together**, because
///    each run takes a different route from here. This split is a *routing*
///    decision, not a word boundary: it is deliberately not [`segment_text`]'s,
///    which separates Han from kana. Japanese passes each of these runs to the
///    dictionary, so a run has to be a word or a sequence of words — 詳しい is a
///    Han character followed by a kana run, and read one run at a time it loses
///    its opening character (詳 alone is ツマビラカ, not クワシー), while
///    語る becomes カタリ + ル, a different word. Latin, digits and marks are not
///    handed to the dictionary at all, which is also what keeps the space after a
///    comma: lindera swallows whitespace the way MeCab does.
/// 4. **Then read each run out as katakana** and map that to IPA, a `Latin` run
///    through the English backend, and anything else through
///    [`keep_punctuation`]. A kanji the dictionary does not know survives this
///    step as itself — the segmenter falls back to the surface form — and the
///    vocabulary would then refuse the whole sentence. It is dropped here
///    instead, with a warning naming the characters, so one unread name does
///    not silence the sentence around it.
///
/// Steps 1 and 3 were first checked against the OpenJTalk chain, which is the
/// one Kokoro's Japanese voices were trained with. UniDic does not reproduce it
/// everywhere: the same sentences through `pyopenjtalk` read 詳しい as クワシイ
/// and 語る as カタル, while this dictionary reads 詳しい as クワシー.
/// `tests/fixtures/ja-reference.json` records what this crate produces, and
/// `scripts/check/check-ja-reference.py` reports where that disagrees with
/// OpenJTalk.
///
/// # Latin runs go to the English dictionary
///
/// A `Latin` run is one alphabetic word — `segment_text` sends every space and
/// every apostrophe to an `other` run — and it is phonemized by `english`, which
/// spells it out when it is all capitals and looks it up otherwise.
///
/// **A mixed-case word the English dictionary does not have is read by rule.**
/// Spelling it out (`Kokoro` → K-O-K-O-R-O) is not good enough, and handing it
/// to espeak is worse: espeak invents a pronunciation, and inventing one is how
/// it reads `RAG` as the word "rag". The letter-to-sound rules of NRL Report
/// 7948, which HeadTTS uses for the same job
/// ([`headtts_en`](crate::g2p::en::headtts)), are the middle road — the run is
/// neither dropped nor spelled. An initialism is still spelled and still cannot
/// be dropped: it is read from single letters, and all 26 of them are in the
/// dictionary.
///
/// `english` is `None` when the backend could not be built at all, which is a
/// broken build rather than a normal state: the dictionary is compiled in. It is
/// still not fatal here, because one unusable English word must not cost the
/// user the Japanese sentence around it.
///
/// `tn` is the vendored WeText engine, built by `finish_loading` from the two
/// grammars the dictionary protocol fetched ([`crate::tn::japanese`]). It is
/// optional for the reason [`crate::tn`] gives: a caller that never called
/// `prepare` has no engine, and a sentence with nothing in it for the numeral step
/// goes through unchanged. A sentence that *does* need one is a failure
/// ([`tn::NoReader`]) — there is no hand-written reader behind this pipeline any
/// more.
pub fn phonemize_ja(
    text: &str,
    segmenter: &SegmenterJa,
    english: Option<&EnglishG2p>,
    engine: Option<&WeTextNormalizer>,
) -> Result<Phonemized, PipelineError> {
    let folded = canonical::fold_spanned(text, tn::Lang::Ja);
    let normalized = normalize_punctuation_spanned(folded);
    let punctuated = normalize_ja_punctuation_spanned(normalized);
    let with_numerals = read_numerals(punctuated.text(), tn::Lang::Ja, engine)?;
    let tn_unchanged = with_numerals.text.as_ref() == punctuated.text();

    let mut accumulator = Accumulator::default();
    // `engine_ran` is the engine's own answer, not "an engine exists": a
    // Japanese sentence with no numeral in it never reaches the tagger
    // (`should_normalize`), and reporting that as "no path" was a warning on
    // ordinary text. `tn_unchanged` is the comparison the warning needs; it is
    // already here because `spell_digits_spanned` asks the same question.
    report_unread(
        &mut accumulator,
        &with_numerals.text,
        tn_unchanged,
        &with_numerals.text,
        with_numerals.engine_ran,
    );

    // Anything the engine did not read is spelled so it is still audible; the
    // alternative is the digit reaching `keep_punctuation` and disappearing.
    // A rewrite the engine made is aligned back to the input character by
    // character (`SpannedText::aligned`), so the words it left verbatim stay
    // traceable and only the engine's own output loses its span.
    let spelled = spell_digits_spanned(
        if tn_unchanged {
            punctuated
        } else {
            SpannedText::aligned(&punctuated, &with_numerals.text)
        },
        tn::Lang::Ja,
    );
    let runs = segment_japanese_spanned(&spelled);

    for spanned in runs {
        let SpannedRun { run, start } = spanned;
        match run {
            ScriptRun::Han(run_text) | ScriptRun::Kana(run_text) => {
                // The numeral sound changes are applied to the whole run rather
                // than to each word, because that is where they apply: 三百 is
                // two words to the dictionary and one sound change to the
                // language.
                //
                // A `Han` run here is a word the dictionary had no pronunciation
                // for — `segment_japanese` merges the two kinds, so this arm is
                // only reached by what `segment_text` would have called Han.
                //
                // **The reading is taken twice.** The run's phonemes come from
                // the whole-run reading, unchanged. The word spans come from a
                // per-token reading, and they are only kept when the per-token
                // mapping reproduces the run's phonemes exactly — a sound
                // change crossing a token boundary (サンヒャク over 三 and 百)
                // is the one way it would not, and the run then keeps a single
                // span over all of its words instead of spans that would point
                // at the wrong phonemes.
                let pieces = segmenter.read_as_katakana_pieces(&run_text)?;

                // The run's reading is the tokens' contributions concatenated —
                // `read_as_katakana`'s answer, taken apart. The unread kanji are
                // asked once of the whole reading, so the warning names every
                // kanji the run could not read, exactly as before; the per-token
                // readings are only for the spans.
                let katakana: String = pieces.iter().map(|piece| piece.reading.as_str()).collect();
                let (run_readable, unread) = split_unread_kanji(&katakana);
                if !unread.is_empty() {
                    accumulator.warn(unread_kanji(&unread));
                }
                let readable_pieces: Vec<String> = pieces
                    .iter()
                    .map(|piece| split_unread_kanji(&piece.reading).0)
                    .collect();

                let run_phonemes = kana_to_ipa(&fix_numeral_sound_changes(&run_readable));

                if run_phonemes.is_empty() {
                    continue;
                }

                let mut words = Vec::new();
                let mut per_piece = String::new();
                let mut phoneme_at = 0usize;
                for (piece, readable) in pieces.iter().zip(&readable_pieces) {
                    let piece_phonemes = kana_to_ipa(&fix_numeral_sound_changes(readable));
                    let piece_len = piece_phonemes.chars().count();
                    if piece_len > 0 {
                        let input = spelled.char_range(
                            start + piece.start,
                            start + piece.start + piece.surface_len,
                        );
                        if input.is_some_and(|(begin, end)| begin < end) {
                            words.push((input, (phoneme_at, phoneme_at + piece_len)));
                        }
                    }
                    phoneme_at += piece_len;
                    per_piece.push_str(&piece_phonemes);
                }

                if per_piece == run_phonemes {
                    accumulator.push_words(run_phonemes, words);
                } else {
                    // The per-token reading disagrees with the run's, so the
                    // word boundaries in the phonemes are unknown. One span for
                    // the whole run is the honest coarse answer.
                    let input = spelled.char_range(start, start + run_text.chars().count());
                    if input.is_some_and(|(begin, end)| begin < end) {
                        let phoneme_end = run_phonemes.chars().count();
                        accumulator.push_words(run_phonemes, vec![(input, (0, phoneme_end))]);
                    } else {
                        accumulator.push(run_phonemes);
                    }
                }
            }
            ScriptRun::Latin(run_text) => {
                let input = spelled.char_range(start, start + run_text.chars().count());
                accumulator.push_latin(&run_text, english, input)?
            }
            ScriptRun::Other(run_text) => accumulator.push(keep_punctuation(&run_text)),
        }
    }

    Ok(accumulator.finish())
}

/// English text to IPA, for the v1.0 frontend.
///
/// The same four steps as [`phonemize_ja`], in the same order and for the same
/// reasons, with the numeral step done by a weighted-FST engine when one is
/// available:
///
/// 1. **Normalize punctuation**.
/// 2. **Expand numerals before segmentation.** A digit belongs to no script the
///    segmenter knows, so it would land in the `other` run and be dropped as
///    punctuation — unheard, and silently. This is the step that keeps `I have 3
///    cats` from losing the 3, and it is why this function could not be written
///    before it: the CMU dictionary skips a digit rather than reading it, so a
///    whole English sentence used to be a regression against espeak, which reads
///    the number out.
/// 3. **Then split into script runs.**
/// 4. **Then read each run out.** A `Latin` run goes to `english`, and an `other`
///    run keeps only the punctuation Kokoro can use.
///
/// # Numerals: the engine, or nothing
///
/// `tn` is the vendored WeText engine, built by `finish_loading` from the two
/// grammars the dictionary protocol fetched ([`crate::tn`]).
/// The engine is there because a hand-written reader is not a reader of
/// anything but a number: the one this copy had produced the letters `T H I R T Y
/// P M` for `3:30pm`, dropped the `%` of `50%` entirely, and turned `1st` into an
/// "onest". The engine reads all of those — and dates, money and abbreviations
/// with them — as the entities they are.
///
/// **English has no hand-written reader, and that is what this signature is
/// about.** The reader it had (`num2words`, 60 KB of the release wasm, measured
/// by building the module with and without it) read the same cardinals as the
/// engine and a worse remainder, so it was removed rather than kept beside it —
/// see [`crate::tn::engine`] for the reader it replaced. What that costs is the
/// one case this function cannot paper over: a sentence with something in it for
/// the engine that the engine did not read — because there is no engine, or
/// because it failed on this sentence — has no second reading to fall back to.
/// Reading it anyway would drop the numerals out of the IPA (`I have 3 cats` →
/// `aɪ hæv kˈæts`, the bug this stage exists to close), so the sentence is
/// declined instead ([`PipelineError::Numerals`]) and `PhonemizeError` reports
/// it as a missing dictionary, which is what `prepare` is for.
///
/// Nothing else about `tn`'s optionality changed: a sentence with no digit, symbol
/// or abbreviation in it is skipped by the gate and phonemized with no engine at
/// all, so *English needs no dictionary for its phonemes* is still true of
/// everything except the entities.
///
/// **A bare integer used to come out wrong, and that was this copy's bug, not
/// the grammar's.** An unqualified `123` came out `one two three`,
/// which was written up as the engine choosing between equal-cost readings. It
/// was not: the grammar's cheapest reading is `one hundred and twenty three`,
/// and `rustfst::shortest_path` — which assumes non-negative arc weights and
/// these grammars have `-0.0001` ones — was returning a more expensive path.
/// `src/tn/wetext/text_normalizer.rs` now computes the true minimum.
/// `1000` is still `ten hundred`, and that one *is* the grammar: the tagger reads
/// it as a year, where `ten hundred` and `one thousand` cost the same and the
/// Python reference picks `ten hundred` too. `tests/wetext_en.rs` pins the
/// readings, and `src/tn/wetext/README.md` has the tables.
///
/// # The gate, and why it is in front of the engine
///
/// [`crate::tn::needs_normalization`] decides whether the engine is consulted at
/// all, and a `false` means the text goes on unchanged. The reason is speed and
/// only speed: the tagger FST is 92% of the engine's cost and upstream's English
/// TN runs it on every sentence whatever the sentence contains
/// (`should_normalize` applies its digit test only to the other two languages).
/// Measured, the gate is 2.8 µs for 950 characters against 43 ms for the
/// composition it skips.
///
/// **It is a filter, not a second opinion about what needs normalizing**, and
/// `tests/tn_gate.rs` is what keeps it from becoming one: a skip has to imply
/// that the tagger found nothing but its two pass-through classes, that the whole
/// engine would have returned the text unchanged, and that the phonemes do not
/// depend on whether the engine was asked. Where it is still wrong — the
/// grammar's whitelist is 3,050 strings with no shape to recognise — this gate
/// skips 1,127 of them and 182 of those change the phonemes.
///
/// # What is dropped
///
/// A `Han` or `Kana` run is dropped rather than read: this is the English
/// pipeline, so `hello 世界` is English text with a word in a script this
/// frontend has no reading for, and a character Kokoro cannot use is worth less
/// than the sentence around it. Nothing else here is silent: a word the CMU
/// dictionary does not have is read by the NRL 7948 rules, and spelled out letter
/// by letter only if those read it as a consonant cluster with no vowel
/// (see [`EnglishG2p::phonemize`]).
///
/// # Known gap: an apostrophe splits a word
///
/// `segment_text` sends `'` and `-` to an `other` run, so `don't` reaches the
/// dictionary as `don` and `t`, and the `t` is then read as the letter
/// (`dˈɑn'tˈiː`). A hyphen has the same shape and a benign outcome — `well-known`
/// is read as the two words it is made of — but a contraction is one word and is
/// not. Neither can show up in the Latin runs of a Japanese sentence, where a run
/// is one word by construction, so a whole English sentence is what exposes it.
/// The fix belongs in the shared segmenter and not here: the Japanese side splits
/// on the same rule, and the two have to agree on what a run is before their
/// output can be compared.
///
/// `english` is `None` when the backend could not be built at all, which is a
/// broken build rather than a normal state: the dictionary is compiled in. It is
/// still not fatal here, because one unusable English word must not cost the
/// user the sentence around it.
pub fn phonemize_en(
    text: &str,
    english: Option<&EnglishG2p>,
    engine: Option<&WeTextNormalizer>,
) -> Result<Phonemized, PipelineError> {
    let folded = canonical::fold_spanned(text, tn::Lang::En);
    let normalized = normalize_punctuation_spanned(folded);
    let with_numerals = read_numerals(normalized.text(), tn::Lang::En, engine)?;
    let tn_unchanged = with_numerals.text.as_ref() == normalized.text();

    let mut accumulator = Accumulator::default();
    // English only enters the engine when its own cheap gate says so; a skip is
    // not a "no path" and must not be reported as one. The engine reports that
    // itself, so this is the gate's answer and not a second evaluation of it.
    report_unread(
        &mut accumulator,
        &with_numerals.text,
        tn_unchanged,
        &with_numerals.text,
        with_numerals.engine_ran,
    );

    // A rewrite the engine made is aligned back to the input character by
    // character (`SpannedText::aligned`), so the words it left verbatim stay
    // traceable and only the engine's own output loses its span.
    let spelled = spell_digits_spanned(
        if tn_unchanged {
            normalized
        } else {
            SpannedText::aligned(&normalized, &with_numerals.text)
        },
        tn::Lang::En,
    );
    let runs = segment_text_spanned(&spelled);

    for spanned in runs {
        let SpannedRun { run, start } = spanned;
        match run {
            ScriptRun::Latin(run_text) => {
                let input = spelled.char_range(start, start + run_text.chars().count());
                accumulator.push_latin(&run_text, english, input)?
            }
            ScriptRun::Other(run_text) => accumulator.push(keep_punctuation(&run_text)),
            ScriptRun::Han(_) | ScriptRun::Kana(_) => {}
        }
    }

    Ok(accumulator.finish())
}

/// Whether the Mandarin tone rules run, for [`phonemize_zh`].
///
/// # Why this is a parameter and not a constant
///
/// The rules move the Chinese output away from what the JavaScript frontend
/// produced, on purpose. That old output is what the listening tests were run
/// against, and the parity corpus in
/// `crates/phonemize/tests/fixtures/zh-frontend-parity.json` is the JavaScript
/// string for 47 sentences — so there has to be a way to produce it again, or
/// the corpus stops being a test of anything and the change stops being
/// reversible. [`ToneRules::Off`] is that way, and it reproduces the frozen
/// JavaScript pipeline exactly.
///
/// **The argument against `On` is the v1.0 voices' training distribution**, and
/// the choice is the caller's because only the caller knows which voice is
/// playing:
///
/// > 我们用的是 v1.0 的 IPA tokenizer … v1.0 的 8 个中文音色在官方 `VOICES.md` 里
/// > 评级 D，训练时用的 G2P 就是 misaki 的 legacy 路径——那条路径本身不做变调、
/// > 不做儿化。模型学到的映射是「原调音素序列 → 实际变调的音频」。我们加变调/儿化
/// > 等于偏离训练分布。
///
/// What answers that argument is that the model barely reacts to a tone:
/// changing one tone arrow moves a syllable's median pitch by a few Hz, so the
/// deviation is close to inaudible. `Off` is not the unmodified tones either —
/// the dictionary the readings come from is inconsistent about the 一/不 sandhi,
/// applying it to 166 of its 294 一/不 entries and leaving the other 128 alone —
/// so no setting of these rules aligns with the legacy output. `lib.rs` passes
/// `On` today — the user asked for these rules in production — and the A/B is a
/// one-word change there.
///
/// **No `Default`.** There is no default: `On` for the v1.0 voices is a decision
/// with an argument against it, and `#[derive(Default)]` is how that argument
/// gets lost. Every caller names one of the two.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToneRules {
    /// Apply the third-tone, 一/不, neutral-tone and erhua rules.
    On,
    /// Read the tones `pinyin-pro` gives, one tone per character.
    Off,
}

impl ToneRules {
    /// Whether these are the rules that run.
    pub fn are_on(self) -> bool {
        matches!(self, Self::On)
    }
}

/// Chinese text to IPA, for the v1.0 frontend.
///
/// The same four steps as [`phonemize_ja`], in the same order and for the same
/// reasons, with one of them doing more work:
///
/// 1. **Numerals first.** [`crate::tn::chinese`] turns `123` into 一百二十三 before
///    anything looks at the text, because a digit belongs to no script the
///    segmenter knows: it would land in an `other` run and be dropped as
///    punctuation — unheard, and silently. The JavaScript applies its own reader in
///    the same place, inside the punctuation call:
///    `mapPunctuation(numbersToHan(text))` — that reader is deleted, and
///    [`ToneRules`]'s module and `tests/zh_pipeline.rs` have the list of samples
///    where the engine reads differently.
///
///    The engine reads *context* rather than digits: a year is read digit by digit
///    (`2024年` is 二零二四年, which is how it is said) where the reader read it as
///    a quantity (二千零二十四年). The engine also trims, which the reader
///    deliberately did not; that is invisible here, because
///    [`zh_text::keep_punctuation`] keeps whitespace and
///    [`collapse_whitespace`] is what removes it, at the end either way.
/// 2. **Then punctuation**, [`zh_text::map_punctuation`], which is where the
///    pauses come from. It is not [`normalize_punctuation`]: `chinese.ts` maps
///    the quotation marks to `“ ”` where `common.ts` maps them to `"`, and the
///    tokenizer has all three, so this is a different phoneme string and not a
///    cosmetic one.
/// 3. **Then split into runs** — but with [`zh_text::split_runs`], not
///    [`segment_text`]. The two disagree about `〇` and about kana, and the
///    Chinese one is the one the JavaScript uses; see that module for which
///    difference is audible.
/// 4. **Then read each run out.**
///
/// # A Han run is read a word at a time, and its tones are decided twice
///
/// The syllables are [`ChinesePinyin`]'s, one per character, and the *boundaries*
/// between them are [`SegmenterZh`]'s. Both are needed: misaki writes one space
/// between words and Kokoro was trained on that, so one space per syllable made
/// the model pause inside words (人设, 曾经). A mismatch between the two — the
/// segmenter dropping a character, or the syllable table missing one — is refused
/// rather than guessed at, because either would move a syllable into the
/// neighbouring word.
///
/// `tone_rules` is the second decision about a tone: the
/// first is one per character from `pinyin-pro`, and the second is
/// [`tone_sandhi`], which reads the words and the tags jieba gave them and
/// rewrites the tones that Mandarin does not pronounce as written (`你好` is
/// *ní hǎo*) and drops the 儿 of 玩儿 into the syllable before it. It also decides
/// the *words*, because the reference merges words first and a merged word is a
/// merged word in the spacing too. `ToneRules::Off` is the pipeline before that
/// layer and nothing else; see [`ToneRules`] for why both exist.
///
/// # Latin runs go to the English engine, not to espeak
///
/// This is the one place the Rust pipeline deliberately does not reproduce the
/// JavaScript. `chinese.ts` sends a Latin run to espeak, spelled out letter by
/// letter when it is all capitals; this sends it to [`EnglishG2p`], which is CMU
/// Dict plus a reading rule: espeak invents a pronunciation for a word the
/// dictionary does not have, and inventing one is how it reads `RAG` as the word
/// "rag". The two agree on initialisms and can disagree on a mixed-case word —
/// a deliberate trade, narrowed rather than removed now that both sides read a
/// word the dictionary does not have instead of one of them spelling it. A run
/// that produces nothing at all is warned about, not silently skipped.
///
/// # Whitespace
///
/// [`zh_text::keep_punctuation`] does **not** trim: the runs are concatenated
/// with nothing between them, so a space that `map_punctuation` put after a comma
/// is the only thing separating it from the next word. The single
/// [`collapse_whitespace`] at the end handles the ends of the sentence — which is
/// also what `ChinesePhonemizer.phonemize` does, in the same order.
///
/// `english` is `None` when the backend could not be built at all, which is a
/// broken build rather than a normal state; see [`phonemize_ja`] for why that is a
/// warning and not a failure. `tn` is the vendored WeText engine
/// ([`crate::tn::chinese`]), optional for the reason that module gives: a
/// sentence that needs it is declined rather than read without it. The frozen
/// pre-tone-rules pipeline that the JavaScript parity corpus in
/// `tests/zh_pipeline.rs` is asserted against is [`ToneRules::Off`], not the
/// absence of an engine.
pub fn phonemize_zh(
    text: &str,
    segmenter: &SegmenterZh,
    english: Option<&EnglishG2p>,
    tone_rules: ToneRules,
    engine: Option<&WeTextNormalizer>,
) -> Result<Phonemized, PipelineError> {
    let folded = canonical::fold_spanned(text, tn::Lang::Zh);
    // Read the numerals against the fold's own buffer rather than a copy of it.
    // `read_numerals` borrows its input, and only one of its two answers borrows
    // — the engine's answer is its own `String`. Materializing that here ends the
    // borrow of `folded` before it moves into `aligned`, and costs nothing on the
    // engine path. (This used to be an unconditional
    // `folded.text().to_string()`: one whole-string allocation per Chinese
    // sentence on the hot path, so that a `&str` would outlive its owner.)
    let (numerals, engine_ran) = {
        let with_numerals = read_numerals(folded.text(), tn::Lang::Zh, engine)?;
        let numerals = match with_numerals.text {
            Cow::Owned(text) => text,
            Cow::Borrowed(text) => text.to_string(),
        };
        (numerals, with_numerals.engine_ran)
    };
    let tn_unchanged = numerals.as_str() == folded.text();

    // The fold is *here* and not in `full_to_half`, and the order is what decides
    // it: `map_punctuation` turns `，` into `. ` and `。` into `. ` because that is
    // the pause Kokoro should give them, and the wetext fold would turn both into
    // ASCII punctuation first. Chinese's numeral step has to run before the map —
    // the grammar reads a full-width `．` as a decimal point — so the fold cannot
    // go in front of it either. See `crate::text::to_half_width`.
    // A rewrite the engine made is aligned back to the input character by
    // character (`SpannedText::aligned`), so the words it left verbatim stay
    // traceable and only the engine's own output loses its span. The alignment
    // is against the text the engine was given, and the punctuation map and the
    // width fold run on its output — the same order the plain pipeline has.
    let aligned = if tn_unchanged {
        folded
    } else {
        SpannedText::aligned(&folded, &numerals)
    };
    let normalized = zh_text::map_punctuation_spanned(aligned);
    let half_width = to_half_width_spanned(normalized);

    let chinese = ChinesePinyin::new();
    let mut accumulator = Accumulator::default();
    // The check is on the *half-width* text: a full-width `３` leaves the engine
    // unread and only becomes an ASCII digit here.
    report_unread(
        &mut accumulator,
        &numerals,
        tn_unchanged,
        half_width.text(),
        engine_ran,
    );

    let spelled = spell_digits_spanned(half_width, tn::Lang::Zh);
    let runs = zh_text::split_runs_spanned(&spelled);

    for spanned in runs {
        let SpannedZhRun { run, start } = spanned;
        match run {
            ZhRun::Han(run_text) => {
                // The boundaries first, so that a segmenter that lost a character
                // is reported as that rather than as the syllable table missing
                // one — the same order the JavaScript checks them in. The
                // unreadable characters are the second question and are asked by
                // `complete_readings`, which is where the frozen pipeline asked it
                // too; the tone rules need the readings in hand, so on that
                // path it cannot be asked from inside the syllable lookup.
                //
                // The two branches ask different segmenter methods, and that is
                // deliberate rather than incidental: `Off` must reproduce the
                // frozen pipeline byte for byte, and that pipeline took its
                // boundaries from `word_lengths`. `On` needs the tags, and takes
                // them from the same call. `SegmenterZh` asserts the two agree.
                //
                // The phonemes come out one string per word, and that is where
                // the spans live: word `i`'s phonemes start where the pieces
                // before it end, plus the space that joins them, and its input
                // range is its `char_lengths` characters of the run.
                //
                // The two counts come from the plan and are deliberately *not*
                // the same vector: a word erhua shortened (`玩儿`) has two
                // characters and one syllable, so grouping the phonemes by
                // characters would swallow the next word's syllable and placing
                // the input range by syllables would drop the 儿 and shift every
                // word after it left.
                let (pieces, char_lengths) = if tone_rules.are_on() {
                    let words = segmenter.tagged_words(&run_text)?;
                    let readings = chinese.complete_readings(&run_text)?;
                    let plan = tone_sandhi::plan(&run_text, &words, &readings, segmenter);
                    let pieces = chinese.syllables_to_ipa_word_pieces(
                        &plan.syllables,
                        &plan.word_syllable_lengths,
                        &run_text,
                    )?;
                    (pieces, plan.word_char_lengths)
                } else {
                    let lengths = segmenter.word_lengths(&run_text)?;
                    let pieces = chinese.han_to_ipa_word_pieces(&run_text, &lengths)?;
                    (pieces, lengths)
                };

                let mut words = Vec::new();
                let mut char_at = 0usize;
                let mut phoneme_at = 0usize;
                for (piece, length) in pieces.iter().zip(&char_lengths) {
                    let piece_len = piece.chars().count();
                    if piece_len > 0 {
                        let input = spelled.char_range(start + char_at, start + char_at + length);
                        if input.is_some_and(|(begin, end)| begin < end) {
                            words.push((input, (phoneme_at, phoneme_at + piece_len)));
                        }
                    }
                    char_at += length;
                    phoneme_at += piece_len + 1; // the space the join puts after it
                }

                let phonemes = pieces.join(" ");
                if words.is_empty() {
                    accumulator.push(phonemes);
                } else {
                    accumulator.push_words(phonemes, words);
                }
            }
            ZhRun::Latin(run_text) => {
                let input = spelled.char_range(start, start + run_text.chars().count());
                accumulator.push_latin(&run_text, english, input)?
            }
            ZhRun::Other(run_text) => accumulator.push(zh_text::keep_punctuation(&run_text)),
        }
    }

    Ok(accumulator.finish())
}

/// Digits the engine left behind, spelled so they are still heard.
///
/// The engine normally removes every ASCII digit it sees; this is the fallback
/// for the shapes it has no path for (an engine that returns the sentence
/// unchanged, or a sentence the gate skipped). It runs *after* the engine
/// and never re-enters it — a second pass would make the reading depend on how
/// the sentence was split.
///
/// English spells each digit as a word with a space on both sides, so
/// `3.2` becomes `three . two` rather than `threepointtwo`; Japanese and Chinese
/// write the digit onto what follows them and take no space (`3つ` → `ニつ`).
fn spell_digits_spanned(text: SpannedText, lang: tn::Lang) -> SpannedText {
    if !text.text().chars().any(|c| c.is_ascii_digit()) {
        return text;
    }

    let mut text = text;
    text.map_chars(|ch| match ch.to_digit(10) {
        None => once(ch).collect::<Vec<char>>(),
        Some(digit) => {
            let digit = digit as usize;
            match lang {
                // English spells each digit as a word with a space on both
                // sides, so `3.2` becomes `three . two` rather than
                // `threepointtwo`; Japanese and Chinese write the digit onto
                // what follows them and take no space (`3つ` → `ニつ`).
                tn::Lang::En => format!(" {} ", EN_DIGITS[digit]).chars().collect(),
                tn::Lang::Ja => JA_DIGITS[digit].chars().collect(),
                tn::Lang::Zh => ZH_DIGITS[digit].chars().collect(),
            }
        }
    });
    text
}

const EN_DIGITS: [&str; 10] = [
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
];
const JA_DIGITS: [&str; 10] = [
    "ゼロ",
    "イチ",
    "ニ",
    "サン",
    "ヨン",
    "ゴ",
    "ロク",
    "ナナ",
    "ハチ",
    "キュウ",
];
const ZH_DIGITS: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/// The symbols worth a warning when they survive the engine.
///
/// Currency and mathematics only. A hyphen, a slash or a bracket is ordinary
/// punctuation and would make every sentence with one noisy; these are the ones
/// that carry a reading the engine was supposed to supply. `§` is deliberately
/// absent: it is a *shape* symbol, and since `rules/en_section.py`
/// reads `§3.2` the grammar has a reading for both of its forms (`§` alone is in
/// upstream's whitelist), so a warning here would be noise.
const UNREAD_SYMBOLS: &[char] = &[
    '$', '£', '€', '¥', '₩', '₹', '₽', '₺', '₴', '₦', '₱', '₪', '₫', '₼', '₿', '¢', '±', '×', '÷',
    '=', '≠', '≈', '≤', '≥', '∞', '√', '∑', '∏', '∫',
];

/// Report what the engine left unread, once per code.
///
/// `tn_input` is what the engine was given and `tn_output` what it returned;
/// `checked` is the text the reading actually comes from (the same string for
/// English and Japanese, the half-width fold for Chinese). A no-path is
/// `tn_output == tn_input` on a sentence that went into the engine — the one
/// case where the pipeline would otherwise continue as if nothing happened.
///
/// `engine_ran` is the engine's own report ([`tn::Normalized::engine_ran`]), not
/// whether one was available: a sentence the English gate skipped, or one
/// `should_normalize` declined for Chinese or Japanese, never had a path to find,
/// and saying so would put a warning on ordinary text.
fn report_unread(
    accumulator: &mut Accumulator,
    tn_output: &str,
    tn_unchanged: bool,
    checked: &str,
    engine_ran: bool,
) {
    let mut symbols = String::new();
    for ch in checked.chars() {
        if UNREAD_SYMBOLS.contains(&ch) && !symbols.contains(ch) {
            symbols.push(ch);
        }
    }

    if !symbols.is_empty() {
        accumulator.warn(format!("unread-symbol: {symbols:?}"));
    }

    let has_digit = checked.chars().any(|c| c.is_ascii_digit());
    if engine_ran && tn_unchanged && (has_digit || !symbols.is_empty()) {
        // `tn_output` is the engine's text; when the rewrite changed nothing it
        // is the input too, so the snippet is the same one the caller used to
        // pass separately.
        accumulator.warn(format!("tn-no-path: {}", snippet(tn_output)));
    }
}

/// The first 40 characters, quoted, for a warning a reader can act on.
fn snippet(text: &str) -> String {
    let mut out: String = text.chars().take(40).collect();
    if text.chars().count() > 40 {
        out.push('…');
    }
    format!("{out:?}")
}

/// What the caller is told about a run that produced nothing.
///
/// The word is in the message because that is the only part a reader can act on
/// — it is the word to add to a dictionary, or the word that came out missing.
/// The wording is stable so a test can look for it, and it names the language
/// rather than the mechanism: which engine had no entry is an implementation
/// detail, and the user is looking at an English word in a sentence.
fn no_pronunciation(run: &str) -> String {
    format!("no English pronunciation for {run:?}")
}

/// Kanji the dictionary left in a reading, and the reading without them.
///
/// The segmenter copies an unknown word's surface through, and for a word it
/// does not know that surface is the kanji themselves (kana is shifted to
/// katakana before it gets here). Those characters have no IPA entry, so they
/// would reach the vocabulary gate and fail the sentence. Stripping them is
/// the whole of the recovery: the rest of the reading is unchanged, including
/// the kana that belonged to the same word.
fn split_unread_kanji(reading: &str) -> (String, String) {
    let mut readable = String::new();
    let mut unread = String::new();
    for ch in reading.chars() {
        if is_han(ch) {
            if !unread.contains(ch) {
                unread.push(ch);
            }
        } else {
            readable.push(ch);
        }
    }
    (readable, unread)
}

/// A kanji, by the same ranges the text layer classifies as Han, and by the same
/// function that answers for it ([`crate::unicode::is_han`]).
///
/// This question is asked at the *word* layer rather than the run layer: a reading
/// the dictionary returned can still carry the characters of a word it did not
/// know, and those have no IPA entry. Asking with a second range list is what would
/// let the two answers drift, so there is one list and one function. The ranges
/// include CJK compatibility ideographs, the ideographic marks (〇, 々, 〆) and
/// astral CJK, so an unread version degrades to a warning instead of a silent drop.
fn is_han(ch: char) -> bool {
    crate::unicode::is_han(ch)
}

/// What the caller is told about kanji the dictionary could not read.
///
/// Deduplicated and in order, because the same character twice is one gap in
/// the dictionary, not two. The wording is stable so a test can look for it.
fn unread_kanji(kanji: &str) -> String {
    format!("no Japanese reading for {kanji:?}")
}

/// Collapse identical warnings, keeping the first occurrence.
///
/// A sentence splits into several runs, and the same unknown kanji in two of
/// them is still one gap in the dictionary. Deduplicating per run would report
/// it once per run.
fn dedupe_warnings(warnings: Vec<String>) -> Vec<String> {
    let mut seen = Vec::new();
    for warning in warnings {
        if !seen.contains(&warning) {
            seen.push(warning);
        }
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_latin_runs_are_one_warning() {
        // No backend, so every Latin run produces nothing and is warned about.
        // The same word twice is one gap in the dictionary, not two — the rule
        // the Japanese pipeline already applied, and the one `finish` now applies
        // here too.
        let result = phonemize_en("hello, hello", None, None).expect("phonemizes");

        assert_eq!(result.phonemes, ",");
        assert_eq!(
            result.warnings,
            vec!["no English pronunciation for \"hello\"".to_string()]
        );
    }
}
