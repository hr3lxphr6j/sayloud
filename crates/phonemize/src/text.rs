//! Text normalization and script segmentation, shared by the language pipelines.
//!
//! Mirrors `lib/models/phonemize/common.ts`. Two things in it are load-bearing
//! and easy to mistake for arbitrary choices:
//!
//! - [`normalize_punctuation`] turns a comma into a **period**. That is not a
//!   typo: it was chosen by listening tests because Kokoro's pause behaviour
//!   differs between the two, and Japanese inherits the choice.
//! - [`segment_text`] splits into script runs before anything else looks at the
//!   text, because each run takes a different route to phonemes.

use std::iter::once;

use crate::kana::{is_hiragana, is_katakana};
use crate::provenance::{map_char_or_keep, SpannedText};
use crate::unicode::{self, KATAKANA_PHONETIC_EXTENSIONS};

/// A script run plus where it starts, in characters of the text it was
/// segmented from ([`SpannedText`], so the pipeline can turn the position into
/// a range of the *original* input with [`SpannedText::char_range`]).
#[derive(Debug, Clone)]
pub struct SpannedRun {
    pub run: ScriptRun,
    /// Character index of the run's first character.
    pub start: usize,
}

impl SpannedRun {
    /// How many characters the run holds.
    pub fn len(&self) -> usize {
        self.run.text().chars().count()
    }
}

impl ScriptRun {
    /// The run's text, whichever kind it is.
    pub fn text(&self) -> &str {
        match self {
            Self::Han(text) | Self::Kana(text) | Self::Latin(text) | Self::Other(text) => text,
        }
    }

    /// The run's text as an owned string, dropping the kind.
    pub fn into_text(self) -> String {
        match self {
            Self::Han(text) | Self::Kana(text) | Self::Latin(text) | Self::Other(text) => text,
        }
    }
}

/// One run of text that will be phonemized the same way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScriptRun {
    /// CJK ideographs. In Japanese these are read through the dictionary.
    Han(String),
    /// Hiragana and katakana. Read through the dictionary as well, because a run
    /// of kana still has to become katakana.
    Kana(String),
    /// `A-Z`, `a-z`. Read through the English G2P: the CMU dictionary, then the
    /// NRL 7948 rules, then the letters.
    Latin(String),
    /// Everything else, of which only [`keep_punctuation`]'s set survives.
    Other(String),
}

/// Full-width punctuation to ASCII, in one pass.
///
/// Every key is a single character and no replacement contains another key, so
/// the mapping can be applied character by character: a mark that comes out of
/// the table can never be a mark that goes back into it. Every replacement is
/// also at most as long as the mark it replaces, so a string allocated with the
/// input's byte length never has to grow. The replacement strings carry the
/// spaces the marks imply, which is why the result is trimmed.
///
/// This is the map Japanese and English share. The one mark that only Japanese
/// text has is [`normalize_ja_punctuation`]'s, applied after it.
pub fn normalize_punctuation(text: &str) -> String {
    normalize_punctuation_spanned(SpannedText::identity(text)).into_text()
}

/// [`normalize_punctuation`], keeping track of where each character came from.
pub fn normalize_punctuation_spanned(text: SpannedText) -> SpannedText {
    let mut text = text;
    text.map_chars(|ch| map_char_or_keep(ch, punctuation_replacement(ch)));
    text.trim();
    text
}

/// What [`normalize_punctuation`] makes of one character.
///
/// Shared by the plain and the spanned path, so the two cannot drift.
fn punctuation_replacement(ch: char) -> Option<&'static str> {
    match ch {
        '、' => Some(", "),
        // Comma → period: force the pause Kokoro gives a period. See the
        // module comment; this is the listening-tested choice, not an
        // accident.
        '，' => Some(". "),
        '。' => Some(". "),
        '．' => Some(". "),
        '！' => Some("! "),
        '：' => Some(": "),
        '；' => Some("; "),
        '？' => Some("? "),
        '«' => Some(" \""),
        '»' => Some("\" "),
        '《' => Some(" \""),
        '》' => Some("\" "),
        '「' => Some(" \""),
        '」' => Some("\" "),
        '【' => Some(" \""),
        '】' => Some("\" "),
        '（' => Some(" ("),
        '）' => Some(") "),
        _ => None,
    }
}

