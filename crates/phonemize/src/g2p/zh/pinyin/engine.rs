//! The lookup and segmentation engine.
//!
//! Everything here is a free function over [`PinyinData`], not a struct holding
//! one, and it returns **indices and numbers rather than strings or owned
//! records**. Two consequences, both deliberate:
//!
//! - The same code reads the shipped `.rodata` table and a test's miniature
//!   dictionary; there is no second implementation to drift.
//! - Nothing here allocates beyond the vectors the answer itself needs — the
//!   dynamic-programming states, the character list, the per-position readings,
//!   and one reusable buffer for the pattern ids of the trie path. The `Vec<Match>`
//!   that the hash-map version built for every phrase in the text, and the second
//!   one of chosen patterns, are gone.
//!
//! # The segmentation
//!
//! This is `pinyin-pro`'s `maxProbability`, and the details that look like
//! implementation noise are the reference's own order of operations:
//!
//! - Candidates for a position are offered **longest phrase first**, then the
//!   following shorter ones, and the single unread character **last**.
//! - Ties go to the candidate offered later, so a shorter phrase beats an equally
//!   probable longer one, and an unread character beats an equally probable
//!   phrase.
//! - Probabilities are compared as `(decimal, probability)`, where `decimal`
//!   counts the times the running product has been rescaled by `1e300`. A larger
//!   `decimal` means a smaller value, and it is compared first.
//!
//! The walk down the trie visits the prefixes of the text in ascending length, so
//! the candidate order above is the walk's reverse. That is one `.rev()` rather
//! than the match list the old implementation had to collect and then read
//! backwards.

use super::schema::{PinyinData, BMP_END, BMP_START, NO_PATTERN, NO_SYLLABLE};
use super::split_reading;

/// `Probability.DICT` — what a phrase from `DICT2`–`DICT5` is worth.
const PROBABILITY_DICT: f64 = 2e-8;
/// `Probability.Rule` — what a numeral rule is worth. Lower, so a dictionary
/// phrase wins where both cover the same characters.
const PROBABILITY_RULE: f64 = 1e-12;
/// `Probability.Unknown` — what a character no pattern covers is worth.
const PROBABILITY_UNKNOWN: f64 = 1e-13;

/// Children up to this many are found by a linear scan; more by binary search.
///
/// The reference builds a hash map per node. The root has one child per distinct
/// first character — a few thousand — and every other node has a handful, so the
/// two strategies split on the only number that matters.
const LINEAR_SCAN_CHILDREN: usize = 8;

/// One position's best segmentation: the suffix starting there.
#[derive(Debug, Clone, Copy)]
struct DpState {
    /// The product of the probabilities in the suffix, kept out of the subnormal
    /// range by [`check_decimal`].
    probability: f64,
    /// How many times `probability` has been rescaled by `1e300`. Smaller is
    /// larger.
    decimal: i32,
    /// The pattern that starts here, or [`NO_PATTERN`] if this position is read
    /// on its own.
    pattern_id: u16,
    /// Where the forward walk resumes after this position is consumed: past the
    /// pattern, or one character on. Always greater than the position itself,
    /// which is what keeps the reconstruction loop moving inside the wasm.
    next_index: u32,
}

/// The state at the end of the text: the empty suffix, with a probability of 1.
const TERMINAL: DpState = DpState {
    probability: 1.0,
    decimal: 0,
    pattern_id: NO_PATTERN,
    next_index: 0,
};

/// A character's first reading, as an index into [`PinyinData::syllables`].
///
/// "First" is `pinyin-pro`'s priority order, which is the reading a character
/// gets when nothing around it says otherwise.
pub(crate) fn first_reading(data: &PinyinData<'_>, character: char) -> Option<u16> {
    let code = character as u32;
    if (BMP_START..=BMP_END).contains(&code) {
        let reading = data.bmp_chars[(code - BMP_START) as usize];
        (reading != NO_SYLLABLE).then_some(reading)
    } else {
        data.other_chars
            .binary_search_by_key(&character, |(candidate, _)| *candidate)
            .ok()
            .map(|index| data.other_chars[index].1)
    }
}

