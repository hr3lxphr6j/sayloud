//! English text normalization, and the English pipeline that uses it.
//!
//! Two halves, answering different questions:
//!
//! - what the WeText grammars *say*, asserted on the words rather than on the
//!   phonemes those words become. That is what makes a wrong reading legible in
//!   a diff — `one two three` against `one hundred and twenty three` — and it is
//!   why these tests reach past the pipeline into the normalizer;
//! - what the pipeline *does* with them, through `prepare` and the registry, the
//!   way `ja_pipeline.rs` covers Japanese.
//!
//! The eight entity classes are the reason the grammar was vendored at all. The
//! bare-number cases at the bottom were first recorded as this engine's weakness
//! — they came out digit by digit — and that turned out to be a bug in the copy's
//! *path extraction* rather than a property of the grammar. They are pinned here
//! so the fix cannot be undone quietly, and so that the readings which still
//! differ from the hand-written reader stay visible.

mod common;

use phonemize::dictionary::{
    DictionaryRegistry, WETEXT_EN_TN_TAGGER, WETEXT_EN_TN_VERBALIZER, WETEXT_TN_FULL_TO_HALF,
};
use phonemize::tn;
use phonemize::tn::Normalizer;
use phonemize::Phonemizer;

use common::{
    english_options, english_phonemizer, wetext_compressed, wetext_fsts, WETEXT_EN_NAMES,
};

/// The engine, built from the shipped grammars.
///
/// Built once per test rather than shared: the parse is 52 ms in the release
/// wasm and 247 ms in a debug native test, and a `static` would make the tests
/// order-dependent in a way that a `Normalizer` held across cases has no reason
/// to be.
fn engine() -> Option<Normalizer> {
    let fsts = wetext_fsts(WETEXT_EN_NAMES)?;
    let borrowed: Vec<&[u8]> = fsts.iter().map(|bytes| bytes.as_slice()).collect();
    Some(tn::english(borrowed[0], borrowed[1], borrowed[2]).expect("the FSTs parse"))
}

/// One reading, as the words the verbalizer produced.
///
/// No post-processing: the 1,000-1,999 reading is the grammar's, fixed in
/// `tools/fst-build/rules/en_cardinal.py` and rebuilt into the shipped assets.
/// Anything repaired here would hide a grammar that regressed.
fn read(text: &str) -> Option<String> {
    let normalized = engine()?
        .normalize(text)
        .unwrap_or_else(|error| panic!("{text:?} normalizes: {error}"));
    Some(normalized)
}

// ------------------------------------------------------- the eight classes

/// The measurement the vendoring decision rests on: these are the readings the
/// hand-written reader got wrong, one per class.
///
/// Pinned to the exact string, because "it contains the word three" would pass
/// on `three three three` and because the whole point of these eight is that a
/// wrong reading is audible.
#[test]
fn reads_the_entity_classes_the_hand_written_reader_could_not() {
    for (input, expected) in [
        // Time — the case the engine was vendored for: the old reader read
        // `30pm` as an out-of-vocabulary word and spelled it out.
        ("3:30pm", "three thirty PM"),
        ("3:30 pm", "three thirty PM"),
        ("7:15", "seven fifteen"),
        // Percent — the `%` used to be dropped, which is a silent omission
        // rather than a wrong reading.
        ("50%", "fifty percent"),
        // Ordinals — the reader this replaced produced an "onest".
        ("1st", "first"),
        ("2nd", "second"),
        ("3rd", "third"),
        ("4th", "fourth"),
        ("The 21st of March", "The twenty first of March"),
        // Fractions — the old reader said "one two".
        ("1/2", "one half"),
        // Comma-grouped thousands — the old reader said "two,zero".
        ("2,000", "two thousand"),
        // Dates.
        ("10/4/2024", "the fourth of october twenty twenty four"),
        // Money — the `$` used to survive into the phonemes.
        // Cents are said as cents, not as a decimal of dollars.
        ("$20.50", "twenty dollars and fifty cents"),
        ("I paid $20.50", "I paid twenty dollars and fifty cents"),
        ("£5", "five pounds"),
        // Units, which the old reader read as a bare number followed by letters.
        //
        // `and` is there because the grammar makes it the cheapest reading and
        // the extraction now finds it; the reading without `and` was the more
        // expensive path the negative-weight bug produced. See the sentence table
        // below.
        ("250 km", "two hundred and fifty kilometers"),
    ] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }
}