/// The punctuation that only Japanese text has.
///
/// Applied after [`normalize_punctuation`]: the shared map is the
/// full-width-to-ASCII one both languages need, and this one is a Japanese
/// typographic mark with no full-width equivalent to convert.
///
/// **`・` (U+30FB) becomes a comma, and that is a decision rather than a
/// translation.** It is not a word: OpenJTalk's dictionary gives the symbol the
/// pronunciation `、` and its full-context labels make it the same pause as a
/// comma, Style-Bert-VITS2 rewrites it to `,` outright, and misaki drops the
/// character and leaves a space in its place. Kokoro's v1.0 vocabulary has no
/// `・` at all, so leaving it where it is is not one of the options; `,` is what a
/// pause is spelled with in this alphabet, and the tokenizer keeps it.
///
/// Nothing else is mapped yet. What misaki's own table also rewrites — the
/// quotation marks, which it sends as `“ ”` where the shared map above sends
/// `"` — is left to the shared map, because both are in the vocabulary and the
/// difference is cosmetic.
pub fn normalize_ja_punctuation(text: &str) -> String {
    normalize_ja_punctuation_spanned(SpannedText::identity(text)).into_text()
}

/// [`normalize_ja_punctuation`], keeping track of where each character came from.
pub fn normalize_ja_punctuation_spanned(text: SpannedText) -> SpannedText {
    let mut text = text;
    text.map_chars(|ch| map_char_or_keep(ch, (ch == '・').then_some(", ")));
    text
}

/// Full-width forms to ASCII: the digits, and the Latin letters.
///
/// Shared by the language front ends because neither is complete without it: a
/// full-width digit is not a digit to `\d`, so it survives every numeral rule
/// untouched and then reaches the segmenter, where `other` keeps only
/// punctuation and the number is dropped without a sound.
///
/// **The letters are here for the same reason and cover a wider hole.**
/// `text::classify` and `zh_text::classify` accept `A-Za-z` and nothing else, so a
/// full-width `Ａ` is `other` — and `other` keeps punctuation, which a letter is
/// not. `Ｈｅｌｌｏ world` phonemized to `wˈɜːld` in English and `ＡＢＣ` to
/// silence in Chinese, with no warning from anywhere.
///
/// # Why punctuation is not
///
/// It is the punctuation maps' and not this function's, and the two disagree on
/// purpose: `zh_text::map_punctuation` turns `，` into `" . "` because a comma in
/// Chinese is a pause Kokoro should give a period to, and `normalize_punctuation`
/// does the same for the shared front end. A fold of the full width block would
/// turn `，` into `,` *first*, and every one of those deliberate readings would
/// silently become the ASCII character instead. English and Japanese do not have the
/// problem — their punctuation maps run before their numeral step, so the wetext
/// `full_to_half` FST folds the whole block for them — and Chinese does, which is
/// why this function exists at all and why `phonemize_zh` calls it *after* the map.
pub fn to_half_width(text: &str) -> String {
    to_half_width_spanned(SpannedText::identity(text)).into_text()
}

/// [`to_half_width`], keeping track of where each character came from.
pub fn to_half_width_spanned(text: SpannedText) -> SpannedText {
    let mut text = text;
    text.map_chars(|ch| {
        once(match ch {
            // Full-width digits U+FF10..U+FF19, capitals U+FF21..U+FF3A and
            // lower case U+FF41..U+FF5A.
            '\u{ff10}'..='\u{ff19}' | '\u{ff21}'..='\u{ff3a}' | '\u{ff41}'..='\u{ff5a}' => {
                char::from_u32(ch as u32 - 0xfee0).unwrap_or(ch)
            }
            _ => ch,
        })
        .collect::<Vec<char>>()
    });
    text
}