/// A character no chosen phrase covers.
///
/// The order is `pinyin-pro`'s `getProcessFuncs`: 々, then 了, then 一/不, then
/// the table. Each rule returns early, so 々 never reaches the sandhi rules even
/// though it is in neither list.
pub(crate) fn special_reading(
    data: &PinyinData<'_>,
    character: char,
    previous: Option<char>,
    next: Option<char>,
) -> Option<u16> {
    let special = &data.special;

    // 々 is the reduplication mark: it is read as the character before it.
    if character == '々' {
        return previous
            .and_then(|before| first_reading(data, before))
            .or_else(|| by_character(special.default, character));
    }

    // 了 with no Chinese character before it is liǎo rather than the neutral
    // `le` the table gives it first. The check is on the *character*, not on the
    // reading: `pinyin-pro` asks whether the previous position is in the
    // dictionary at all.
    if character == '了' && previous.is_none_or(|before| first_reading(data, before).is_none()) {
        return by_character(special.default, character);
    }

    if let Some(rules) = sandhi_rules(special.sandhi, character) {
        // 看一看, 去不去: between two of the same character, no tone at all.
        // Checked before the tone rule, and the middle character has to be one
        // the dictionary knows — otherwise 一 and 不 would change tone on the
        // strength of a repeated non-Chinese character.
        let repeated = previous.is_some()
            && previous == next
            && previous.is_some_and(|before| first_reading(data, before).is_some());
        if repeated {
            return by_character(special.neutral, character);
        }

        // Otherwise the tone comes from the *next* character's own first
        // reading — not from the reading it ends up with in context, which is
        // what makes this a local rule in `pinyin-pro` too.
        if let Some(follower) = next {
            if special
                .ignored
                .binary_search(&(character, follower))
                .is_err()
            {
                let tone = first_reading(data, follower)
                    .and_then(|reading| split_reading(data.syllables[reading as usize]).1);
                if let Some(tone) = tone {
                    if let Some((_, _, reading)) = rules.iter().find(|(_, value, _)| *value == tone)
                    {
                        return Some(*reading);
                    }
                }
            }
        }
    }

    first_reading(data, character)
}

/// Every character's reading, in order, with the phrase and tone rules applied.
///
/// `None` where `pinyin-pro` has no reading for the character, which is why the
/// result has one entry per character rather than being shorter.
pub(crate) fn readings(data: &PinyinData<'_>, text: &str) -> Vec<Option<u16>> {
    let characters: Vec<char> = text.chars().collect();
    let length = characters.len();
    if length == 0 {
        return Vec::new();
    }

    // `states[at]` is the best segmentation of `characters[at..]`, and the one
    // past the end is the empty suffix. Every entry below `length` is overwritten
    // by the loop, which runs backwards so that `states[start + 1]` is final by
    // the time `start` needs it.
    let mut states = vec![TERMINAL; length + 1];
    states[length].next_index = length as u32;

    // The pattern ids the walk down the trie found, in ascending length. One
    // buffer for the whole call: it stays unallocated unless a phrase actually
    // matches, and the trie path is at most the longest phrase.
    let mut found: Vec<u16> = Vec::new();

    for start in (0..length).rev() {
        let mut best: Option<DpState> = None;

        // Starters are a bitmap lookup, so a character no phrase begins with
        // costs one bit test rather than a trie descent. Characters outside the
        // bitmap's range are answered by the root's children, which is what makes
        // a test dictionary of arbitrary characters work the same way.
        if starts_phrase(data, characters[start]) {
            let mut node = 0;
            for &character in &characters[start..] {
                let Some(child) = child_of(data, node, character) else {
                    break;
                };
                node = child;
                let pattern_id = data.trie_nodes[node].pattern_id;
                if pattern_id != NO_PATTERN {
                    found.push(pattern_id);
                }
            }

            // Longest first, then shorter, then the unread character below — the
            // order `pinyin-pro` offers its candidates in, and the reason ties go
            // to the shortest phrase: `better` gives them to the later candidate.
            for &pattern_id in found.iter().rev() {
                let pattern = data.patterns[pattern_id as usize];
                let probability = if pattern.is_rule {
                    PROBABILITY_RULE
                } else {
                    PROBABILITY_DICT
                };
                // The suffix a pattern leaves is the one *past its end*, which is
                // why the loop runs over start positions and reads `start + len`
                // rather than reusing `start + 1`. Every such state is final:
                // it belongs to a position the backwards loop has already done.
                let suffix = states[start + pattern.char_len as usize];
                let candidate = check_decimal(DpState {
                    probability: probability * suffix.probability,
                    decimal: suffix.decimal,
                    pattern_id,
                    next_index: start as u32 + pattern.char_len as u32,
                });
                best = Some(better(best, candidate));
            }
            found.clear();
        }

        let suffix = states[start + 1];
        let unknown = check_decimal(DpState {
            probability: PROBABILITY_UNKNOWN * suffix.probability,
            // `pinyin-pro` 3.29.4 passes `0` here and the reference is wrong: the
            // unknown character's probability is multiplied by the suffix's, so
            // it carries the suffix's rescale count, as the pattern candidate
            // above does. With `0`, the first rescale in the suffix makes every
            // position before it prefer the unknown candidate regardless of
            // probability — 20 × 银行行长 reads its *first* 银行行长 as
            // `xing2 chang2`. Deliberate divergence, pinned by
            // `a_long_run_keeps_the_phrases_at_its_start`.
            decimal: suffix.decimal,
            pattern_id: NO_PATTERN,
            next_index: start as u32 + 1,
        });
        states[start] = better(best, unknown);
    }

    // The forward walk. A position whose state chose a pattern writes that
    // pattern's readings and jumps past it; every other position is read on its
    // own, which is how the gaps between chosen phrases are filled. Because
    // `next_index` is always past the position it belongs to, this touches each
    // character exactly once and never allocates a pattern list.
    let mut readings: Vec<Option<u16>> = vec![None; length];
    let mut at = 0;
    while at < length {
        let state = states[at];
        if state.pattern_id != NO_PATTERN {
            let pattern = data.patterns[state.pattern_id as usize];
            let first = pattern.reading_start as usize;
            let count = pattern.char_len as usize;
            for offset in 0..count {
                if let (Some(slot), Some(&reading)) = (
                    readings.get_mut(at + offset),
                    data.pattern_readings.get(first + offset),
                ) {
                    *slot = Some(reading);
                }
            }
            let next = state.next_index as usize;
            // The guard is here because a loop inside the wasm takes the worker
            // with it, and a malformed table is the only way this can fire.
            if next <= at {
                break;
            }
            at = next;
        } else {
            let previous = at.checked_sub(1).map(|index| characters[index]);
            let next = characters.get(at + 1).copied();
            readings[at] = special_reading(data, characters[at], previous, next);
            at += 1;
        }
    }

    readings
}

