//! Chinese readings and the syllable table — the two halves of the Chinese G2P
//! that do not depend on word boundaries.
//!
//! The JavaScript side gets a character's pinyin from `pinyin-pro` and its IPA
//! from a table generated out of misaki. Both are reproduced here, and the port
//! is deliberately literal rather than tidy: `pinyin-pro`'s answer depends on
//! details that look like implementation noise and are not, so the code below
//! follows its steps in its order and the data below is its own data, extracted
//! by `scripts/generate/gen-pinyin-pro-data.mjs` and compiled into the static
//! tables below by `build.rs`.
//!
//! # Where the tables live
//!
//! The four `data/pinyin-*.txt` files are compiled at *build* time into a
//! `PinyinData` in `.rodata`: a 448-word bitmap for `U+3000..=U+9FFF`, a sorted
//! list for the characters outside it, a forward trie over the phrase patterns,
//! and one pool holding every reading those name. Nothing is parsed on first use,
//! so the first Chinese sentence pays no cold start and the module holds no table
//! on the heap — the trade the hash-map version made, and the reason this one
//! keeps its word: `ChinesePinyin::new()` is `Self`.
//!
//! The compiler is shared with the build script by path (`schema.rs` and
//! `compiler.rs`), which is what lets the unit tests compile a miniature
//! dictionary in memory and read it with the same `engine.rs` that reads the
//! shipped table.
//!
//! # Which reading a character gets
//!
//! Not its first one. `pinyin-pro` builds an Aho-Corasick automaton over ~4,200
//! phrase patterns (`DICT2`–`DICT5` plus a numeral rule table), runs a
//! maximum-probability segmentation over the matches, and then reads the chosen
//! phrases out. A character's *first* reading is only the fallback for positions
//! no phrase covers.
//!
//! That is worth stating with a number, because "take the first reading" is the
//! obvious shortcut and it is wrong often enough to be audible: over a corpus of
//! ordinary sentences, 14% of characters differ from what `pinyin-pro` returns.
//! 银行行长 is `yín háng háng zhǎng`, not `yín xíng cháng xíng`; 目的 is `mù dì`,
//! not `mù de`.
//!
//! Three things in the segmentation are easy to get wrong, and all three are
//! reproduced exactly:
//!
//! - **The trie is walked forwards, the DP backwards.** A phrase starts at a
//!   position rather than ending at one, so the patterns that begin at a
//!   character are the trie path below it, in ascending length. Offering them
//!   longest first is the order the reference's automaton produces, and it is
//!   what decides which of two equal-probability segmentations wins.
//! - **Probabilities are compared with a scaled exponent, not as magnitudes.**
//!   `maxProbability` multiplies probabilities along the text, rescales anything
//!   below `1e-300` by `1e300` and counts the rescales in `decimal`, then
//!   compares `(decimal, probability)`. A plain `f64` product would underflow to
//!   zero on a long sentence and every segmentation would tie. **One correction
//!   to the reference:** `pinyin-pro` 3.29.4 gives the unknown-character
//!   candidate `decimal: 0` instead of the suffix's count, so once the suffix has
//!   been rescaled every position before it prefers an unread character to a
//!   phrase (the first 银行行长 of twenty repetitions comes out `xing2 chang2`).
//!   The engine carries the count, as the pattern candidate does;
//!   `a_long_run_keeps_the_phrases_at_its_start` is the case that shows it.
//! - **一, 不, 了 and 々 are read by rule, not from the table.** 一 before a
//!   fourth tone is `yí`; between two of the same character it loses its tone
//!   altogether; 了 with no Chinese character before it is `liǎo`; 々 repeats the
//!   character before it. Those rules live in `pinyin-special.txt`, generated
//!   from `pinyin-pro`'s own table, so that no linguistic constant is restated
//!   in Rust.
//!
//! # Which IPA a syllable gets
//!
//! A table, because that is what misaki — the G2P Kokoro was trained against —
//! does: one syllable at a time, not a phonetic transcription of a word in
//! context. The table stores the IPA with a `0` where the tone goes, and the tone
//! arrives as one of Kokoro's four arrows, which is the only tone encoding its
//! tokenizer has.
//!
//! # What is not here
//!
//! Word boundaries. [`ChinesePinyin::han_to_ipa`] puts one space between
//! syllables, which is what the JavaScript side's `singleSyllableWords` does and
//! what its own tests compare against; [`ChinesePinyin::han_to_ipa_by_words`] is
//! the production spacing and takes the boundaries from jieba as an argument,
//! because the readings and the boundaries come from different places and this
//! module only owns the readings. The punctuation and Latin-run rules around the
//! Han run are [`super::text`]; the numeral step in front of both is the WeText
//! engine ([`crate::tn`]), the hand-written reader this comment used to name having
//! been deleted.

