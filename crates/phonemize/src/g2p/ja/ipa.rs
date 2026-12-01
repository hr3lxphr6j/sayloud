//! Japanese kana to IPA.
//!
//! This is the half of the Japanese pipeline that does not need a dictionary:
//! once text has been read out as katakana — by [`crate::g2p::ja::segmenter`]
//! for text with kanji in it, or directly for text that is already kana — the
//! mapping to phonemes is a table lookup.
//!
//! It is a port of `kanaToIPA` and `fixNumeralSoundChanges` from the JavaScript
//! chain's `japanese.ts`, and it was ported *exactly*: the output is compared
//! character for character against the corpus that pipeline produced
//! (`tests/ja_pipeline.rs`), so "close enough" is a failing test. The JavaScript
//! file itself is gone, so it is cited as the provenance of the behaviour rather
//! than as something to read.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::OnceLock;

use crate::kana::to_raw_katakana;

/// Re-exported so the table is reachable from the module it belongs to.
pub use crate::g2p::ja::table::KATAKANA_TO_IPA;

/// The numeral sound changes a dictionary can leave out.
///
/// IPADic read numerals one character at a time, so 「三百」 came back サンヒャク
/// where the language says サンビャク. UniDic already gives the changed form for
/// all five of these, so with the dictionary this crate now loads the table does
/// not fire on them; it is kept because it is part of the crate's public surface
/// and `scripts/check/check-ja-reference.py` mirrors it. Five cases, each
/// unambiguous in practice: ヒャク and セン only follow サン, ロク or ハチ inside a
/// numeral, so there is no other word these patterns could belong to.
///
/// The patterns are literal — no metacharacters — so plain replacement is the
/// same operation as the JavaScript `String.replaceAll` with a `/g` regex, and
/// this stays free of a regex dependency.
const NUMERAL_SOUND_CHANGES: &[(&str, &str)] = &[
    ("サンヒャク", "サンビャク"),
    ("ロクヒャク", "ロッピャク"),
    ("ハチヒャク", "ハッピャク"),
    ("サンセン", "サンゼン"),
    ("ハチセン", "ハッセン"),
];

/// Apply the numeral sound changes, in order.
pub fn fix_numeral_sound_changes(katakana: &str) -> String {
    let mut out = katakana.to_string();
    for (pattern, replacement) in NUMERAL_SOUND_CHANGES {
        if out.contains(pattern) {
            out = out.replace(pattern, replacement);
        }
    }
    out
}

/// Katakana (or hiragana) to IPA.
///
/// Hiragana is shifted to katakana first, which is what the JavaScript does —
/// the table is keyed in katakana and the conversion is applied on every call
/// rather than only to hiragana input, so mixed text needs no special case.
///
/// Lookup is longest-match-first with a two-character lookahead, so キャ is
/// `kja` and not `ki` + `ja`. A character with no entry is passed through
/// unchanged, which is also what the JavaScript did; the vocabulary gate
/// is what turns that from a silent passthrough into a
/// checkable property.
pub fn kana_to_ipa(kana: &str) -> String {
    let katakana = raw_katakana(kana);
    let mut out = String::with_capacity(katakana.len());
    // A `Peekable` rather than a `Vec<char>` of the whole reading: the loop only
    // ever looks one character ahead, and the input is already contiguous — so
    // the extra 4 bytes per character bought nothing.
    let mut characters = katakana.chars().peekable();

    while let Some(first) = characters.next() {
        // Two characters first: every palatalized and foreign mora is a pair,
        // and the pair's own entry is the one that is correct.
        if let Some(&second) = characters.peek() {
            if let Some(ipa) = lookup(first, Some(second)) {
                out.push_str(ipa);
                characters.next();
                continue;
            }
        }

        match lookup(first, None) {
            Some(ipa) => out.push_str(ipa),
            // Unknown character: keep it. The JavaScript keeps it too, and the
            // vocabulary gate is where an unexpected character becomes visible.
            None => out.push(first),
        }
    }

    out
}

/// The input as katakana, borrowing it when it already is.
///
/// `to_raw_katakana` shifts hiragana and otherwise copies the string, and the
/// readings this function is handed come from the dictionary as katakana — so
/// the common case is the one that used to copy for nothing. The range is
/// `to_raw_katakana`'s own (`> U+3040 && < U+3097`), which is **not**
/// [`crate::kana::is_hiragana`]'s at either end; see that function's module
/// comment. The predicate has to be the shift's range, or a character could be
/// borrowed and then shifted, or shifted and then not.
fn raw_katakana(kana: &str) -> Cow<'_, str> {
    if kana
        .chars()
        .any(|character| character > '\u{3040}' && character < '\u{3097}')
    {
        Cow::Owned(to_raw_katakana(kana))
    } else {
        Cow::Borrowed(kana)
    }
}

/// The table, keyed by the one or two characters it is looked up with.
///
/// A map rather than a scan of the slice: the lookup runs twice per input
/// character, and 193 string comparisons each time is work that buys nothing.
/// The key is `(first, Some(second))` for a pair and `(first, None)` for a
/// single character, which is unambiguous and needs no allocation to build.
fn table() -> &'static HashMap<(char, Option<char>), &'static str> {
    static TABLE: OnceLock<HashMap<(char, Option<char>), &'static str>> = OnceLock::new();

    TABLE.get_or_init(|| {
        KATAKANA_TO_IPA
            .iter()
            .map(|(kana, ipa)| {
                let mut chars = kana.chars();
                let first = chars.next().expect("a table key is never empty");
                ((first, chars.next()), *ipa)
            })
            .collect()
    })
}

/// The table's entry for one or two characters, if it has one.
fn lookup(first: char, second: Option<char>) -> Option<&'static str> {
    table().get(&(first, second)).copied()
}