/// The IPA template for a toneless syllable, or `None` if the table lacks it.
pub(crate) fn ipa_template<'a>(data: &PinyinData<'a>, toneless: &str) -> Option<&'a str> {
    data.syllable_ipa
        .binary_search_by(|entry| (*entry.0).cmp(toneless))
        .ok()
        .map(|index| data.syllable_ipa[index].1)
}

/// Whether any phrase starts with this character.
fn starts_phrase(data: &PinyinData<'_>, character: char) -> bool {
    let code = character as u32;
    if (BMP_START..=BMP_END).contains(&code) {
        let bit = (code - BMP_START) as usize;
        data.starter_bitmap[bit / 64] & (1_u64 << (bit % 64)) != 0
    } else {
        child_of(data, 0, character).is_some()
    }
}

/// The child of `node` labelled `character`, as an index into the trie.
fn child_of(data: &PinyinData<'_>, node: usize, character: char) -> Option<usize> {
    let node = data.trie_nodes.get(node)?;
    let start = node.child_start as usize;
    let children = data
        .trie_nodes
        .get(start..start + node.child_len as usize)?;
    let index = if children.len() <= LINEAR_SCAN_CHILDREN {
        children.iter().position(|child| child.ch == character)?
    } else {
        children
            .binary_search_by_key(&character, |child| child.ch)
            .ok()?
    };
    Some(start + index)
}

/// The `(character, reading)` entries of a sorted slice, if any.
fn by_character(entries: &[(char, u16)], character: char) -> Option<u16> {
    entries
        .binary_search_by_key(&character, |(candidate, _)| *candidate)
        .ok()
        .map(|index| entries[index].1)
}

/// The sandhi rules for one character: a run of `(character, tone, reading)`.
fn sandhi_rules(entries: &[(char, u8, u16)], character: char) -> Option<&[(char, u8, u16)]> {
    let &(first, _, _) = entries.first()?;
    let &(last, _, _) = entries.last()?;
    if character < first || character > last {
        return None;
    }
    let start = entries.partition_point(|(candidate, _, _)| *candidate < character);
    let end = start + entries[start..].partition_point(|(candidate, _, _)| *candidate == character);
    (start < end).then_some(&entries[start..end])
}

/// `checkDecimal`: keep the probability out of the subnormal range.
///
/// Once, not in a loop, because that is what the original does — and it is
/// enough: every multiplication is by a value at least `1e-13`, so a single
/// rescale brings the result back above `1e-300`.
fn check_decimal(mut state: DpState) -> DpState {
    if state.probability < 1e-300 {
        state.probability *= 1e300;
        state.decimal += 1;
    }
    state
}

/// `getMaxProbability`: the better of two states.
///
/// Ties go to the candidate, and that is not a detail to tidy away: it decides
/// which of two equal-probability segmentations is read out, and the candidate
/// order is fixed by the loop in [`readings`].
fn better(existing: Option<DpState>, candidate: DpState) -> DpState {
    match existing {
        None => candidate,
        Some(existing) => {
            if existing.decimal < candidate.decimal {
                existing
            } else if existing.decimal == candidate.decimal {
                if existing.probability > candidate.probability {
                    existing
                } else {
                    candidate
                }
            } else {
                candidate
            }
        }
    }
}