/// An abbreviation is normalized even though it has no digit in it.
///
/// This is the half of English TN that is not about numbers, and the half the
/// Rust port silently skipped until `should_normalize` regained its `lang`
/// parameter (modification 5 in `../src/tn/wetext/NOTICE`). A regression
/// here is invisible in every other test in this file, because every other input
/// has a digit.
#[test]
fn reads_abbreviations_that_have_no_digit_in_them() {
    for (input, expected) in [("Dr. Smith", "doctor Smith"), ("Mr. Jones", "Mister Jones")] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }

    // And a sentence it should leave alone is left alone, white space included —
    // the engine trims, which is harmless for English but is why it cannot be
    // dropped into the Chinese pipeline's numeral step.
    assert_eq!(read("hello world").as_deref(), Some("hello world"));
    assert_eq!(
        read("no digits here at all").as_deref(),
        Some("no digits here at all")
    );
}

// ------------------------------------------------------ what the engine adds

/// **Apostrophe-less keys follow upstream's apostrophe guard, and that is the
/// decision rather than an oversight.**
///
/// `fix_contractions` has a fast path for `gonna`, `wanna` and the month
/// abbreviations (`needs_expansion`), but `Normalizer::run` only calls it when
/// `has_apostrophe` is true — exactly what Python `wetext` 0.1.8 does in
/// `utils.py` (`if config.fix_contractions and "'" in text`). So a sentence with
/// no apostrophe is not rewritten, and the reading is still right: the CMU
/// dictionary has `gonna`, and the grammar reads `Jan.` as January.
///
/// The second half is the reason this is a guard and not a table: the same key
/// *does* expand when the sentence has an apostrophe somewhere, which is what
/// `contractions.fix` would do if it were called unconditionally.
#[test]
fn apostrophe_less_keys_follow_upstreams_apostrophe_guard() {
    assert_eq!(read("I am gonna go").as_deref(), Some("I am gonna go"));
    assert_eq!(
        read("Do you wanna dance?").as_deref(),
        Some("Do you wanna dance?")
    );
    assert_eq!(read("I'm gonna go").as_deref(), Some("I am going to go"));
}

/// A contraction is expanded, `’` and `'` alike.
///
/// This is upstream's `fix_contractions`, which upstream leaves off and this
/// configuration now turns on — see `../src/tn/engine.rs` for why it is worth the
/// tagger composition every apostrophe now costs. The bug that turned it on:
/// an apostrophe is not a letter, so `text::segment_text` split `We'll` into
/// `We` + `'` + `ll`, `keep_punctuation` dropped the apostrophe, and `ll` — a run
/// with no vowel in it — was spelled out of the CMU dictionary one letter at a
/// time. `We'll go` phonemized to `wiːˈɛl ˈɛl ɡˈoʊ`.
///
/// **The curly apostrophe was the half that was broken twice.** The tables hold
/// every apostrophe-bearing key under both spellings — upstream builds the `’`
/// keys at load time — and upstream's own guard, `"'" in text`, tests for one of
/// them, so a `’` never reached them: those keys were dead code in the Python
/// reference and in this copy alike. The guard is now
/// `contractions::has_apostrophe`, the same question the tables answer.
#[test]
fn expands_contractions_in_both_apostrophes() {
    for (input, expected) in [
        ("We'll go", "we will go"),
        ("We’ll go", "we will go"),
        ("don't", "do not"),
        ("don’t", "do not"),
        ("It's fine", "it is fine"),
        ("It’s fine", "it is fine"),
        ("I'm here", "I am here"),
        // The general key, where no specific one overlaps it: `leftovers_dict`'s
        // `'ll` → `" will"`, which is the same reading with the name it is
        // attached to kept.
        ("John'll come", "John will come"),
        // And text with no apostrophe is untouched, which is the control.
        ("hello world", "hello world"),
    ] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }
}

