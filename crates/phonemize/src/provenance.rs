//! Character provenance: where each output character came from in the input.
//!
//! Word-level highlighting needs the reverse of what the pipeline produces: not
//! "this text became these phonemes" but "these phonemes came from this word".
//! Every transform the pipelines run is character-level — one input character
//! becomes none, one, or several output characters, all attributable to the
//! input character (or pair, for a composed half-width kana) that produced it —
//! so a text that carries, per character, the UTF-16 range it came from can be
//! transformed and still answer that question. The one transform that cannot is
//! the WeText engine ([`crate::tn`]), which rewrites whole spans (`123` →
//! `one hundred twenty three`) opaquely; [`SpannedText::aligned`] recovers the
//! verbatim parts by character, and only a word containing one of the engine's
//! own characters loses its span.
//!
//! Ranges are UTF-16 code units, not Rust `char` indices, because what slices
//! with them is JavaScript: `sentence.slice(charStart, charEnd)` is the
//! highlight, and JavaScript counts UTF-16 units.

/// What one input character becomes under [`SpannedText::map_chars`].
///
/// The heap-free form of the `Vec<char>` a per-character rewrite used to build:
/// "itself", or a short static string (`, ` for a punctuation mark). A rewrite
/// that drops a character returns an empty `Vec` instead, which costs the
/// allocation it always did; the maps that run on every sentence build no
/// collection per character.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Emitted {
    /// The character is kept unchanged.
    One(char),
    /// The character becomes a short static string.
    Str(&'static str),
}

impl IntoIterator for Emitted {
    type Item = char;
    type IntoIter = EmittedChars;

    fn into_iter(self) -> EmittedChars {
        match self {
            Emitted::One(ch) => EmittedChars::One(Some(ch)),
            Emitted::Str(text) => EmittedChars::Str(text.chars()),
        }
    }
}

/// The iterator [`Emitted`] becomes, over the stack rather than the heap.
#[derive(Debug, Clone)]
pub enum EmittedChars {
    One(Option<char>),
    Str(std::str::Chars<'static>),
}

impl Iterator for EmittedChars {
    type Item = char;

    fn next(&mut self) -> Option<char> {
        match self {
            EmittedChars::One(ch) => ch.take(),
            EmittedChars::Str(chars) => chars.next(),
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match self {
            EmittedChars::One(Some(_)) => (1, Some(1)),
            EmittedChars::One(None) => (0, Some(0)),
            EmittedChars::Str(chars) => chars.size_hint(),
        }
    }
}

/// Text plus, for each of its characters, the UTF-16 range of the original
/// input that character came from — or `None` for a character that cannot be
/// traced (one the WeText engine produced, whose origin nothing knows).
#[derive(Debug, Clone)]
pub struct SpannedText {
    text: String,
    /// `(start, exclusive end)` in UTF-16 units of the original input, per
    /// character of `text`. Starts are monotone non-decreasing — transforms
    /// reorder nothing.
    origin: Vec<Option<(u32, u32)>>,
    /// UTF-16 length of the original input; what an empty text's range is.
    input_utf16_len: u32,
}

/// The most `u32` cells [`SpannedText::aligned`] will allocate for the middle
/// of two texts: 16 MB at four bytes a cell.
///
/// The table is `input × output`, which a long sentence makes hundreds of
/// megabytes (5,000 × 6,000 characters is 120 MB), and on wasm32 the product can
/// wrap before the allocation is attempted. The alignment decides whether a word
/// keeps its highlight, so giving it up is a correct answer; the budget bounds
/// what one long text can cost instead of tuning that cost.
const MAX_ALIGNMENT_CELLS: usize = 4_000_000;

impl SpannedText {
    /// The text unchanged: character `i` came from character `i`.
    pub fn identity(text: &str) -> Self {
        let mut origin = Vec::with_capacity(text.chars().count());
        let mut utf16 = 0u32;
        for ch in text.chars() {
            let start = utf16;
            utf16 += ch.len_utf16() as u32;
            origin.push(Some((start, utf16)));
        }
        Self {
            text: text.to_string(),
            origin,
            input_utf16_len: utf16,
        }
    }

