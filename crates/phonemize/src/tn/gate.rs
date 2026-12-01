//! A cheap filter in front of English text normalization.
//!
//! # Why there is a gate at all
//!
//! English TN is two weighted-FST compositions, and 92% of the cost is the
//! tagger: 33 ms for 710
//! characters of prose in a release build, growing linearly with the input. That
//! cost is paid on *every* English sentence, because upstream's English TN is
//! deliberately not gated on digits — `should_normalize` returns true for any
//! non-empty English text (the condition is `lang != "en"` in the Python
//! reference and in the vendored copy; see modification 5 in
//! `src/tn/wetext/NOTICE`). So the only place a cheaper decision can be
//! made is *before* the tagger.
//!
//! The gate answers one question — "could this text contain anything TN would
//! rewrite?" — and [`pipeline::phonemize_en`](crate::pipeline::phonemize_en)
//! returns the text unchanged when the answer is no.
//!
//! # It is an over-approximation, and it has to be
//!
//! Saying "skip" must never lose a rewrite; saying "run it" only costs the
//! composition that would have happened anyway. So every judgement here is
//! deliberately wide, and the widening is one-way: a new criterion is cheap, a
//! missed one is silent wrong audio.
//!
//! # It is not a second definition of what needs normalizing
//!
//! It cannot be, because it is not the authority — the normalizer is. What keeps
//! the two from drifting is a test rather than a promise:
//! `tests/tn_gate.rs` asserts, over a corpus, that a `false` from here implies
//! the tagger found nothing but `w` and `p` **and** that the whole normalizer
//! left the text alone. If the grammar gains a class this list does not cover,
//! that test goes red instead of the pipeline quietly getting worse.
//!
//! **The normalizer, not the tagger, because two of the criteria answer about the
//! steps around it.** English's configuration expands contractions and folds
//! full-width forms before and around the composition, so a sentence with an
//! apostrophe in it is one the normalizer changes whether or not the tagger has
//! anything to add — and the gate has to say so, because the composition is what
//! it is deciding about. The two predicates that answer for those steps name the
//! step they stand for, and `tn::engine`'s configuration is what makes them true.
//!
//! # Why a hand-written scan rather than a regex
//!
//! The criteria are all "does this character class occur" and "does this token
//! have this shape", which is a dozen lines of byte arithmetic. `regex` is
//! already in the dependency graph (the vendored engine's contraction tables use
//! it, and `piper-plus-g2p` links it), so it would cost no new dependency — but
//! it would cost a compiled automaton, and this runs on every English sentence
//! including the ones with nothing in them. The scan is allocation-free and
//! measures 3.6 µs for a 161-character sentence (release build, this machine),
//! against the 33 ms the composition it decides about costs — and 13.6–14.3 µs
//! before the criteria were merged, which is where the numbers below come from.
//!
//! # How many passes, and why it is not one
//!
//! Four of the criteria are per-character and share one pass. The other four are
//! about shape — two adjacent capitals, a dot closing a short word, a whole word
//! from `SHAPE_LESS_ABBREVIATIONS`, a key word before a numeral — and each keeps
//! its own traversal, because each is a different question with its own early
//! exit. Measured on that same sentence, the two word lists were 87% of the cost
//! when they were scanned once per entry (15 and 8 traversals); each is now one
//! traversal, and turned a 29-pass worst case into 5. A single state machine over
//! all four shapes would be a second implementation of the rules and a second
//! place for them to be wrong, for the few hundred nanoseconds left.
//!
//! **Equivalence is asserted, not assumed:**
//! `equivalence::the_merged_gate_agrees_with_the_one_it_replaced` compares this
//! implementation against a copy of the one it replaced over a corpus, over every
//! string of up to three characters from an alphabet that covers each criterion,
//! and over every list entry in every boundary context. A merge that changed one
//! answer fails there rather than in the pipeline's audio.
//!
//! # The two criteria that are not shapes
//!
//! `Mon`, `Mr`, `Ms`, `TV` and friends are rewritten by the grammar (`Mon` →
//! `Monday`, `Mr` → `Mister`) and have no distinguishing shape at all: they are
//! ordinary title-cased or all-caps words. They come from
//! `tn/english/data/whitelist/alternatives.tsv`, which the tagger reads as a
//! string map, and the only way to see them without running the tagger is to
//! know the words. `SHAPE_LESS_ABBREVIATIONS` is that list; the part of the same
//! class it cannot cover is quantified on it below.
//!
//! The second is ours rather than upstream's: `Chapter V` is a key word from
//! `tools/fst-build/rules/en_roman.py` followed by a numeral. `IV` is a capital
//! run and was caught by accident, but a single `V` is not, so before
//! `ROMAN_KEY_WORDS` existed the rule was correct and never ran.