/// **A full-width run is folded before anything reads it.**
///
/// `full_to_half`, also off upstream and also now on. What it fixes:
/// `text::segment_text`'s `classify` accepts `A-Za-z` and drops everything else,
/// so full-width Latin left the pipeline as *silence* — `Ｈｅｌｌｏ world`
/// phonemized to `wˈɜːld` and `Ｉ ａｍ here` to `hˈiːɹ`, and in Japanese
/// `ｈｅｌｌｏ` to nothing at all. A full-width digit was a second, quieter case:
/// the tagger reads those itself, so `１２３` was already correct, but `１５．６`
/// kept its full-width full stop and read 十五．六 rather than 十五点六.
///
/// The last row is the gap: the shipped FST folds 91 of the 239 characters in the
/// width block and `＃` is one of the three it does not, so a `＃` reaches
/// `classify` unfolded and is dropped there instead.
#[test]
fn folds_full_width_forms_before_the_grammar_reads_them() {
    for (input, expected) in [
        ("ＡＢＣ", "ABC"),
        ("Ｈｅｌｌｏ world", "Hello world"),
        ("Ｉ ａｍ here", "I am here"),
        ("１２３", "one hundred and twenty three"),
        ("１２３ cats", "one hundred and twenty three cats"),
        ("３Ｄ printer", "three D printer"),
        ("＃tag", "＃tag"),
    ] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }
}

/// The sentences the negative-weight extraction bug moved, and the ones it did
/// not.
///
/// These are the readings the negative-weight bug got wrong, run through the
/// engine that ships. The first seven were read along a path that is *more*
/// expensive than the grammar's cheapest; these are the readings the cheapest
/// path gives, asserted whole because a wrong reading here is a wrong sentence
/// out loud, not a stray word. The remaining nine were already right, and they
/// are here so that the fix cannot become a change of behaviour for the entity
/// classes the engine was vendored for.
///
/// Two rows need a word of explanation:
///
/// - `Call 555-1234.` — an earlier table of expected readings wrote
///   `five hundred and fifty five minus …`, and that `minus` is wrong. The
///   tagger reads `555-1234` as a `range`, and the cheapest verbalization of a
///   range is `… to …` at `-0.000100`; the telephone reading `… minus …` sits at
///   `0.000000`. Both were enumerated out of the composed FST. The table's row
///   stopped at the punctuation and carried the shipped reading's `minus` into
///   the expected column, which is why the expected value here is the shipped
///   reading and not that one.
/// - `It cost 1000 dollars.` — unchanged, and it reads `ten hundred`. That is
///   the grammar's own problem, not the extraction's: `1000` is tagged
///   `date { year: "1000" }`, where `ten hundred` and `one thousand` are a
///   genuine tie at `0.000100`, and the Python reference picks `ten hundred` as
///   well. That is deliberately left alone.
#[test]
fn reads_the_sentences_the_bug_moved_and_leaves_the_rest_where_they_were() {
    for (input, expected) in [
        (
            "I have 123 apples.",
            "I have one hundred and twenty three apples.",
        ),
        ("There are 100 people.", "There are one hundred people."),
        (
            "Total 1,234 items.",
            "Total one thousand two hundred and thirty four items.",
        ),
        ("About 1000000 people.", "About one million people."),
        (
            "It is 250 km away.",
            "It is two hundred and fifty kilometers away.",
        ),
        (
            "Call 555-1234.",
            "Call five hundred and fifty five to one thousand two hundred and thirty four.",
        ),
        (
            "Between 100 and 200 people.",
            "Between one hundred and two hundred people.",
        ),
        // Already right before the fix, and still right after it.
        ("Meet at 3:30pm.", "Meet at three thirty PM."),
        ("About 50% agreed.", "About fifty percent agreed."),
        ("She came 1st.", "She came first."),
        ("Use 1/2 cup.", "Use one half cup."),
        ("Made in 2024.", "Made in twenty twenty four."),
        ("Add 2,000 units.", "Add two thousand units."),
        ("Read page 42.", "Read page forty two."),
        ("Room 007.", "Room oh oh seven."),
        ("It cost 1000 dollars.", "It cost ten hundred dollars."),
    ] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }
}

