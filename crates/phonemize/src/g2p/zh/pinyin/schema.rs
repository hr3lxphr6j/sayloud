//! The shape of the compiled pinyin tables, and nothing else.
//!
//! `build.rs` includes this file **by path** (`#[path = "src/g2p/zh/pinyin/schema.rs"]`)
//! and turns `data/pinyin-*.txt` into a `PinyinData` in `$OUT_DIR`, so this file
//! must stay pure `std`: no crate dependency, no import from the rest of the
//! module, no helper with behaviour. It is the contract between the compiler that
//! runs at build time and the engine that reads the result at run time.
//!
//! Everything here is borrowed: the generated table lives in `.rodata`, and the
//! unit tests compile a miniature dictionary in memory and borrow it through the
//! same types. That is why `PinyinData` carries a lifetime at all — `'static` is
//! just the lifetime the build script's output happens to have.

/// The `u16` that means "this character has no reading".
pub const NO_SYLLABLE: u16 = u16::MAX;

/// The `u16` that means "no phrase pattern starts or ends here".
pub const NO_PATTERN: u16 = u16::MAX;

/// The first code point covered by the bitmap, and the first of the BMP's CJK
/// blocks that can carry a reading. `〇` (U+3007) is in it, and so is the
/// U+3400 extension A block.
pub const BMP_START: u32 = 0x3000;

/// The last code point covered by the bitmap.
pub const BMP_END: u32 = 0x9FFF;

/// How many code points `U+3000..=U+9FFF` is: 28,672, which is exactly 448 words.
pub const BMP_LEN: usize = (BMP_END - BMP_START + 1) as usize;

/// The `u64` words in [`PinyinData::starter_bitmap`].
pub const BITMAP_WORDS: usize = BMP_LEN / 64;

/// One node of the phrase trie.
///
/// Children are contiguous and sorted by [`TrieNode::ch`]:
/// `trie_nodes[child_start .. child_start + child_len]`. Node 0 is the virtual
/// root, whose `ch` is `'\0'` and whose `pattern_id` is always [`NO_PATTERN`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrieNode {
    /// The character that labels the edge *into* this node.
    pub ch: char,
    /// The first child, as an index into [`PinyinData::trie_nodes`].
    pub child_start: u32,
    /// How many children there are. Zero for a leaf.
    pub child_len: u16,
    /// The phrase that ends here, as an index into [`PinyinData::patterns`], or
    /// [`NO_PATTERN`] if no phrase does.
    pub pattern_id: u16,
}

/// One phrase pattern: where its readings are, how long it is, and what it is
/// worth.
///
/// The probability itself is not stored: there are exactly two, and which one
/// applies is what [`PhrasePattern::is_rule`] says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhrasePattern {
    /// The first reading in [`PinyinData::pattern_readings`].
    pub reading_start: u32,
    /// How many characters (and readings) the phrase has.
    pub char_len: u8,
    /// `true` for a numeral rule (worth `1e-12`), `false` for a dictionary
    /// phrase (worth `2e-8`).
    pub is_rule: bool,
}

/// The 一/不/了/々 rules, as data.
///
/// Every slice is sorted for lookup: `sandhi` by `(character, tone)`, `neutral`
/// and `default` by `character`, and `ignored` by the pair.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SpecialRules<'a> {
    /// `toneSandhiMap`: the reading 一/不 takes before each tone.
    pub sandhi: &'a [(char, u8, u16)],
    /// The 叠词 reading, which has no tone at all (`yi0`, `bu0`).
    pub neutral: &'a [(char, u16)],
    /// The reading when no Chinese character comes before.
    pub default: &'a [(char, u16)],
    /// Followers that block the sandhi rules.
    pub ignored: &'a [(char, char)],
}

/// Every table, as the engine reads them.
///
/// A value of this type is what `build.rs` writes into `.rodata` and what
/// `OwnedPinyinData::as_data` borrows out of a compiler run, so the engine cannot
/// tell a test's miniature dictionary from the shipped one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PinyinData<'a> {
    /// Every reading the tables use, deduplicated: a character's first reading,
    /// the readings inside a phrase, and the readings of the special rules.
    pub syllables: &'a [&'a str],
    /// One reading per code point in `U+3000..=U+9FFF`, or [`NO_SYLLABLE`].
    pub bmp_chars: &'a [u16; BMP_LEN],
    /// The characters outside that range, sorted by character.
    pub other_chars: &'a [(char, u16)],
    /// Bit `code - BMP_START` is set iff that character starts a phrase.
    pub starter_bitmap: &'a [u64; BITMAP_WORDS],
    /// The phrase trie; node 0 is the root.
    pub trie_nodes: &'a [TrieNode],
    /// The phrases, in file order.
    pub patterns: &'a [PhrasePattern],
    /// The readings of every phrase, concatenated in [`PhrasePattern`] order.
    pub pattern_readings: &'a [u16],
    /// Toneless syllable to IPA template, sorted by the syllable. The template
    /// carries a `0` where the tone goes.
    pub syllable_ipa: &'a [(&'a str, &'a str)],
    /// The 一/不/了/々 rules.
    pub special: SpecialRules<'a>,
}