/// Split text into runs of one script each.
///
/// The astral CJK range is a deliberate departure from the JavaScript, which
/// could not reach it: `segmentText` tests `char.charCodeAt(0)` against
/// `0x20000..=0x2ebef`, but `charCodeAt(0)` on a character outside the BMP
/// returns a *surrogate* (`0xd800..=0xdfff`), never a code point, so an
/// Extension B kanji was classified `other` and then dropped by
/// [`keep_punctuation`]. Rust's `char` is a code point, so this crate classifies
/// those characters as Han instead — pinned by
/// `classifies_an_astral_kanji_as_han` in `tests/ja_g2p.rs`, which is the test
/// that would fail if the range were removed. The range itself is
/// `unicode::CJK_EXT_B`.
pub fn segment_text(text: &str) -> Vec<ScriptRun> {
    segment_text_spanned(&SpannedText::identity(text))
        .into_iter()
        .map(|spanned| spanned.run)
        .collect()
}

/// [`segment_text`], with each run's position in the text.
pub fn segment_text_spanned(text: &SpannedText) -> Vec<SpannedRun> {
    segment_by_spanned(text, false)
}

/// The same split, but with the kanji and the kana kept in one run.
///
/// [`segment_text`]'s Han/Kana split is a *rendering* distinction and not a word
/// boundary, so it must not be a boundary for the dictionary either: 詳しい is a
/// Han character followed by a kana run, and asking the dictionary about 「詳」 on
/// its own gets a different word — ツマビラカ, not クワシー — while the same
/// split reads 「語る」 as カタリ + ル, which is a different word. Japanese passes
/// these runs to `SegmenterJa::read_as_katakana` one at a time, which is what
/// makes them whole words again; the Latin runs and the marks that separate them
/// stay out of the dictionary, and that is what keeps the space after a comma in
/// the phoneme string. (lindera swallows whitespace the way MeCab does.)
///
/// The merged run is a [`ScriptRun::Kana`] whatever it started with, because the
/// two variants take the same route from here on.
pub fn segment_japanese(text: &str) -> Vec<ScriptRun> {
    segment_japanese_spanned(&SpannedText::identity(text))
        .into_iter()
        .map(|spanned| spanned.run)
        .collect()
}

/// [`segment_japanese`], with each run's position in the text.
pub fn segment_japanese_spanned(text: &SpannedText) -> Vec<SpannedRun> {
    segment_by_spanned(text, true)
}

/// The split both public segmenters share, recording each run's start.
fn segment_by_spanned(text: &SpannedText, merge_kanji_into_kana: bool) -> Vec<SpannedRun> {
    let mut runs: Vec<SpannedRun> = Vec::new();

    let mut index = 0usize;
    for ch in text.text().chars() {
        let mut kind = classify(ch);
        if merge_kanji_into_kana && kind == Kind::Han {
            kind = Kind::Kana;
        }
        let extends_last = match runs.last_mut() {
            Some(last) if last.run.kind() == kind => {
                last.run.push(ch);
                true
            }
            _ => false,
        };
        if !extends_last {
            runs.push(SpannedRun {
                run: kind.run(ch),
                start: index,
            });
        }
        index += 1;
    }

    runs
}

/// The four script kinds [`classify`] sorts a character into.

#[derive(Copy, Clone, PartialEq)]
enum Kind {
    Han,
    Kana,
    Latin,
    Other,
}

impl Kind {
    /// A new run of this kind, holding `ch` already.
    fn run(self, ch: char) -> ScriptRun {
        match self {
            Self::Han => ScriptRun::Han(ch.to_string()),
            Self::Kana => ScriptRun::Kana(ch.to_string()),
            Self::Latin => ScriptRun::Latin(ch.to_string()),
            Self::Other => ScriptRun::Other(ch.to_string()),
        }
    }
}

impl ScriptRun {
    /// Which kind of run this is.
    fn kind(&self) -> Kind {
        match self {
            Self::Han(_) => Kind::Han,
            Self::Kana(_) => Kind::Kana,
            Self::Latin(_) => Kind::Latin,
            Self::Other(_) => Kind::Other,
        }
    }

    /// Append one character to the run.
    fn push(&mut self, ch: char) {
        let text = match self {
            Self::Han(text) | Self::Kana(text) | Self::Latin(text) | Self::Other(text) => text,
        };
        text.push(ch);
    }
}