use std::borrow::Cow;

use schema::PinyinData;

/// The compiler, so the tests can compile a miniature dictionary in memory.
#[cfg(test)]
pub(crate) mod compiler;
/// The lookup and segmentation engine over `&PinyinData`.
mod engine;
/// The shape of the compiled tables. Pure `std`, shared with `build.rs`.
pub(crate) mod schema;
/// The tables `build.rs` compiled from `data/pinyin-*.txt`.
mod generated {
    include!(concat!(env!("OUT_DIR"), "/pinyin_generated.rs"));
}

/// `TONE_MAPPING` from `chinese.ts`, indexed by tone number.
///
/// The table's `0` placeholder is replaced with one of these and they are the
/// arrows Kokoro's tokenizer knows — the fold `retone` used to do, kept here as
/// data so the placeholder can be replaced in the same pass that drops the
/// combining mark. The order in the old fold was forced (`˥` is a prefix of
/// `˥˩`), which is what made it four chained `replace` calls; an entry per tone
/// has no such hazard. The neutral tone (5) contributes nothing — a *value*
/// rather than a missing entry, and the difference decides whether a neutral-tone
/// syllable is quietly toneless or rejected. Index 0 is unreachable:
/// `pinyin-pro` numbers the neutral tone `0` and this module maps it to 5 first.
const TONE_ARROWS: [&str; 6] = ["", "→", "↗", "↓", "↘", ""];

/// One syllable, as `pinyin-pro` writes it with `toneType: 'num'`: `ni3`.
///
/// A slice of the generated data, so it is `'static` and free to copy — the
/// segmentation walk moves these around and never allocates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Syllable(&'static str);

impl Syllable {
    /// The syllable and its tone, the way `pinyin-pro` writes it: `ni3`, `le0`.
    ///
    /// A syllable with no tone at all has no digit — see [`Syllable::tone`].
    pub fn as_str(&self) -> &'static str {
        self.0
    }

    /// The syllable without its tone: `ni`, `le`.
    pub fn toneless(&self) -> &'static str {
        split_reading(self.0).0
    }

    /// The tone, as the digit `pinyin-pro` appends.
    ///
    /// `None` means the reading has no tone at all, which is different from the
    /// neutral tone (`Some(0)`). Exactly one reading in the dictionary is like
    /// that: 哼's second reading, `hng`, which has no tone mark and no plain
    /// vowel for `getNumOfTone` to fall back on.
    pub fn tone(&self) -> Option<u8> {
        split_reading(self.0).1
    }
}

/// The syllable as [`Syllable::as_str`] gives it, for a caller that only needs
/// something that reads as text.
impl AsRef<str> for Syllable {
    fn as_ref(&self) -> &str {
        self.0
    }
}

/// Split a *reading* into its toneless part and its tone.
///
/// The tone is the last character **if it is a digit**: `pinyin-pro` appends one
/// for every reading it can number, so the absence of a digit is the encoding for
/// "no tone". No pinyin syllable ends in a digit, so this cannot be ambiguous —
/// and the generator refuses to write one that does.
///
/// This is `getNumOfTone`'s rule. It is deliberately *not* the rule
/// [`syllable_to_ipa`](ChinesePinyin::syllable_to_ipa) uses; see
/// [`split_tone_marker`].
fn split_reading(syllable: &str) -> (&str, Option<u8>) {
    match syllable.char_indices().next_back() {
        Some((index, last)) if last.is_ascii_digit() => {
            (&syllable[..index], Some(last as u8 - b'0'))
        }
        _ => (syllable, None),
    }
}