use crate::tn::wetext::APOSTROPHES;

/// Characters upstream's `tn/english/data/whitelist/symbol.tsv` maps to a spoken
/// word, plus the `/` that only ever appears next to one of them.
///
/// The grammar composes every visible character *except* `/` with this table, so
/// a `/` on its own is not a rewrite — but a `/` is never on its own in practice
/// (`and/or`, `km/h`, `w/o`) and a URL's `://` is the same character. Keeping it
/// makes the rule one character class instead of a class plus an exception, and
/// the cost of being wrong is one extra composition.
///
/// The table is 22 rows and the two degree signs are separate rows mapping to the
/// same word; all 22 are here, which is three more than the brief listed (`¥`,
/// `°` and `º` are also in it).
fn is_normalized_symbol(character: char) -> bool {
    matches!(
        character,
        '&' | '#'
            | '@'
            | '§'
            | '™'
            | '®'
            | '©'
            | '_'
            | '%'
            | '*'
            | '+'
            | '/'
            | '='
            | '^'
            | '|'
            | '~'
            | '$'
            | '£'
            | '€'
            | '₩'
            | '¥'
            | '°'
            // Ours, not upstream's: `tools/fst-build/rules/en_symbols.py` reads
            // these, and a sentence holding only one of them would otherwise
            // reach the grammar never.
            | '×'
            | '÷'
            | '≈'
            | '±'
            | '≠'
            | '≤'
            | '≥'
            | '∞'
            | '√'
            | '∑'
            | '∏'
            | '∫'
            // Vulgar fractions. Upstream's fraction rule reads these, but they
            // are not ASCII digits and none of the other criteria sees them, so
            // `a ½ cup` was skipped and the glyph dropped by `keep_punctuation`.
            | '½' | '⅓' | '⅔' | '¼' | '¾' | '⅕' | '⅖' | '⅗' | '⅘' | '⅙' | '⅚'
            | '⅛' | '⅜' | '⅝' | '⅞' | '⅐' | '⅑' | '⅒'
            | 'º'
    )
}

/// Dot-less abbreviations whose *reading* the grammar changes and whose shape is
/// indistinguishable from an ordinary word.
///
/// The days, the titles and `Jr`, measured against the shipped grammars: `Mon` →
/// `Monday`, `Tu` → `Tuesday`, `Th` → `Thursday`, `Mr` → `Mister`, `Mrs` →
/// `Misses`, `Ms` → `Miss`, `Jr` → `junior`. The first 12 are upstream's
/// `tn/english/data/whitelist/alternatives.tsv` with its dot-less keys taken —
/// except that `Tue`, `Thu` and `Thurs` are in that table and are *not* tagged by
/// this build of the grammar, and are kept anyway, because the condition is one
/// the grammar would not have to announce and being early costs a false positive
/// rather than a wrong reading. `TV` is in the same table and is not here, because
/// its two capitals are already [`has_capital_run`]'s business. `Jr` is the one
/// entry that comes from `tts.tsv` instead.
///
/// # What this list is not
///
/// It is **not** a list of the grammar's abbreviations. Those are 3,050 rows of
/// upstream data (`tts.tsv`) and every one of them is tagged, because the tagger
/// reads the table as a string map and a string map has no shape. What is here is
/// the subset that has no dot, digit, symbol or capital run to be recognised by
/// *and* whose reading is a different word rather than the same word in capitals —
/// the subset that can be heard. What is missing from it: of the 1,127 shape-less
/// whitelist keys this gate skips, 182 change the phonemes and the other 945 are
/// proper nouns (`Acis`, `Uusi`, `Vrtis`) whose
/// capitalisation the pipeline's G2P spells out the same way either way.
const SHAPE_LESS_ABBREVIATIONS: [&str; 15] = [
    // Days.
    "Mon", "Tue", "Wed", "Thu", "Thur", "Thurs", "Fri", "Sat", "Sun", "Tu", "Th",
    // Titles.
    "Mr", "Mrs", "Ms", "Jr",
];