/// The script a character belongs to.
///
/// Han is [`unicode::is_han`] and nothing of its own, so the word layer's question
/// — "is this a kanji the dictionary could not read?" — is the same set by
/// construction.
///
/// Kana is hiragana, katakana and the katakana phonetic extensions
/// (`U+31F0..=U+31FF`). The extensions are not in [`crate::kana::is_katakana`],
/// which is a different layer: that one decides how a token's reading is filled
/// in and has to agree with kuroshiro, while this one decides where a run ends.
///
/// Latin is `A-Z` and `a-z` only, so a full-width `Ａ` is `Other` and would be
/// dropped by [`keep_punctuation`]; the front ends fold it before segmentation —
/// [`to_half_width`] for Chinese, the `full_to_half` FST for the other two.
fn classify(ch: char) -> Kind {
    let code = ch as u32;
    if unicode::is_han(ch) {
        Kind::Han
    } else if is_hiragana(ch) || is_katakana(ch) || KATAKANA_PHONETIC_EXTENSIONS.contains(&code) {
        Kind::Kana
    } else if (65..=90).contains(&code) || (97..=122).contains(&code) {
        Kind::Latin
    } else {
        Kind::Other
    }
}

/// The punctuation marks Kokoro's tokenizer recognises.
///
/// Measured against `tokenizer.json`'s vocabulary — the
/// same measurement `KEPT_PUNCTUATION` in `lib/models/phonemize/chinese.ts` came
/// from, and the same one `tests/unit/models/kokoro-vocab.ts` keeps a copy of.
/// Anything else is dropped, since Kokoro can do nothing with it anyway.
///
/// **`-` and `'` used to be in this list, and neither is in the vocabulary.**
/// The vocabulary has `—` (U+2014, EM DASH) and no hyphen-minus, and no
/// apostrophe at all; the JavaScript side's comment says so in as many words.
/// Both were reaching the output and being deleted by the tokenizer's normaliser
/// — which is why nothing noticed until the vocabulary gate started
/// checking the output against the vocabulary and refused `don't stop`. The
/// audible result is unchanged either way, because the tokenizer was already
/// dropping them; what changes is that `PhonemizeResult::phonemes` now really is
/// "exactly what goes into the tokenizer", as its doc comment claims.
///
/// `tests/vocab.rs` asserts every character here is in both vocabularies, so this
/// list cannot drift from the measurement again.
const KOKORO_PUNCTUATION: &[char] = &[
    ' ', '$', ';', ':', ',', '.', '!', '?', '—', '…', '"', '(', ')', '“', '”',
];

/// Keep only the punctuation Kokoro understands.
pub fn keep_punctuation(text: &str) -> String {
    text.chars()
        .filter(|ch| KOKORO_PUNCTUATION.contains(ch))
        .collect()
}

/// Collapse runs of whitespace to a single space, and trim.
///
/// The whitespace set is JavaScript's `\s` rather than Rust's
/// [`char::is_whitespace`], which differs at both ends: Rust counts `U+0085`
/// (NEL) and not `U+FEFF`, JavaScript the other way round. Unreachable today,
/// since [`keep_punctuation`] drops both — but the two functions are the pair
/// that would have to change together, and this is the cheaper half to get
/// right.
pub fn collapse_whitespace(text: &str) -> String {
    collapse_whitespace_with_map(text).0
}

/// [`collapse_whitespace`], with each surviving character's position in the
/// result, so a caller that records offsets against the uncollapsed text can
/// follow them through — and `None` for the whitespace the collapse removes.
///
/// One implementation for both callers: the pipelines that want the plain
/// string and the word spans that want the map have to agree on what a
/// collapse *is*, and this is the one place that decides.
///
/// Returns the collapsed string, a position per input character, and the
/// collapsed length in characters.
pub fn collapse_whitespace_with_map(text: &str) -> (String, Vec<Option<usize>>, usize) {
    let mut out = String::with_capacity(text.len());
    let mut remap: Vec<Option<usize>> = Vec::with_capacity(text.chars().count());
    let mut in_space = false;
    // The collapsed length, maintained as the string is built. Asking `out` for
    // its character count on every character is quadratic in the text and this is
    // the only number the loop needs.
    let mut length = 0usize;

    for ch in text.chars() {
        if is_js_whitespace(ch) {
            in_space = true;
            remap.push(None);
            continue;
        }
        if in_space && length > 0 {
            out.push(' ');
            length += 1;
        }
        in_space = false;
        remap.push(Some(length));
        out.push(ch);
        length += 1;
    }

    (out, remap, length)
}