    /// The output of a rewrite this layer cannot follow, aligned back to the
    /// input by character.
    ///
    /// The WeText engine rewrites whole spans (`it's` → `it is`, `3` → `three`)
    /// and says nothing about what came from where. Dropping every span for
    /// such a sentence would cost word-level highlighting on most English
    /// prose, because contractions and numbers are why the engine runs at all.
    /// What *is* knowable is the part the engine left verbatim, and that is
    /// nearly all of it: the rewrite is local.
    ///
    /// So the output is aligned to the input by longest common subsequence, and
    /// each aligned character claims its match's range. An unaligned character
    /// — the engine's own output — claims nothing, and any word containing one
    /// loses its own span (see [`SpannedText::char_range`]) while the words
    /// around it keep theirs.
    ///
    /// The alignment is a claim about identical characters, not about meaning:
    /// a matched character is the same character in both texts, in order. When
    /// the engine reorders, a matched character can point at the wrong
    /// occurrence of a repeated character — the honest failure of a rule that
    /// never guesses, and one natural text normalization does not produce.
    ///
    /// A middle too large to align (see the `MAX_ALIGNMENT_CELLS` budget) claims
    /// nothing,
    /// while the characters the rewrite left verbatim at either end keep their
    /// exact ranges.
    pub fn aligned(before: &SpannedText, after: &str) -> Self {
        let input: Vec<char> = before.text.chars().collect();
        let output: Vec<char> = after.chars().collect();

        // The characters the two texts share at their ends are matches by
        // position, and no table is needed to see it. Stripping them is what
        // keeps a long sentence from allocating an input × output table: the
        // rewrite is local, so 20,000 characters with a handful of changes have
        // a handful of characters between the common prefix and the common
        // suffix.
        let prefix = input
            .iter()
            .zip(&output)
            .take_while(|(before, after)| before == after)
            .count();
        // Counted on what the prefix left, so the two cannot overlap when one
        // text is a prefix of the other.
        let suffix = input
            .iter()
            .rev()
            .zip(output.iter().rev())
            .take(input.len().min(output.len()) - prefix)
            .take_while(|(before, after)| before == after)
            .count();

        // match_of[i] = the input character output character `i` was matched
        // with, by LCS. The edges are mapped directly; only the middle can have
        // moved, and it needs the table.
        let mut match_of: Vec<Option<usize>> = vec![None; output.len()];
        for (index, matched) in match_of.iter_mut().take(prefix).enumerate() {
            *matched = Some(index);
        }
        for offset in 0..suffix {
            match_of[output.len() - 1 - offset] = Some(input.len() - 1 - offset);
        }

        let middle_input = &input[prefix..input.len() - suffix];
        let middle_output = &output[prefix..output.len() - suffix];
        let cells = middle_input
            .len()
            .checked_add(1)
            .zip(middle_output.len().checked_add(1))
            .and_then(|(rows, columns)| rows.checked_mul(columns));

        // Beyond the cell budget the middle claims nothing rather than grow
        // without bound: an alignment is a nicety (whether a word keeps its
        // highlight), and not having one is a correct answer. The edges above
        // keep their exact mapping either way.
        if let Some(cells) = cells.filter(|cells| *cells <= MAX_ALIGNMENT_CELLS) {
            // The table is 0..=len for both sides; the walk is the standard
            // one, taking the diagonal when the characters are equal. The table
            // is indexed `i * width + j` with `width = middle_output.len() + 1`,
            // so a row is one input character and the columns are the output
            // positions.
            let width = middle_output.len() + 1;
            let mut table = vec![0u32; cells];
            for (i, in_ch) in middle_input.iter().enumerate().rev() {
                for (j, out_ch) in middle_output.iter().enumerate().rev() {
                    let shared = if in_ch == out_ch {
                        table[(i + 1) * width + (j + 1)] + 1
                    } else {
                        table[(i + 1) * width + j].max(table[i * width + (j + 1)])
                    };
                    table[i * width + j] = shared;
                }
            }
            let mut i = 0usize;
            let mut j = 0usize;
            while i < middle_input.len() && j < middle_output.len() {
                if middle_input[i] == middle_output[j] {
                    match_of[prefix + j] = Some(prefix + i);
                    i += 1;
                    j += 1;
                } else if table[(i + 1) * width + j] >= table[i * width + (j + 1)] {
                    i += 1;
                } else {
                    j += 1;
                }
            }
        }

        // A match can land on a character an *earlier* alignment could not
        // trace — aligning an already-aligned text is the case — so a matched
        // index copies an origin only when it has one. `get` rather than an
        // index because `from_parts` does not enforce that `origin` has one
        // entry per character.
        let origin: Vec<Option<(u32, u32)>> = match_of
            .into_iter()
            .map(|matched| matched.and_then(|index| before.origin.get(index).copied().flatten()))
            .collect();
        Self {
            text: after.to_string(),
            origin,
            input_utf16_len: before.input_utf16_len,
        }
    }