/// Whether English text normalization could change `text`.
///
/// A `false` is a promise that the normalizer would have returned the text
/// unchanged; a `true` costs one composition that may still find nothing to do.
/// Which criteria are in it, and why, is the module documentation; the test that
/// holds the promise is `tests/tn_gate.rs`.
///
/// The last two criteria are not about the *tagger* at all: they are about the two
/// steps the configuration runs around it, which upstream's gate has no term for
/// because upstream leaves both switches off. `step_rewrites_an_apostrophe` and
/// `step_rewrites_a_full_width_form` name the step each one stands for, so that a
/// switch turned on in `tn::engine` and a criterion added here are recognisably
/// the same decision.
pub fn needs_normalization(text: &str) -> bool {
    // Four of the criteria are per-character, and they are asked in one pass
    // rather than four. `is_ascii_digit` over `bytes()` and over `chars()` sees
    // the same characters — an ASCII digit is one byte and one char — so this is
    // the same question, asked once.
    if text.chars().any(|character| {
        character.is_ascii_digit()
            || is_normalized_symbol(character)
            || step_rewrites_an_apostrophe(character)
            || step_rewrites_a_full_width_form(character)
    }) {
        return true;
    }

    // The other four are about shape, and each is its own scan because each has
    // its own early exit: two adjacent capitals, a dot closing a short word, a
    // whole word from [`SHAPE_LESS_ABBREVIATIONS`], a key word before a numeral.
    has_capital_run(text)
        || has_terminated_abbreviation(text)
        || contains_shape_less_abbreviation(text)
        || has_contextual_roman(text)
}

/// The key words our Roman rule matches, lower-case.
///
/// It has to be the same list as `tools/fst-build/rules/en_roman.py`'s: the rule
/// rewrites `Chapter V` to `Chapter five`, and the gate is what lets that
/// sentence reach the grammar. A single capital `V` is not a capital *run*, so
/// without this criterion `Chapter V` was skipped and the `V` was read as a
/// letter — the rule was correct and never ran.
///
/// This is the one criterion that depends on a rule we added rather than on a
/// shape, and that is why it is written as words: there is no way to see
/// "key word followed by a Roman numeral" without knowing the key words.
const ROMAN_KEY_WORDS: &[&str] = &[
    // Upstream's six.
    "chapter",
    "class",
    "part",
    "article",
    "section",
    "paragraph",
    // Ours. Common nouns were deliberately removed: `the act I saw` became
    // "the act one saw" because `I` is a Roman numeral after any key word.
    "super bowl",
    "world war",
];

/// A key word followed by a Roman numeral token (`Chapter V`, `Super Bowl LVIII`).
///
/// Case-insensitive on the key word and on the numeral, boundary-checked on both
/// ends, and no allocation: this runs on every English sentence the other
/// criteria did not already send to the engine.
///
/// One traversal of the positions, trying each key word at each of them as plain
/// loops. It replaced one traversal *per key word* built from nested
/// `Iterator::any` calls, and the first-byte rejection in
/// [`is_contextual_roman_at`] is what makes most of the difference: 5.2 µs on a
/// 161-character sentence before, 1.5 µs after (release build, measured).
fn has_contextual_roman(text: &str) -> bool {
    let bytes = text.as_bytes();
    for start in 0..bytes.len() {
        for keyword in ROMAN_KEY_WORDS {
            let needle = keyword.as_bytes();
            if needle.len() > bytes.len() - start {
                continue;
            }
            if is_contextual_roman_at(bytes, start, needle) {
                return true;
            }
        }
    }
    false
}