/// Split a syllable the way `syllableToIpa` does: the last character *is* the
/// tone marker, digit or not.
///
/// A separate rule from [`split_reading`], and the difference is load-bearing
/// rather than an accident of two similar functions. `getNumOfTone` reports a
/// tone it cannot find as `''` — "this reading has none" — while `syllableToIpa`
/// does `Number(syllable.slice(-1))` and `syllable.slice(0, -1)` with no such
/// question asked. For a syllable that has a digit the two agree. For one that
/// does not they disagree about which syllable is missing from the table, and
/// the message has to name the same one the JavaScript does: upstream's own
/// `DICT4` spells 枝大于本 as `zh dà yú běn`, so the syllable is `zh`, the key
/// the JavaScript looks up is `z`, and this reports `z` too.
fn split_tone_marker(syllable: &str) -> (&str, Option<u8>) {
    match syllable.char_indices().next_back() {
        // `to_digit(10)` accepts exactly the ASCII digits `is_ascii_digit`
        // would, and returns the tone in one step. **It is not `Number`'s
        // rule**: `Number('٣')` is 3, `'٣'.to_digit(10)` is `None`, so a
        // non-ASCII digit after the syllable is peeled from the name but yields
        // no tone. The pinyin tables spell tones with ASCII digits only, so
        // every syllable that reaches here agrees with the JavaScript.
        Some((index, last)) => (
            &syllable[..index],
            last.to_digit(10).map(|digit| digit as u8),
        ),
        None => (syllable, None),
    }
}

/// Peel the erhua coda off a syllable, if it has one.
///
/// The tone rules write the coda as an `r` before the tone digit — `wanr2` for
/// 玩儿 — because that is where PaddleSpeech puts it: on the *final*, which for
/// 玩 is `uan`, so the reference has `w` + `uanr2`. The syllable table has no
/// erhua entries and should not grow any: misaki's v1.0 frontend never produced
/// one (it reads 玩儿 as two syllables, `wan2` + `er2`), so an erhua entry would
/// be a syllable transcribed from a model that never saw it. The coda it needs is
/// one character wide and the table already knows it — `ɻ` is what 人 starts
/// with — so the `r` is peeled off here and appended to the IPA instead.
///
/// `er` ends in `r` and is not erhua, and no rule writes `err`.
///
/// **v1.1-zh does this differently.** Its frontend writes a separate `R` phoneme
/// (`an` + `R` + tone, `misaki/zh_frontend.py`), because its vocabulary has `R`
/// and no `ɻ`. When that frontend is ported this function is where the two
/// spellings part company.
fn split_erhua_coda(toneless: &str) -> (&str, bool) {
    match toneless.strip_suffix('r') {
        Some(base) if toneless != "er" => (base, true),
        _ => (toneless, false),
    }
}

/// Why a run of Chinese text could not be turned into IPA.
///
/// Both variants correspond to the JavaScript side's single `UnknownSyllableError`
/// (its "could not read" case is that same class with a sentence in the syllable
/// field). They are separate here because they are separate problems: one is a
/// gap in this table, the other is a character `pinyin-pro` has never seen, and
/// the fix for each is somewhere else.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PinyinError {
    /// A syllable `pinyin-pro` produced that the syllable table has no entry for.
    #[error("no IPA for the syllable {syllable:?} in {text:?}")]
    UnknownSyllable { syllable: String, text: String },
    /// A character `pinyin-pro` has no reading for, so the run lost characters.
    #[error("characters pinyin-pro could not read ({found}/{expected} returned) in {text:?}")]
    UnreadableCharacters {
        found: usize,
        expected: usize,
        text: String,
    },
    /// The word boundaries and the syllables do not describe the same text.
    ///
    /// The boundaries come from jieba and the syllables from `pinyin-pro`, so
    /// they can disagree — and slicing on a wrong boundary would move a syllable
    /// into the neighbouring word, which is audible and otherwise silent. The
    /// JavaScript's `joinByWords` makes the same check and throws the same way.
    #[error("word boundaries cover {covered} of {syllables} syllables in {text:?}")]
    WordBoundaries {
        covered: usize,
        syllables: usize,
        text: String,
    },
}

impl PinyinError {
    /// A stable code for the JavaScript side.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownSyllable { .. } => "unknown-syllable",
            Self::UnreadableCharacters { .. } => "unreadable-characters",
            Self::WordBoundaries { .. } => "word-boundaries",
        }
    }
}