/// JavaScript's `\s`, which is a fixed set rather than a Unicode property.
///
/// Public because the Chinese punctuation filter needs it and the two have to
/// agree: `chinese.ts`'s `keepPunctuation` keeps `\s`, so a whitespace set that
/// differed between the filter and the final collapse would be two answers to
/// one question. `text.rs` is where the JavaScript's definition lives, and a
/// second copy elsewhere would be the thing that drifts.
pub fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every mark [`normalize_punctuation`] maps, once each, on one line.
    ///
    /// The marks are separated by `|` so that each replacement can be read on
    /// its own: most of them begin or end with a space, and the separator shows
    /// which side of the mark it belongs to. The expected string is written out
    /// rather than recomputed from a second copy of the table, because a test
    /// that shares the table with the function cannot catch a wrong entry in
    /// it.
    #[test]
    fn maps_every_full_width_mark() {
        let input = "、|，|。|．|！|：|；|？|«|»|《|》|「|」|【|】|（|）";
        let expected = ", |. |. |. |! |: |; |? | \"|\" | \"|\" | \"|\" | \"|\" | (|)";
        assert_eq!(normalize_punctuation(input), expected);
    }

    /// The definition of a collapse, written the way the map's own length used
    /// to be obtained: by counting the result on every character.
    ///
    /// [`collapse_whitespace_with_map`] now keeps that count incrementally, and
    /// this is what pins the two to the same answer. It is quadratic, so only
    /// the small inputs go through it.
    fn collapse_counting_the_result_each_time(text: &str) -> (String, Vec<Option<usize>>, usize) {
        let mut out = String::new();
        let mut remap = Vec::new();
        let mut in_space = false;
        for ch in text.chars() {
            if is_js_whitespace(ch) {
                in_space = true;
                remap.push(None);
                continue;
            }
            if in_space && !out.is_empty() {
                out.push(' ');
            }
            in_space = false;
            remap.push(Some(out.chars().count()));
            out.push(ch);
        }
        let length = out.chars().count();
        (out, remap, length)
    }

    #[test]
    fn the_collapse_map_agrees_with_counting_the_result_each_time() {
        for text in [
            "",
            " ",
            "   leading and trailing   ",
            "one  two\t\nthree",
            "中\u{3000}文\u{feff}字",
            "a\u{0b}\u{0c}b\u{a0}c",
            "no whitespace at all",
            "\u{2000}\u{2001}\u{2002}\u{2028}\u{2029}",
        ] {
            assert_eq!(
                collapse_whitespace_with_map(text),
                collapse_counting_the_result_each_time(text),
                "{text:?}"
            );
        }
    }

    #[test]
    fn a_long_collapse_maps_every_character() {
        // 20,000 characters and half of them whitespace: the quadratic version
        // counts the whole prefix on each of them, and this pins the map the
        // incremental count produces on a paragraph-sized input.
        let text = "a ".repeat(10_000);
        let (collapsed, remap, length) = collapse_whitespace_with_map(&text);

        assert_eq!(length, 19_999);
        assert_eq!(collapsed.chars().count(), length);
        assert_eq!(collapsed, format!("a{}", " a".repeat(9_999)));
        assert_eq!(remap.len(), 20_000);
        for (at, mapped) in remap.iter().enumerate() {
            // The `a` at every even input index survives at the same output
            // index; every space collapses away or becomes the one between two
            // `a`s, and maps to nothing.
            if at % 2 == 0 {
                assert_eq!(*mapped, Some(at), "input character {at}");
            } else {
                assert_eq!(*mapped, None, "input character {at}");
            }
        }
    }
}
