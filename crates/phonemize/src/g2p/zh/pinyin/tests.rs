//! The compiler, the engine, and the shipped table.
//!
//! Two kinds of test live here, and they answer different questions:
//!
//! - **The build is honest.** `build.rs` compiles the four `data/pinyin-*.txt`
//!   files with the same compiler this module runs, and the table it wrote into
//!   `$OUT_DIR` must be exactly what a live compile produces. If that ever fails,
//!   the shipped table and the data disagree — a stale build, or an edited file
//!   whose rebuild was not triggered.
//! - **The engine's rules hold on a dictionary small enough to read.** The
//!   reference's segmentation has three behaviours that are easy to lose in a
//!   rewrite and impossible to see in a shipped 4,000-phrase table: which reading a
//!   polyphone gets, what happens when two segmentations have exactly the same
//!   probability, and what the rescale counter does on a long run. Each is pinned
//!   here with inline data.
//!
//! The corpus-level agreement with `pinyin-pro` is `tests/zh_parity.rs`, and the
//! error paths are `tests/pinyin.rs`; these are the unit tests for the pieces.

use super::compiler::{self, OwnedPinyinData};
use super::generated::GENERATED_PINYIN_DATA;
use super::{engine, ChinesePinyin, PinyinError};

const CHARS: &str = include_str!("../../../../data/pinyin-chars.txt");
const PHRASES: &str = include_str!("../../../../data/pinyin-phrases.txt");
const SPECIAL: &str = include_str!("../../../../data/pinyin-special.txt");
const SYLLABLES: &str = include_str!("../../../../data/pinyin-syllables.txt");

/// The readings of `text` under a compiled dictionary, one entry per character.
fn readings<'d>(owned: &'d OwnedPinyinData<'_>, text: &str) -> Vec<Option<&'d str>> {
    let data = owned.as_data();
    engine::readings(&data, text)
        .into_iter()
        .map(|reading| reading.map(|index| data.syllables[index as usize]))
        .collect()
}

/// Compile a dictionary from inline data, with no syllable table and no special
/// rules unless a test asks for them.
fn compile<'a>(chars: &'a str, phrases: &'a str) -> OwnedPinyinData<'a> {
    compiler::compile(chars, phrases, "", "").expect("the miniature dictionary compiles")
}

#[test]
fn build_rs_static_data_matches_live_compiler() {
    // The same four files, the same compiler — if the build script's renderer
    // dropped a field or reordered a pool, this is where it shows. `==` rather
    // than `assert_eq!` because the debug print of a 28,672-entry bitmap is not
    // an error message.
    let owned =
        compiler::compile(CHARS, PHRASES, SPECIAL, SYLLABLES).expect("the shipped data compiles");
    assert!(
        owned.as_data() == GENERATED_PINYIN_DATA,
        "the generated table does not match a live compile of data/pinyin-*.txt"
    );
}

#[test]
fn resolves_a_polyphone_from_the_phrase_it_is_in() {
    // 行 and 长 on their own are xing2 and chang2; 银行 and 行长 are what make them
    // hang2 and zhang3. The dictionary is minimal on purpose: only the phrases are
    // what decides, so a segmentation that fell back to the first readings would
    // be visible in every position.
    let dictionary = compile(
        "银 yin2\n行 xing2\n长 chang2\n",
        "银行 d yin2 hang2\n行长 d hang2 zhang3\n",
    );

    assert_eq!(
        readings(&dictionary, "银行行长"),
        [Some("yin2"), Some("hang2"), Some("hang2"), Some("zhang3")]
    );
    // And the first readings are still what a character gets outside the phrases.
    assert_eq!(
        readings(&dictionary, "行长银行"),
        [Some("hang2"), Some("zhang3"), Some("yin2"), Some("hang2")]
    );
}

#[test]
fn an_equal_probability_segmentation_ties_towards_the_later_candidate() {
    // 五 characters, four phrases, two segmentations of exactly the same
    // probability: [abc][de] and [ab][cde], each two dictionary phrases, so each
    // is 2e-8 × 2e-8. The candidates for position 0 are offered longest first —
    // abc, then ab — and `better` gives a tie to the later one, so ab wins and the
    // reading is a2 b2 c4 d4 e4 rather than a3 b3 c3 d5 e5.
    //
    // This is the rule that decides which of two equally probable segmentations
    // the reference reads out, and the only place it is observable is a tie.
    let dictionary = compile(
        "a a1\nb b1\nc c1\nd d1\ne e1\n",
        "ab d a2 b2\nabc d a3 b3 c3\ncde d c4 d4 e4\nde d d5 e5\n",
    );

    assert_eq!(
        readings(&dictionary, "abcde"),
        [Some("a2"), Some("b2"), Some("c4"), Some("d4"), Some("e4")]
    );
}