/// Whether `needle` starts at `start` and is followed by a Roman numeral.
///
/// `start` is in range and `start + needle.len() <= bytes.len()`; the caller
/// checked either side.
fn is_contextual_roman_at(bytes: &[u8], start: usize, needle: &[u8]) -> bool {
    fn is_word(byte: u8) -> bool {
        byte.is_ascii_alphanumeric() || byte == b'_'
    }

    let end = start + needle.len();
    // The cheapest rejection first: most positions do not begin a key word, and
    // this is one byte rather than a slice comparison per candidate.
    if !bytes[start].eq_ignore_ascii_case(&needle[0]) {
        return false;
    }
    if start > 0 && is_word(bytes[start - 1]) {
        return false;
    }
    if !bytes[start..end].eq_ignore_ascii_case(needle) {
        return false;
    }
    let mut at = end;
    if at < bytes.len() && is_word(bytes[at]) {
        return false;
    }
    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
        at += 1;
    }
    let numeral = at;
    while at < bytes.len()
        && matches!(
            bytes[at].to_ascii_lowercase(),
            b'i' | b'v' | b'x' | b'l' | b'c' | b'd' | b'm'
        )
    {
        at += 1;
    }
    at > numeral && (at == bytes.len() || !is_word(bytes[at]))
}

/// Whether a character in `text` has no reading at all without the engine.
///
/// [`needs_normalization`] answers "is it worth asking the engine?" and is
/// deliberately eager — a shape it misses costs a reading. This answers a
/// different question: "does a character here leave the IPA unsaid if the engine
/// does not read it?" — and it is deliberately narrow, because it is what English
/// *refuses* a sentence over (`tn::NoReader`, `pipeline::PipelineError::Numerals`).
///
/// Three of the gate's seven criteria are about characters with no pronunciation
/// of their own: a digit (no dictionary has one), a symbol the grammar maps to a
/// word (`%`, `$`, `°` — dropped rather than read), and a full-width form, which
/// is not classified as a letter at all and so is dropped whole (`Ｈｅｌｌｏ` was
/// silence before the fold). The other four are about *readings* of ordinary
/// letters — a contraction, a capital run, an abbreviation — and English without
/// the engine has always read those, worse but audibly. That line is the whole
/// reason this is not spelled `!needs_normalization(...)`.
///
/// They disagree in both directions, which is the point:
/// `Hello world. This is a sentence.` fires the gate (the abbreviation rule is
/// allowed to guess wrong) and loses nothing with no engine, so it phonemizes
/// unprepared; `I have 3 cats` fires both, because the 3 would be read by nothing
/// else.
pub fn drops_without_engine(text: &str) -> bool {
    text.bytes().any(|byte| byte.is_ascii_digit())
        || text.chars().any(is_normalized_symbol)
        || text.chars().any(step_rewrites_a_full_width_form)
}

/// An apostrophe the `fix_contractions` step will expand.
///
/// Not a shape to be recognised but a fact about the shipped tables: they are
/// keyed under both spellings of the apostrophe ([`APOSTROPHES`], from
/// `tn::wetext::contractions`), so either one makes `We'll` / `We’ll` a rewrite —
/// `we will`. It is the same question the normalizer's own guard asks, and it has
/// to be, or the gate and the step disagree and the disagreeing direction is a
/// contraction that silently does not expand.
///
/// **Counting apostrophes as a reason to run the tagger is the cost of this
/// criterion.** English prose uses them constantly, so sentences that used to be
/// skipped wholesale now pay the composition — the price of the reading being
/// right, and the reason `We'll go` was `wiːˈɛl ˈɛl ɡˈoʊ` instead of
/// `wiː wɪl ɡˈoʊ`.
fn step_rewrites_an_apostrophe(character: char) -> bool {
    APOSTROPHES.contains(&character)
}

/// A character the `full_to_half` step will fold to its ASCII form.
///
/// The foldable range is U+FF01–U+FF5E, measured against the shipped FST: 91 of
/// the 239 characters in the whole width block move, and the ones that do not are
/// the half-width katakana and hangul and the currency signs, which this step
/// leaves alone and `text.rs` drops anyway. The criterion is deliberately the
/// *wider* block, so that a `＃` — one of the three the FST does not fold — costs
/// a composition instead of being missed, and the two curly double quotes, which
/// the FST does fold to `"`.
///
/// It has to be *here* rather than only in the FST: the preprocessor runs inside
/// `tn::normalize`, which is a call this gate can prevent. `ＡＢＣ` returned
/// `false` before this criterion existed, and the sentence it was in lost its
/// Latin — `Ｈｅｌｌｏ world` phonemized to `wˈɜːld`.
fn step_rewrites_a_full_width_form(character: char) -> bool {
    matches!(character, '\u{ff01}'..='\u{ff5e}' | '\u{201c}' | '\u{201d}')
}