/// Chinese text to pinyin and to IPA.
///
/// Free to construct and free to copy: it is a zero-sized handle on the tables
/// `build.rs` compiled into `.rodata`, so there is nothing to parse, nothing to
/// keep alive across calls, and nothing to share.
#[derive(Debug, Default, Clone, Copy)]
pub struct ChinesePinyin;

impl ChinesePinyin {
    pub fn new() -> Self {
        Self
    }

    /// A character's first reading, without its tone: `你` → `ni`.
    ///
    /// "First" is `pinyin-pro`'s priority order, which is the reading a character
    /// gets when nothing around it says otherwise — see [`ChinesePinyin::readings`]
    /// for the ones that do.
    ///
    /// `None` for a character `pinyin-pro` does not know, which includes every
    /// non-Chinese character.
    pub fn char_to_pinyin(&self, character: char) -> Option<&'static str> {
        let data = self.data();
        engine::first_reading(data, character)
            .map(|reading| split_reading(data.syllables[reading as usize]).0)
    }

    /// Every character's reading, in order, with the phrase and tone rules
    /// applied — `pinyin-pro`'s `toneType: 'num'` with `nonZh: 'removed'`.
    ///
    /// One entry per character of `text`; `None` where `pinyin-pro` has no
    /// reading, which is why the result is an `Option` per position rather than a
    /// shorter list. `pinyin-pro` itself drops those positions, and the caller is
    /// then left comparing a length against a character count to find out whether
    /// anything was lost — see [`ChinesePinyin::han_to_ipa`], which does exactly
    /// that check and refuses.
    pub fn readings(&self, text: &str) -> Vec<Option<Syllable>> {
        let data = self.data();
        engine::readings(data, text)
            .into_iter()
            .map(|reading| reading.map(|index| Syllable(data.syllables[index as usize])))
            .collect()
    }

    /// The readings of every character that has one, in order.
    ///
    /// The convenience form, and the one to compare against `pinyin-pro`'s
    /// `type: 'array'` output. A character with no reading is dropped rather than
    /// reported — use [`ChinesePinyin::readings`] to tell "dropped" from "not
    /// Chinese".
    pub fn text_to_pinyin(&self, text: &str) -> Vec<&'static str> {
        self.readings(text)
            .into_iter()
            .flatten()
            .map(|reading| reading.as_str())
            .collect()
    }

    /// One syllable's IPA, with its tone folded into one of Kokoro's arrows.
    ///
    /// `context` is only used for the error message, and is the text the syllable
    /// came from — the same thing the JavaScript side passes as its `context`.
    ///
    /// Accepts both spellings of the neutral tone: `pinyin-pro` writes it `0` and
    /// the tone rules write it `5`. And accepts an **erhua syllable**, which is
    /// spelled with an `r` before the tone digit — `wanr2` for 玩儿 — and read as
    /// the syllable without it plus `ɻ`; see `split_erhua_coda`.
    pub fn syllable_to_ipa(&self, syllable: &str, context: &str) -> Result<String, PinyinError> {
        let (toneless, reported) = split_tone_marker(syllable);
        // `pinyin-pro` numbers the neutral tone `0`; the table and the tone
        // letters use `5`. Skipping this leaves the `0` placeholder in the IPA,
        // where the tokenizer has no digits at all — so the syllable would be
        // read as a digit *and* lose its tone.
        let tone = match reported {
            Some(0) => Some(5),
            other => other,
        };

        let (toneless, coda) = split_erhua_coda(toneless);

        // The table spells `ü` as `v` (pypinyin's toneless form) and `pinyin-pro`
        // spells it `ü`. The translation is required, not cosmetic: without it
        // every syllable with an `ü` after `n` or `l` misses the table, and the
        // characters that need one — 女, 绿, 略, 虐 — are dropped from the audio
        // with no error at all.
        let key = if toneless.contains('ü') {
            Cow::Owned(toneless.replace('ü', "v"))
        } else {
            Cow::Borrowed(toneless)
        };

        // The table first, then the tone — the same order as the JavaScript, and
        // it decides which of the two is reported for a syllable that is wrong in
        // both ways.
        let template = engine::ipa_template(self.data(), key.as_ref()).ok_or_else(|| {
            PinyinError::UnknownSyllable {
                syllable: key.into_owned(),
                text: context.to_string(),
            }
        })?;

        let tone_arrow = match tone {
            Some(tone) if (1..TONE_ARROWS.len() as u8).contains(&tone) => {
                TONE_ARROWS[tone as usize]
            }
            _ => {
                return Err(PinyinError::UnknownSyllable {
                    syllable: syllable.to_string(),
                    text: context.to_string(),
                })
            }
        };

        // misaki deletes U+032F (COMBINING INVERTED BREVE BELOW) in Python
        // (`replace(chr(815), '')`), and the tokenizer's normalizer would drop it
        // anyway — it keeps neither combining mark. Doing it here keeps the IPA
        // identical to the training target's rather than merely equivalent after
        // tokenisation. U+0329, in ʂɻ̩, is *not* deleted: it is a different mark
        // and the vocabulary has it.
        //
        // One pass, and one allocation: the placeholder, the tone arrow and the
        // deleted mark are three independent substitutions, so the chained
        // `replace` calls that used to build six strings per syllable compute the
        // same answer with one.
        let mut ipa = String::with_capacity(template.len() + tone_arrow.len() + 2);
        for character in template.chars() {
            match character {
                '0' => ipa.push_str(tone_arrow),
                '\u{032F}' => {}
                other => ipa.push(other),
            }
        }

        // The erhua coda goes on last, after the tone letter, because it is a
        // coda on the syllable and not part of the vowel the tone marks.
        Ok(if coda { ipa + "ɻ" } else { ipa })
    }

    /// Every character's reading, refusing when any of them has none.
    ///
    /// [`ChinesePinyin::readings`] answers `None` for a character `pinyin-pro`
    /// does not know, and the caller is then left comparing a length against a
    /// character count to find out. This does that comparison and reports it, so
    /// the two callers that want all of them — [`han_to_ipa`] and the tone rules
    /// — say so once.
    ///
    /// [`han_to_ipa`]: ChinesePinyin::han_to_ipa
    pub fn complete_readings(&self, text: &str) -> Result<Vec<Syllable>, PinyinError> {
        let readings = self.readings(text);
        let expected = readings.len();
        let found = readings.iter().filter(|reading| reading.is_some()).count();

        // Checked before any syllable is looked up, which is what the JavaScript
        // does and what makes the message about the characters rather than about
        // whichever syllable happened to come first.
        if found != expected {
            return Err(PinyinError::UnreadableCharacters {
                found,
                expected,
                text: text.to_string(),
            });
        }

        Ok(readings.into_iter().flatten().collect())
    }

    /// A run of Chinese characters to IPA, one space per syllable.
    ///
    /// One space per syllable is what the JavaScript side's `singleSyllableWords`
    /// produces, and it is the shape its own tests pin. The production spacing is
    /// one space per *word* with no separator inside one, and the words come from
    /// jieba.
    ///
    /// Refuses rather than returning nothing when a character has no reading. The
    /// alternative — returning the empty string, as the verification script did —
    /// drops the character from the audio without a trace, and a sentence that is
    /// missing a word sounds like a sentence.
    pub fn han_to_ipa(&self, text: &str) -> Result<String, PinyinError> {
        let readings = self.complete_readings(text)?;
        Ok(self.ipa_of(&readings, text)?.join(" "))
    }

    /// A run of Chinese characters to IPA, grouped into words.
    ///
    /// `lengths` is how many characters each word has, in order — jieba's answer,
    /// from [`SegmenterZh::word_lengths`](crate::g2p::zh::SegmenterZh::word_lengths).
    /// One space goes between words and none inside one, which is misaki's
    /// spacing and the shape Kokoro was trained on: one space per *syllable*
    /// instead made the model pause inside words (人设, 曾经).
    ///
    /// [`ChinesePinyin::han_to_ipa`] is the same reading with one space per
    /// syllable, which is what `chinese.ts`'s `singleSyllableWords` produces and
    /// what its own tests pin; this is the production spacing.
    ///
    /// The three refusals happen in the JavaScript's order, so the error a caller
    /// sees is the one the JavaScript would have thrown: characters `pinyin-pro`
    /// could not read, then a syllable the table is missing, then boundaries that
    /// do not cover the syllables.
    pub fn han_to_ipa_by_words(
        &self,
        text: &str,
        lengths: &[usize],
    ) -> Result<String, PinyinError> {
        Ok(self.han_to_ipa_word_pieces(text, lengths)?.join(" "))
    }

    /// A run's characters to IPA, one string per word.
    ///
    /// The piece-per-word form of [`ChinesePinyin::han_to_ipa_by_words`], for a
    /// caller that wants to know where each word's phonemes are — word-level
    /// highlighting, which needs the ranges. The joined form is
    /// [`ChinesePinyin::han_to_ipa_by_words`] and stays what the tokenizer sees.
    pub fn han_to_ipa_word_pieces(
        &self,
        text: &str,
        lengths: &[usize],
    ) -> Result<Vec<String>, PinyinError> {
        let readings = self.complete_readings(text)?;
        let syllables = self.ipa_of(&readings, text)?;

        words_by_syllables(&syllables, lengths, text)
    }

    /// A run's syllables to IPA, grouped into words.
    ///
    /// The same spacing as [`ChinesePinyin::han_to_ipa_by_words`], for a caller
    /// that already has the syllables: the tone rules rewrite them,
    /// and a syllable they produced is one the syllable table can read —
    /// `wanr2` — but not one [`ChinesePinyin::readings`] produced.
    ///
    /// The two refusals are the last two of the three above, in the same order:
    /// a syllable the table is missing, then boundaries that do not cover the
    /// syllables.
    pub fn syllables_to_ipa_by_words(
        &self,
        syllables: &[String],
        lengths: &[usize],
        text: &str,
    ) -> Result<String, PinyinError> {
        Ok(self
            .syllables_to_ipa_word_pieces(syllables, lengths, text)?
            .join(" "))
    }

    /// Already-read syllables to IPA, one string per word.
    ///
    /// The piece-per-word form of [`ChinesePinyin::syllables_to_ipa_by_words`];
    /// see [`ChinesePinyin::han_to_ipa_word_pieces`] for why it exists.
    pub fn syllables_to_ipa_word_pieces(
        &self,
        syllables: &[String],
        lengths: &[usize],
        text: &str,
    ) -> Result<Vec<String>, PinyinError> {
        let ipa = self.ipa_of(syllables, text)?;
        words_by_syllables(&ipa, lengths, text)
    }

    // ------------------------------------------------------------- internals

    /// The tables, compiled into `.rodata` by `build.rs`.
    fn data(&self) -> &'static PinyinData<'static> {
        &generated::GENERATED_PINYIN_DATA
    }

    /// The IPA for every syllable given, in order.
    ///
    /// The three public forms above differ in where the syllables come from and
    /// in how they join the result — one space per syllable, or one per word;
    /// looking a syllable up, and naming it and the text when the table does not
    /// have it, is the same work in all three.
    fn ipa_of(
        &self,
        syllables: &[impl AsRef<str>],
        text: &str,
    ) -> Result<Vec<String>, PinyinError> {
        syllables
            .iter()
            .map(|syllable| self.syllable_to_ipa(syllable.as_ref(), text))
            .collect()
    }
}