#[test]
fn a_long_run_keeps_the_phrases_at_its_start() {
    // `maxProbability` rescales the running product by 1e300 when it would
    // underflow and counts the rescales in `decimal`. The unread-character
    // candidate has to carry that count too — `pinyin-pro` 3.29.4 passes 0, and
    // with 0 every position before the first rescale prefers an unread character
    // over a phrase.
    //
    // Twenty repetitions is forty dictionary phrases, whose product is around
    // 1e-308: the rescale happens partway through the backwards walk, and the
    // first repetition is what proves it did not win the wrong way. Long enough
    // for the counter to move, short enough that the arithmetic is the test.
    let dictionary = compile(
        "银 yin2\n行 xing2\n长 chang2\n",
        "银行 d yin2 hang2\n行长 d hang2 zhang3\n",
    );
    let long = "银行行长".repeat(20);
    let readings = readings(&dictionary, &long);

    assert_eq!(
        readings[0..4],
        [Some("yin2"), Some("hang2"), Some("hang2"), Some("zhang3")]
    );
    // The tail agrees, so the correction did not buy the start at the tail's
    // expense.
    assert_eq!(
        readings[76..80],
        [Some("yin2"), Some("hang2"), Some("hang2"), Some("zhang3")]
    );
}

#[test]
fn reads_a_character_outside_the_bitmap() {
    // U+3000..=U+9FFF is the bitmap, and it holds every character the shipped
    // data uses but 196 — the CJK extension B and later blocks. Those are a
    // sorted list, and the same engine answers from it, which is also what makes
    // an inline dictionary of arbitrary characters work.
    let dictionary = compile("𠅤 xia4\n你 ni3\n", "");
    assert_eq!(readings(&dictionary, "𠅤你"), [Some("xia4"), Some("ni3")]);

    // The bitmap side, for contrast, including its first and last characters.
    assert_eq!(readings(&dictionary, "你〇"), [Some("ni3"), None]);
}

#[test]
fn rejects_a_phrase_whose_readings_disagree_with_its_characters() {
    // 银行 is two characters; `yin2` is one reading. A phrase record is a
    // transcription of the same text, so this is a corrupted line rather than a
    // reading the table cannot spell — that case is `zh` in 枝大于本, and it is
    // allowed through to the syllable lookup.
    let error = compiler::compile("银 yin2\n行 xing2\n", "银行 d yin2\n", "", "")
        .expect_err("two characters and one reading");
    assert!(error.to_string().contains("2 characters"), "{error}");
    assert!(error.to_string().contains("1 readings"), "{error}");
}

#[test]
fn rejects_an_unknown_phrase_tag() {
    let error = compiler::compile("银 yin2\n行 xing2\n", "银行 z yin2 hang2\n", "", "")
        .expect_err("`z` is not a tag");
    assert!(error.to_string().contains("unknown tag"), "{error}");
}

#[test]
fn accepts_a_reading_the_syllable_table_does_not_have() {
    // Upstream's `DICT4` spells 枝大于本 as `zh dà yú běn`, and `zh` is not in
    // `pinyin-syllables.txt`. The compiler must not reject that: the reading is
    // spelled, it is the *IPA* that has no entry, and the error belongs to the
    // syllable lookup (see `reports_a_syllable_the_table_does_not_have`).
    let dictionary = compile("枝 zhi1\n", "枝 d z\n");
    let data = dictionary.as_data();
    let readings = engine::readings(&data, "枝");
    assert_eq!(
        readings[0].map(|index| data.syllables[index as usize]),
        Some("z")
    );

    let chinese = ChinesePinyin::new();
    let error = chinese
        .syllable_to_ipa("z", "枝")
        .expect_err("`z` has no IPA");
    assert!(matches!(error, PinyinError::UnknownSyllable { .. }));
}

#[test]
fn the_syllable_table_spells_its_tone_with_the_placeholder() {
    // `syllable_to_ipa` substitutes a tone arrow for the table's `0` in one pass,
    // which is the same string the old `replace('0', …)` followed by `retone`
    // produced only while a template's tone really is that placeholder. A
    // template carrying a tone letter of its own would not be replaced by an
    // arrow, and would reach the tokenizer as a character it cannot use.
    assert!(!SYLLABLES.contains('˧'), "a tone letter in the table");
    assert!(!SYLLABLES.contains('˥'), "a tone letter in the table");
}