/// Two ASCII capitals in a row: `TV`, `USA`, `II`, and the initials of a name.
///
/// Upstream tags this shape directly — the tagger has an `UPPER (("." | ". ")
/// UPPER){2,}` rule — and it is also how `U.S.A.` is reached, where the capitals
/// are separated by dots rather than adjacent (that one [`has_terminated_abbreviation`]
/// catches first). `IV` and `III` are caught here as *false* positives: upstream
/// ships a Roman rule but deliberately leaves it out of the default English
/// pipeline, so those are `w` and this is a wasted composition.
fn has_capital_run(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes
        .windows(2)
        .any(|pair| pair[0].is_ascii_uppercase() && pair[1].is_ascii_uppercase())
}

/// A `.` that closes a 1–5 letter token which has something after it.
///
/// This is the shape of `Dr. Smith`, `Ph.D.` and `U.S.A.`, all of which the
/// grammar tags `whitelist`; the 1–5 bound is upstream's (`Dr`, `Mrs`, `Prof`,
/// `Co`, `Inc`, `Ltd`, `Ph`), and the trailing-text condition is what keeps the
/// rule from firing on every sentence that ends in a short word — `the mat.` is
/// a period, not an abbreviation.
///
/// **A sentence-final `Dr.` is the case that condition gets wrong.** The grammar
/// does tag it, so `Contact Dr.` is read `Contact doctor` and this returns
/// `false`. It is left that way on purpose: the alternative is to fire on prose
/// whose sentences end in any word of five letters or fewer, which is a large
/// fraction of real input, and the cost of this one is a miss on a shape that is
/// rare at the end of a sentence.
fn has_terminated_abbreviation(text: &str) -> bool {
    let bytes = text.as_bytes();
    for (dot, byte) in bytes.iter().enumerate() {
        if *byte != b'.' || dot + 1 == bytes.len() {
            continue;
        }
        let mut start = dot;
        while start > 0 && bytes[start - 1].is_ascii_alphabetic() {
            start -= 1;
        }
        if (1..=5).contains(&(dot - start)) {
            return true;
        }
    }
    false
}