/// Group IPA syllables into words: nothing inside a word, one space between.
///
/// This is misaki's spacing, reproduced from `chinese.ts`'s `joinByWords`.
///
/// The slicing is clamped the way JavaScript's `Array.prototype.slice` is, so a
/// length that overruns the syllables produces a short word and then trips the
/// check below, rather than panicking on an out-of-range index. A panic inside
/// the wasm takes the worker with it, and the answer — "these boundaries are
/// wrong" — is available either way.
fn words_by_syllables(
    syllables: &[String],
    lengths: &[usize],
    context: &str,
) -> Result<Vec<String>, PinyinError> {
    let mut words: Vec<String> = Vec::with_capacity(lengths.len());
    let mut at = 0;

    for length in lengths {
        let start = at.min(syllables.len());
        let end = (at + length).min(syllables.len());
        words.push(syllables[start..end].concat());
        at += length;
    }

    // The boundaries and the syllables come from different sources — jieba and
    // pinyin-pro — so they can disagree. Slicing on a wrong boundary would move a
    // syllable into the neighbouring word, which is audible and silent.
    if at != syllables.len() {
        return Err(PinyinError::WordBoundaries {
            covered: at,
            syllables: syllables.len(),
            text: context.to_string(),
        });
    }

    Ok(words)
}

#[cfg(test)]
mod tests;