    /// Assemble a text from its parts: the characters and where each came from.
    ///
    /// Not `pub fn identity`'s job — that is the "came from itself" case. This
    /// is what a context-sensitive rewrite (the canonical fold) hands back.
    ///
    /// `origin` has one entry per character of `text`, and the one caller
    /// (`canonical::fold_owned_spanned`) builds both in the same loop, so a
    /// mismatch is a caller bug rather than input. The check is a
    /// `debug_assert` rather than a `Result`: release wasm (where a panic would
    /// take the worker down) compiles it out, and the caller has no error path
    /// to take — the fold cannot fail. Keeping the signature infallible also
    /// means the constructor cannot tempt its caller into an `unwrap`.
    pub fn from_parts(text: String, origin: Vec<(u32, u32)>, input_utf16_len: u32) -> Self {
        debug_assert_eq!(
            text.chars().count(),
            origin.len(),
            "from_parts needs one origin per character"
        );
        Self {
            text,
            origin: origin.into_iter().map(Some).collect(),
            input_utf16_len,
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn into_text(self) -> String {
        self.text
    }

    /// The input range of output characters `from..to`, as UTF-16 offsets into
    /// the original input — or `None` when any of them is untraceable.
    ///
    /// The start is the first character's; the end, the last character's — so a
    /// character that consumed two input characters (composed ｶ + ﾞ) reaches
    /// both, and a dropped character inside a word belongs to the word's range
    /// while one *between* two words belongs to neither. A range over characters
    /// the rewrite produced is `None`: a span the pipeline cannot vouch for is
    /// no span.
    pub fn char_range(&self, from: usize, to: usize) -> Option<(u32, u32)> {
        // One origin cell per character, and `origin` is what the slice below
        // reads — so its length is the character count this check wants, without
        // walking the string to count them.
        let chars = self.origin.len();
        debug_assert!(from <= to && to <= chars, "char_range out of bounds");
        if from >= to {
            return None;
        }
        let slice = self.origin.get(from..to)?;
        if slice.iter().any(Option::is_none) {
            return None;
        }
        let (start, _) = slice.first()?.as_ref()?;
        let (_, end) = slice.last()?.as_ref()?;
        Some((*start, (*end).max(*start)))
    }

    /// Replace every character with zero or more, all attributed to it.
    ///
    /// This is the shape every character-level rewrite shares — the punctuation
    /// maps, the width fold, digit spelling — so it is the one primitive the
    /// spanned rewrites are written against. A rewrite with *context* (the
    /// canonical fold looks at the neighbours) does not fit and carries its own
    /// loop.
    ///
    /// [`Emitted`] is the stack form of the usual answers: a character kept, a
    /// character dropped, a character replaced by a short static string. A
    /// rewrite whose output is data rather than a constant can still return an
    /// owning iterator, which costs the allocation it always did.
    pub fn map_chars<I: IntoIterator<Item = char>>(&mut self, replace: impl Fn(char) -> I) {
        // `mem::take` rather than a `Vec<char>` of the whole text: the output is
        // built in place, so this loop allocates the two containers and nothing
        // per character.
        let previous = std::mem::take(&mut self.text);
        let mut text = String::with_capacity(previous.len());
        let mut origin = Vec::with_capacity(self.origin.len());
        for (ch, source) in previous.chars().zip(self.origin.drain(..)) {
            for emitted in replace(ch) {
                text.push(emitted);
                origin.push(source);
            }
        }
        self.text = text;
        self.origin = origin;
    }

    /// Remove leading and trailing whitespace ([`char::is_whitespace`], the set
    /// [`crate::text::normalize_punctuation`]'s `trim` uses).
    ///
    /// Both ends are found on the string itself rather than on a `Vec<char>` of
    /// it: this runs after every punctuation map, and the text it trims is the
    /// whole sentence.
    pub fn trim(&mut self) {
        let Some((start, _)) = self.text.char_indices().find(|(_, ch)| !ch.is_whitespace()) else {
            self.text.clear();
            self.origin.clear();
            return;
        };
        let end = self
            .text
            .char_indices()
            .rev()
            .find(|(_, ch)| !ch.is_whitespace())
            .map(|(index, ch)| index + ch.len_utf8())
            .unwrap_or(start);
        if start == 0 && end == self.text.len() {
            return;
        }
        // The origins are sliced by character index, not byte index: `start` and
        // `end` are byte offsets into the string.
        let first = self.text[..start].chars().count();
        let last = first + self.text[start..end].chars().count();
        self.origin.copy_within(first..last, 0);
        self.origin.truncate(last - first);
        self.text.truncate(end);
        self.text.drain(..start);
    }
}

/// [`Emitted::Str`] when the map has a replacement, [`Emitted::One`] when it does
/// not: the shape every one-table character map shares.
pub fn replace_or_keep(ch: char, with: Option<&'static str>) -> Emitted {
    match with {
        Some(with) => Emitted::Str(with),
        None => Emitted::One(ch),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(text: &str, char_index: usize) -> u32 {
        text.chars()
            .take(char_index)
            .map(|ch| ch.len_utf16() as u32)
            .sum()
    }

    #[test]
    fn identity_ranges_cover_their_own_characters() {
        let spanned = SpannedText::identity("hello, world");
        // `world` starts at char 7 and runs to the end of the input.
        let (start, end) = spanned.char_range(7, 12).expect("traceable");
        assert_eq!(start, utf16("hello, world", 7));
        assert_eq!(end, spanned.input_utf16_len);
    }

    #[test]
    fn one_input_character_expanded_to_two_words_is_their_shared_range() {
        let mut spanned = SpannedText::identity("ab");
        // Both output characters claim the first input character.
        spanned.map_chars(|ch| {
            if ch == 'a' {
                Emitted::Str("xx")
            } else {
                Emitted::One(ch)
            }
        });
        // "xx" (origin 0..1 twice), then 'b' (origin 1..2).
        let (start, end) = spanned.char_range(0, 2).expect("traceable");
        assert_eq!((start, end), (0, 1));
    }

    #[test]
    fn identity_ranges_of_multi_character_text() {
        let spanned = SpannedText::identity("ｶﾞです");
        // ｶ (0..1) ﾞ (1..2) で (2..3) す (3..4).
        assert_eq!(spanned.char_range(0, 1), Some((0, 1)));
        assert_eq!(spanned.char_range(2, 4), Some((2, 4)));
        // A composed pair shows up as one wider range once `fold` produces it;
        // the mechanism that makes that possible is the (start, end) pair.
    }

    #[test]
    fn dropped_characters_between_two_words_belong_to_the_earlier_word() {
        let mut spanned = SpannedText::identity("a\u{200b}b");
        // The empty `Vec` is the drop arm: `map_chars` takes any `IntoIterator`.
        spanned.map_chars(|ch| {
            if ch == '\u{200b}' {
                Vec::new()
            } else {
                vec![ch]
            }
        });
        // "ab": 'a' (0..1), 'b' (2..3). One word over both reaches the whole.
        let (start, end) = spanned.char_range(0, 2).expect("traceable");
        assert_eq!((start, end), (0, 3));
        // Two words leave the invisible character in neither.
        assert_eq!(spanned.char_range(0, 1), Some((0, 1)));
        assert_eq!(spanned.char_range(1, 2), Some((2, 3)));
    }

    #[test]
    fn trim_drops_only_the_ends() {
        let mut spanned = SpannedText::identity("  hi  ");
        spanned.trim();
        assert_eq!(spanned.text(), "hi");
        let (start, end) = spanned.char_range(0, 2).expect("traceable");
        assert_eq!((start, end), (2, 4));
    }

    #[test]
    fn an_empty_spanned_text_trims_to_nothing() {
        let mut spanned = SpannedText::identity("   ");
        spanned.trim();
        assert_eq!(spanned.text(), "");
        // No characters left, so there is no range.
        assert_eq!(spanned.char_range(0, 0), None);
    }
}

#[cfg(test)]
mod alignment_tests {
    use super::*;

    /// `spanned.text()` back as a string, for asserting on the aligned output.
    fn aligned_of(before_text: &str, after_text: &str) -> SpannedText {
        SpannedText::aligned(&SpannedText::identity(before_text), after_text)
    }

    #[test]
    fn the_unrewritten_part_keeps_its_origins() {
        // "it's fine" → "it is fine": "It", the space and " fine" match; the
        // engine's own "is" claims nothing.
        let aligned = aligned_of("It's fine", "It is fine");
        // "It" is verbatim; the space after it is on the unaligned side of the
        // rewrite, and one unaligned character takes the range with it.
        assert_eq!(aligned.char_range(0, 2), Some((0, 2)));
        assert_eq!(aligned.char_range(2, 3), None);
        // The output word "is" (characters 3..5) holds an aligned `s` and the
        // engine's own `i` — untraceable as a word, whatever one of its
        // characters managed to match.
        assert_eq!(aligned.char_range(3, 5), None, "the engine's own word");
        // " fine" is verbatim.
        assert_eq!(aligned.char_range(5, 10), Some((4, 9)));
    }

    #[test]
    fn an_expansion_claims_nothing_but_its_neighbours_keep_theirs() {
        let aligned = aligned_of("I have 3 cats.", "I have three cats.");
        // "I have " (0..7) matches; "three" is the engine's; " cats." matches.
        assert_eq!(aligned.char_range(0, 7), Some((0, 7)));
        assert_eq!(aligned.char_range(7, 12), None);
        assert_eq!(aligned.char_range(12, 18), Some((8, 14)));
    }

    #[test]
    fn the_aligned_text_is_the_output_text() {
        let aligned = aligned_of("it's", "it is");
        assert_eq!(aligned.text(), "it is");
    }

    #[test]
    fn a_long_text_with_a_few_changes_keeps_its_edges() {
        // 20,000 characters, three of them rewritten in the middle. A table of
        // the whole text would be 400 million cells; the shared ends are matched
        // without one, and the middle that is left is thirteen cells wide.
        let head = "abcdefghij".repeat(1_000);
        let tail = "klmnopqrst".repeat(1_000);
        let before_text = format!("{head}{tail}");
        let mut changed: Vec<char> = before_text.chars().collect();
        for at in [10_000, 10_003, 10_011] {
            changed[at] = '〇';
        }
        let after_text: String = changed.into_iter().collect();

        let aligned = SpannedText::aligned(&SpannedText::identity(&before_text), &after_text);

        assert_eq!(aligned.text(), after_text);
        // The prefix is verbatim, so every range in it is exact.
        assert_eq!(aligned.char_range(0, 10_000), Some((0, 10_000)));
        // And so is the suffix, from after the last change to the end.
        assert_eq!(aligned.char_range(10_012, 20_000), Some((10_012, 20_000)));
        // A rewritten character claims nothing, and its verbatim neighbours
        // still do.
        assert_eq!(aligned.char_range(10_000, 10_001), None);
        assert_eq!(aligned.char_range(10_001, 10_003), Some((10_001, 10_003)));
        assert_eq!(aligned.char_range(0, 20_000), None);
    }

    #[test]
    fn a_middle_over_the_cell_budget_claims_nothing() {
        // No shared prefix or suffix, so the middle is the whole text on both
        // sides: 20,002 × 20,002 cells is far over the budget, and the table the
        // unguarded version allocated would be 1.6 GB.
        let before_text = format!("a{}b", "x".repeat(20_000));
        let after_text = format!("c{}d", "x".repeat(20_000));

        let aligned = SpannedText::aligned(&SpannedText::identity(&before_text), &after_text);

        assert_eq!(aligned.text(), after_text);
        assert_eq!(aligned.char_range(0, 20_002), None);
        // The budget is decided before the table is allocated, so even a range
        // over the edges claims nothing rather than half a table's worth.
        assert_eq!(aligned.char_range(0, 1), None);
        assert_eq!(aligned.char_range(20_001, 20_002), None);
    }

    #[test]
    fn aligning_an_already_aligned_text_does_not_panic_on_its_untraceable_characters() {
        // "It's fine" → "It is fine" leaves the engine's own `i` untraceable.
        let once = aligned_of("It's fine", "It is fine");
        assert_eq!(once.char_range(3, 4), None, "the engine's own character");

        // Aligning that again matches the untraceable `i`, which used to be an
        // `expect` on a `None` origin.
        let twice = SpannedText::aligned(&once, "It i fine");
        assert_eq!(twice.text(), "It i fine");
        assert_eq!(twice.char_range(0, 2), Some((0, 2)));
        assert_eq!(twice.char_range(3, 4), None);
        assert_eq!(twice.char_range(4, 9), Some((4, 9)));
    }
}