/// A bare digit string reads as its cardinal, and this is the regression lock
/// for the negative-weight extraction bug.
///
/// `123` used to come out `one two three`, and that was written up as the engine
/// choosing among *equal-cost* readings. It was not equal-cost and it was not the
/// engine's taste: the composed FST has seven readings, the cardinal
/// `one hundred and twenty three` is the cheapest at `0.000000`, `one two three`
/// sits at `0.000200`, and `rustfst::shortest_path` — which assumes non-negative
/// weights and these grammars have `-0.0001` arcs — returned the expensive one.
///
/// The assertion is on the exact string and on a bare input, because that is the
/// case the old behaviour was pinned to and the one that must not come back.
#[test]
fn the_cheapest_reading_of_a_bare_integer_is_the_cardinal_one() {
    // The lock.
    assert_eq!(read("123").as_deref(), Some("one hundred and twenty three"));

    for (input, expected) in [
        ("100", "one hundred"),
        ("1,234", "one thousand two hundred and thirty four"),
        ("1,500 people", "one thousand five hundred people"),
        ("1000000", "one million"),
        // Not ours, and not changed: see the sentence table above.
        ("1000", "ten hundred"),
        ("1999", "nineteen ninety nine"),
        ("2024", "twenty twenty four"),
        // Short numbers, which were right on both sides of the bug.
        ("3", "three"),
        ("42", "forty two"),
        ("I have 3 cats", "I have three cats"),
    ] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }
}

// ---------------------------------------------------------- the pipeline

/// The English pipeline runs its numerals through the engine once the grammars
/// have been prepared.
///
/// Asserted in phonemes rather than in words, because that is what the pipeline
/// produces and because the difference between the two readers is audible:
/// `50%` used to lose the `%` entirely and `1st` used to be an "onest".
#[test]
fn the_pipeline_reads_numerals_through_the_engine() {
    let Some(phonemizer) = english_phonemizer() else {
        return;
    };

    for (text, expected) in [
        // "three thirty PM"
        ("3:30pm", "θɹˈiː θˈɜːdiː pˈiː ˈɛm"),
        // "fifty percent" — the word the old reader dropped.
        ("50%", "fˈɪftiː pɚsˈɛnt"),
        // "first" — the removed reader said "onest" here.
        ("1st", "fˈɜːst"),
        // "two thousand"
        ("2,000", "tˈuː θˈaʊzənd"),
        // "one hundred and twenty three" — the cardinal, not `one two three`.
        // The extraction fix has to reach the phonemes, not just the words.
        (
            "I have 123 apples.",
            "aɪ hæv wˈʌn hˈʌndɹəd ənd twˈɛntiː θɹˈiː ˈæpəlz.",
        ),
        // "I paid twenty dollars and fifty cents" (the cents rule)
        (
            "I paid $20.50",
            "aɪ pˈeɪd twˈɛntiː dˈɑlɚz ənd fˈɪftiː sˈɛnts",
        ),
        // "doctor Smith" — the abbreviation from `reads_abbreviations_…`, now
        // through the whole pipeline. The old output was "drive smith".
        ("Dr. Smith", "dˈɑktɚ smˈɪθ"),
        // A sentence with nothing for the engine to do is unchanged by it.
        ("hello world", "həlˈoʊ wˈɜːld"),
        ("I have 3 cats", "aɪ hæv θɹˈiː kˈæts"),
    ] {
        let ipa = phonemizer
            .phonemize_with(text, &english_options())
            .expect("phonemizes")
            .phonemes;
        assert_eq!(ipa, expected, "phonemizing {text:?}");
    }
}