/// Whether `text` contains one of [`SHAPE_LESS_ABBREVIATIONS`] as a whole word.
///
/// A whole word is a maximal run of ASCII alphanumerics, which is what a
/// boundary check on both ends means: any match has to sit inside one such run
/// and to cover it, because the list is pure ASCII. So this is one pass over the
/// runs rather than one pass per entry — the previous `windows` version scanned
/// the text fifteen times, which was 9.7 µs of the 17.1 µs a 161-character
/// sentence cost the whole gate (measured).
///
/// Case-sensitive, the way the grammar is: `mon` is not a rewrite, `Mon` is.
fn contains_shape_less_abbreviation(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if !bytes[index].is_ascii_alphanumeric() {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_alphanumeric() {
            index += 1;
        }
        // The slice is safe because every byte of a run of ASCII alphanumerics
        // is ASCII, so `start` and `index` are both character boundaries.
        if SHAPE_LESS_ABBREVIATIONS.contains(&&text[start..index]) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The criteria, one case each, in the shape the pipeline will see.
    #[test]
    fn fires_on_every_criterion() {
        // A digit.
        assert!(needs_normalization("I have 3 cats"));
        // A symbol from the whitelist table.
        for symbol in "&#@§™®©_%*+/=^|~$£€₩¥°º".chars() {
            assert!(
                needs_normalization(&format!("a {symbol} b")),
                "{symbol} is in symbol.tsv"
            );
        }
        // A capital run, and the two-dot initialism it does not catch on its own.
        assert!(needs_normalization("watching TV"));
        assert!(needs_normalization("the U.S.A."));
        // A terminated abbreviation.
        assert!(needs_normalization("Dr. Smith"));
        assert!(needs_normalization("Ph.D. in physics"));
        // A shape-less alternative.
        assert!(needs_normalization("see you on Mon morning"));
        // A Roman numeral in a context our rule reads. A single capital is not a
        // capital run, so this is the one criterion that has to name the words.
        assert!(needs_normalization("Chapter V"));
        assert!(needs_normalization("super bowl LVIII"));
        assert!(needs_normalization("Book III"));
    }

    /// And the negative side: prose with none of the above is skipped.
    #[test]
    fn stays_quiet_on_prose_with_nothing_in_it() {
        for prose in [
            "the quick brown fox jumps over the lazy dog",
            "Hello there, how are you?",
            "This is a sentence, and another one follows it.",
            "a well-known fact about the world",
            // A key word with no Roman numeral after it is not a rewrite.
            "a book on the table",
            // A capital V that is not preceded by a key word is not one either.
            "I have a V neck",
        ] {
            assert!(!needs_normalization(prose), "{prose:?}");
        }
    }

    /// A sentence-final period is not an abbreviation, and that is the whole
    /// reason the trailing-text condition exists.
    #[test]
    fn a_sentence_final_period_is_not_an_abbreviation() {
        assert!(!needs_normalization("The cat sat on the mat."));
        assert!(!needs_normalization("It is done."));
        // But the same shape mid-sentence is one, because that is `Dr. Smith`.
        assert!(needs_normalization("the mat. Then it ended"));
    }

    /// The shape-less list matches whole words only.
    #[test]
    fn the_shape_less_list_matches_whole_words() {
        assert!(needs_normalization("I saw Mrs Smith"));
        assert!(needs_normalization("Mrs. Smith"));
        // Not a word: `Money` and `Sunshine` contain `Mon`/`Sun`.
        assert!(!needs_normalization("save your money"));
        assert!(!needs_normalization("the sunshine was lovely"));
    }
}

/// The implementation [`needs_normalization`] replaced, kept so the replacement
/// can be *shown* to be the same function rather than assumed to be.
///
/// This is the gate as it stood before the per-character criteria were asked in
/// one pass and the two word lists were scanned once each: one traversal per
/// criterion, `windows` per abbreviation, nested `Iterator::any` for the Roman
/// criterion. It is a copy rather than a wrapper on purpose — an equivalence test
/// between an implementation and itself asserts nothing.
#[cfg(test)]
mod reference {
    use super::*;

    pub fn needs_normalization(text: &str) -> bool {
        text.bytes().any(|byte| byte.is_ascii_digit())
            || text.chars().any(is_normalized_symbol)
            || has_capital_run(text)
            || has_terminated_abbreviation(text)
            || contains_shape_less_abbreviation(text)
            || has_contextual_roman(text)
            || text.chars().any(step_rewrites_an_apostrophe)
            || text.chars().any(step_rewrites_a_full_width_form)
    }

    fn contains_shape_less_abbreviation(text: &str) -> bool {
        let bytes = text.as_bytes();
        SHAPE_LESS_ABBREVIATIONS.iter().any(|word| {
            let word = word.as_bytes();
            bytes
                .windows(word.len())
                .enumerate()
                .any(|(start, window)| {
                    window == word
                        && !bytes
                            .get(start.wrapping_sub(1))
                            .is_some_and(|byte| byte.is_ascii_alphanumeric())
                        && !bytes
                            .get(start + word.len())
                            .is_some_and(|byte| byte.is_ascii_alphanumeric())
                })
        })
    }

    fn has_contextual_roman(text: &str) -> bool {
        fn is_word(byte: u8) -> bool {
            byte.is_ascii_alphanumeric() || byte == b'_'
        }

        let bytes = text.as_bytes();
        ROMAN_KEY_WORDS.iter().any(|keyword| {
            let needle = keyword.as_bytes();
            if needle.len() > bytes.len() {
                return false;
            }
            (0..=bytes.len() - needle.len()).any(|start| {
                if !bytes[start..start + needle.len()].eq_ignore_ascii_case(needle) {
                    return false;
                }
                if start > 0 && is_word(bytes[start - 1]) {
                    return false;
                }
                let mut at = start + needle.len();
                if at < bytes.len() && is_word(bytes[at]) {
                    return false;
                }
                while at < bytes.len() && bytes[at].is_ascii_whitespace() {
                    at += 1;
                }
                let numeral = at;
                while at < bytes.len()
                    && matches!(
                        bytes[at].to_ascii_lowercase(),
                        b'i' | b'v' | b'x' | b'l' | b'c' | b'd' | b'm'
                    )
                {
                    at += 1;
                }
                at > numeral && (at == bytes.len() || !is_word(bytes[at]))
            })
        })
    }
}

#[cfg(test)]
mod equivalence {
    use super::*;

    /// Every string in the corpus, plus every short string over an alphabet that
    /// covers each criterion and each boundary rule, must be judged the same way
    /// by the merged implementation and the reference one.
    ///
    /// Exhaustive rather than sampled where that is affordable: all strings of up
    /// to three characters over [`ALPHABET`] is 1,000-odd sentences' worth of
    /// near-misses — `Mrs`, `mrs`, `.Mon`, `A.` — which is where a boundary rule
    /// that was merged wrong would show up. The word lists are exercised
    /// separately with every context a whole-word rule can get wrong.
    #[test]
    fn the_merged_gate_agrees_with_the_one_it_replaced() {
        for text in CORPUS {
            assert_eq!(
                needs_normalization(text),
                reference::needs_normalization(text),
                "{text:?}"
            );
        }

        let alphabet: Vec<char> = "aA .1VvMxXrsoTuhn_’$Ｈ½éd日\t-pcwl".chars().collect();
        let mut buffer: Vec<char> = Vec::new();
        for first in &alphabet {
            buffer.push(*first);
            compare(&buffer.iter().collect::<String>());
            for second in &alphabet {
                buffer.push(*second);
                compare(&buffer.iter().collect::<String>());
                for third in &alphabet {
                    buffer.push(*third);
                    compare(&buffer.iter().collect::<String>());
                    buffer.pop();
                }
                buffer.pop();
            }
            buffer.pop();
        }

        // Both word lists, in every context that changes a boundary verdict.
        let contexts = ["", " ", ".", "_", "-", "\t", "x", "X", "1", "日"];
        for word in SHAPE_LESS_ABBREVIATIONS {
            for before in contexts {
                for after in contexts {
                    compare(&format!("{before}{word}{after}"));
                }
            }
            // And the same word in lower case, which the gate must ignore.
            compare(&word.to_ascii_lowercase());
        }
        for keyword in ROMAN_KEY_WORDS {
            for before in contexts {
                for numeral in ["", " ", "  ", "V", " v", "x.", "V1", "\tX", "II", "i"] {
                    for after in contexts {
                        compare(&format!("{before}{keyword}{numeral}{after}"));
                        compare(&format!(
                            "{before}{}{numeral}{after}",
                            keyword.to_uppercase()
                        ));
                    }
                }
            }
        }
    }

    fn compare(text: &str) {
        assert_eq!(
            needs_normalization(text),
            reference::needs_normalization(text),
            "the merged gate disagrees with the reference on {text:?}"
        );
    }

    /// The corpus the equivalence test runs over: one entry per criterion, one
    /// per near-miss, and the prose the gate exists for.
    const CORPUS: &[&str] = &[
        "",
        " ",
        "\t\n",
        "the quick brown fox jumps over the lazy dog",
        "It was the best of times, it was the worst of times.",
        "Hello there, how are you?",
        "The cat sat on the mat.",
        "the mat. Then it ended",
        "I have 3 cats",
        "１２３",
        "ＡＢＣ",
        "Ｈｅｌｌｏ world",
        "watching TV",
        "the U.S.A.",
        "Dr. Smith",
        "Ph.D. in physics",
        "see you on Mon morning",
        "I saw Mrs Smith",
        "Mrs. Smith",
        "save your money",
        "the sunshine was lovely",
        "Chapter V",
        "super bowl LVIII",
        "Book III",
        "chapter five",
        "I have a V neck",
        "a book on the table",
        "We'll go",
        "We’ll go",
        "We'll go, we've been",
        "a ½ cup",
        "50%",
        "$20.50",
        "x = y",
        "x=y",
        "km/h",
        "and/or",
        "the act I saw",
        "Class IV laser",
        "paragraph",
        "articles",
        "part-time work",
        "section 5",
        "Section V",
        "Super Bowl",
        "world war two",
        "World War II",
        "a well-known fact",
        "the lowercase opening is fine too",
        "This sentence has a comma, a pause, and nothing else.",
        "你好世界",
        "hello 世界",
        "東京は日本の首都です。",
        "un emoji 🙂 here",
        "  leading and trailing  ",
        "E=mc^2",
        "°C and 100ºF",
        "Mr. and Mrs. Smith",
        "Jr. is here",
        "Thurs.",
        "Thursday",
        "Thu Thu",
        "Thur",
        "M o n",
        "1st 2nd 3rd 21st",
        "10/4/2024",
        "3:30pm",
        "one_two",
        "_Mon_",
        "mon_",
        "Mon_",
    ];
}