/// The two steps around the tagger reach the phonemes.
///
/// Separate from the numeral test above because these are not numerals and because
/// the failure mode is different: a wrong number is a wrong word, whereas these
/// were *silence* (full-width runs) and *spelling* (`We'll` as `We` `L` `L`).
///
/// Each row is the reading the full-width form and its half-width twin both
/// produce, and that is the property rather than the strings: `ＡＢＣ` and `ABC`
/// used to differ by everything.
#[test]
fn the_pipeline_expands_contractions_and_folds_full_width() {
    let Some(phonemizer) = english_phonemizer() else {
        return;
    };

    for (text, expected) in [
        // "we will go" — the report that started this. The old reading was
        // `wiːˈɛl ˈɛl ɡˈoʊ`: `We`, then `L`, `L`.
        ("We'll go", "wiː wɪl ɡˈoʊ"),
        ("We’ll go", "wiː wɪl ɡˈoʊ"),
        ("we will go", "wiː wɪl ɡˈoʊ"),
        // "do not"/"it is" — `'` and `’` again, mid-sentence.
        ("don't", "duː nɑt"),
        ("It’s fine", "ɪt ɪz fˈaɪn"),
        ("it is fine", "ɪt ɪz fˈaɪn"),
        // "ABC" — three letters, from a spelling `classify` used to drop whole.
        ("ＡＢＣ", "ə bˈiː sˈiː"),
        ("ABC", "ə bˈiː sˈiː"),
        // "Hello world" — the `Ｈ` used to be the only silent letter, and then
        // the rest of the word.
        ("Ｈｅｌｌｏ world", "həlˈoʊ wˈɜːld"),
        ("Hello world", "həlˈoʊ wˈɜːld"),
        // A full-width digit run, through the folding rather than the tagger's
        // own full-width reading of it.
        ("１２３ cats", "wˈʌn hˈʌndɹəd ənd twˈɛntiː θɹˈiː kˈæts"),
    ] {
        let ipa = phonemizer
            .phonemize_with(text, &english_options())
            .expect("phonemizes")
            .phonemes;
        assert_eq!(ipa, expected, "phonemizing {text:?}");
    }
}

/// What an unprepared caller gets now: a reading where there is one, an error
/// where there is not.
///
/// The reader this replaced (`num2words`) is gone — see `Cargo.toml` — so English
/// without the engine has nothing to read a *character* with, and the two halves of
/// that are worth pinning together because the boundary between them is the whole
/// design:
///
/// - **A character with no reading of its own is refused.** A digit, a symbol the
///   grammar maps to a word, a full-width form. Reading the sentence anyway is what
///   this pipeline used to do — `I have 3 cats` → `aɪ hæv kˈæts`, the 3 gone — and
///   it is the failure the numeral step exists to prevent. `prepare` is the fix,
///   so the error is `NotPrepared` and not a pipeline failure.
/// - **A worse reading of ordinary letters is still a reading.** `We'll` was
///   `We` `L` `L` and is again: the contraction tables live in the engine, so an
///   unprepared caller gets the old phonemes rather than an error — the same
///   trade `ToneRules::Off` makes for Chinese, and the reason the engine can be
///   removed from a pipeline without changing what that pipeline is.
///
/// Everything in the second half is deliberately *not* in the first: see
/// `tn::gate::drops_without_engine` for where the line is and why it is not just
/// `needs_normalization`.
#[test]
fn an_unprepared_english_pipeline_refuses_what_has_no_reading_and_reads_the_rest() {
    let phonemizer = Phonemizer::new();

    for text in [
        // A digit.
        "I have 3 cats",
        // The classes the engine exists for, where the old reader dropped the
        // character rather than mispronouncing it.
        "50%",
        "1st",
        "Ｈｅｌｌｏ world",
    ] {
        let error = phonemizer
            .phonemize_with(text, &english_options())
            .expect_err("no reader is left to fall back to");
        assert!(
            error.to_string().contains("dictionary-not-loaded"),
            "{text:?} should be refused as a missing dictionary, got {error}"
        );
    }

    for (text, expected) in [
        // "we will go" is what the engine says; without one the apostrophe is not
        // a letter, so `We'll` splits into `We` + `Ll`-as-letters.
        ("We'll go", "wiːˈɛl ˈɛl ɡˈoʊ"),
        ("We’ll go", "wiːˈɛl ˈɛl ɡˈoʊ"),
        // A capital run: the letters are the reading the engine may improve on,
        // and the unprepared pipeline has always spelled them.
        ("HTTP", "ˈeɪtʃ tˈiː tˈiː pˈiː"),
        // A shape-less abbreviation the engine expands (`Mon` → `Monday`).
        ("Mon", "mˈoʊn"),
        // And prose with nothing for the engine in it is untouched: the gate skips
        // it and the numeral step hands it back as it is.
        ("hello world", "həlˈoʊ wˈɜːld"),
    ] {
        let ipa = phonemizer
            .phonemize_with(text, &english_options())
            .expect("nothing here needs the engine to be read")
            .phonemes;
        assert_eq!(ipa, expected, "phonemizing {text:?} unprepared");
    }
}

// ------------------------------------------------------ the protocol edge

/// Every FST a language declares has to arrive, and the registry is where that is
/// decided.
///
/// Tested on the registry rather than through `Phonemizer`, because the wasm
/// boundary returns `Result<_, JsValue>` and building a `JsValue` panics off
/// wasm — the same split `tests/dictionary.rs` makes.
///
/// It used to be "both grammars or neither", and the third name is the point of
/// the rewrite: the preprocessor is required by the configuration, so a load that
/// stopped at the tagger and the verbalizer would leave a normalizer that fails at
/// the first sentence — and fails into the hand-written fallback, which is a
/// silently wrong answer rather than an error.
#[test]
fn the_grammars_and_the_preprocessor_all_have_to_arrive() {
    let Some(assets) = wetext_compressed(WETEXT_EN_NAMES) else {
        return;
    };
    let (name, bytes) = &assets[0];
    assert_eq!(name, WETEXT_EN_TN_TAGGER);

    let mut registry = DictionaryRegistry::new();
    registry.declare_required("kokoro-v1", "en-US").unwrap();
    registry.load(WETEXT_EN_TN_TAGGER, bytes).unwrap();

    let error = registry
        .finish()
        .expect_err("two of the three never arrived");
    assert_eq!(error.code(), "missing-dictionaries");
    for missing in [WETEXT_EN_TN_VERBALIZER, WETEXT_TN_FULL_TO_HALF] {
        assert!(
            error.to_string().contains(missing),
            "the message names {missing}, which is still missing: {error}"
        );
    }

    // Two of three is still not enough, which is the half a "both grammars"
    // check would have missed.
    registry
        .load(WETEXT_EN_TN_VERBALIZER, &assets[1].1)
        .unwrap();
    let error = registry
        .finish()
        .expect_err("the preprocessor never arrived");
    assert_eq!(error.code(), "missing-dictionaries");
    assert!(
        error.to_string().contains(WETEXT_TN_FULL_TO_HALF),
        "the message names the preprocessor: {error}"
    );

    // And the third completes it.
    registry.load(WETEXT_TN_FULL_TO_HALF, &assets[2].1).unwrap();
    registry.finish().unwrap();
}

/// 1,000-1,999 keep their leading "one", and the grammar is what provides it.
///
/// Upstream's `Cardinal.build_tagger` rewrites "one thousand" to "thousand" at
/// a negative weight, so the shortened reading used to win for this whole range.
/// The fix is in the grammar we build (`tools/fst-build/rules/en_cardinal.py`,
/// rebound in `build.py`), not in this crate — `read()` is the engine's own
/// answer, so the rows below fail if a rebuild loses the fix.
#[test]
fn one_thousand_reads_its_one() {
    for (input, expected) in [
        ("1,000", "one thousand"),
        ("1,234", "one thousand two hundred and thirty four"),
        ("1,500", "one thousand five hundred"),
        ("1,999", "one thousand nine hundred and ninety nine"),
        // Should not change
        ("2,000", "two thousand"),
        ("11,234", "eleven thousand two hundred and thirty four"),
        ("a thousand people", "a thousand people"),
        ("two thousand", "two thousand"),
    ] {
        assert_eq!(read(input).as_deref(), Some(expected), "reading {input:?}");
    }
}
