//! Japanese segmentation, on lindera with UniDic.
//!
//! # Why this builds a `Dictionary` by hand
//!
//! lindera's Rust crate has no way to load a dictionary from memory. Its only
//! entry point is [`Dictionary::load_from_path`], which takes a directory and
//! calls `Path::is_dir()` on it — and on `wasm32-unknown-unknown` there is no
//! filesystem for it to find. The byte-loading API (`loadDictionaryFromBytes`)
//! belongs to `lindera-wasm`, the npm package, not to the crate this builds
//! against.
//!
//! What the crate does offer is enough to do it here: `Dictionary`'s five fields
//! are public and have no `#[non_exhaustive]`, and every component has a
//! constructor that takes bytes —
//! [`PrefixDictionary::load`](lindera_dictionary::dictionary::prefix_dictionary::PrefixDictionary::load),
//! [`ConnectionCostMatrix::load`], [`CharacterDefinition::load`],
//! [`UnknownDictionary::load`], [`Metadata::load`]. `load_from_path` is a thin
//! wrapper that reads nine files and calls exactly those. This module is the
//! same wrapper with the filesystem replaced by the dictionary container.
//!
//! The cost of that is a real coupling: this code depends on another crate's
//! struct literal and on five constructor signatures. It is pinned through
//! `Cargo.lock`, and the tests that load the real dictionary are what would
//! notice a change.
//!
//! # The container
//!
//! The nine files arrive as one zstd frame holding a tar archive, because the
//! extension ships one asset per dictionary rather than nine
//! (`public/dictionaries/lindera-unidic-ja.bin.zst`, built by
//! `scripts/setup/setup-lindera-dict.sh`). The inner format is lindera's own,
//! untouched — the tar is a transport wrapper, and `tar tzf` after `zstd -d` is
//! a complete description of what is inside.
//!
//! # What it costs in memory
//!
//! The nine components are copied exactly once, out of the registry's tar and into
//! lindera's own structures, so the build's peak is the container *plus* the
//! dictionary (~400 MB). The container does not stay after that: this module
//! borrows it, `Phonemizer::build_backends` consumes it as soon as the segmenter
//! exists, and the 190 MB become allocator free space for the model weights
//! instead of a resident second copy. `wasm32`'s linear memory never shrinks, so
//! the peak is still the number to budget for — it just does not become the steady
//! state.
//!
//! The other two memory guards live here as well, both because this is the one
//! place a tar is taken apart: `MAX_COMPONENT_BYTES` caps one entry, and
//! `unpack` reads the nine components by name rather than whatever the archive
//! happens to carry.

use std::borrow::Cow;
use std::io::Read;
use std::sync::Arc;

use lindera::dictionary::Dictionary;
use lindera::mode::Mode;
use lindera::segmenter::Segmenter;
use lindera_dictionary::dictionary::character_definition::CharacterDefinition;
use lindera_dictionary::dictionary::connection_cost_matrix::ConnectionCostMatrix;
use lindera_dictionary::dictionary::metadata::Metadata;
use lindera_dictionary::dictionary::prefix_dictionary::PrefixDictionary;
use lindera_dictionary::dictionary::unknown_dictionary::UnknownDictionary;

use crate::kana::{has_hiragana, has_japanese, is_kana, to_raw_katakana};

/// The file names lindera's `load_from_path` reads, and where each one goes.
///
/// Spelled out rather than derived, because the mapping from file to component
/// is the thing being reproduced; a name missing from this list is a dictionary
/// that fails to load rather than one that loads without its connection costs.
const TRIE: &str = "dict.trie";
const VALS_IDX: &str = "dict.valsidx";
const VALS: &str = "dict.vals";
const WORDS_IDX: &str = "dict.wordsidx";
const WORDS: &str = "dict.words";
const CHAR_DEF: &str = "char_def.bin";
const UNK: &str = "unk.bin";
const MATRIX: &str = "matrix.mtx";
const METADATA: &str = "metadata.json";

/// Every file name [`SegmenterJa::from_container`] takes out of the container.
///
/// The one list [`unpack`] filters on. It is also what makes "the container is a
/// tar" a closed set rather than an open one: nine known names are read, and
/// anything else a (possibly rebuilt or corrupted) archive carries is skipped
/// without being copied into the heap.
const COMPONENTS: [&str; 9] = [
    TRIE, VALS_IDX, VALS, WORDS_IDX, WORDS, CHAR_DEF, UNK, MATRIX, METADATA,
];

/// The most bytes one component of the container may occupy.
///
/// `dict.words` is the largest at 101 MiB and `matrix.mtx` the second at 68 MiB,
/// so this is a little above what the shipped dictionary needs and well below what
/// the container as a whole is allowed to be (see
/// `crate::dictionary`'s per-asset ceilings). A tar header's size field is a `u64`
/// with no reason to be honest, and `Vec::with_capacity` believes it.
const MAX_COMPONENT_BYTES: u64 = 128 * 1024 * 1024;

/// The schema field the katakana reading lives in.
///
/// **`phonological_surface_form`, not `reading`.** UniDic carries both, and they
/// differ exactly where Japanese is written one way and said another: the topic
/// particle `は` is ハ as a reading and **ワ** as a phonological surface form,
/// `学校` is ガッコウ and **ガッコー**, `経営` is ケイエイ and **ケーエー**. Every
/// front end that reads Japanese for a speech model uses the spoken form — `pron`
/// in OpenJTalk, which is what the first-generation misaki used when Kokoro's
/// Japanese voices were trained, and `phonological_surface_form` in UniDic, which
/// is what the versions after it use.
///
/// UniDic has no `pronunciation` column at all; `phonological_surface_form` is
/// the column that corresponds to it (the IPADic dictionary this replaced called
/// it `pronunciation`).
///
/// Looked up by name rather than as the index it happens to be in UniDic's
/// detail array: the index is lindera's business and follows its schema, and
/// `Token::get` is the accessor that knows that.
const PRONUNCIATION_FIELD: &str = "phonological_surface_form";

/// One dictionary word: its text, and how it is said.
///
/// `pronunciation` is `None` for a word the dictionary has no pronunciation for —
/// an unknown word, a symbol. The caller decides what that means;
/// kuroshiro falls back to the surface form, and `read_as_katakana` below does
/// the same.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JaToken {
    pub surface: String,
    pub pronunciation: Option<String>,
}

/// Why a Japanese dictionary could not be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SegmenterError {
    /// The container is not a tar archive, or an entry in it is unreadable.
    Container { detail: String },
    /// A file the dictionary is made of is not in the container.
    MissingFile { name: String },
    /// lindera rejected one of the files.
    Component { file: String, detail: String },
    /// Segmentation itself failed.
    Tokenize { detail: String },
}

impl SegmenterError {
    /// A stable code for the JavaScript side, following
    /// [`DictionaryError::code`](crate::dictionary::DictionaryError::code).
    pub fn code(&self) -> &'static str {
        match self {
            Self::Container { .. } => "dictionary-container",
            Self::MissingFile { .. } => "dictionary-incomplete",
            Self::Component { .. } => "dictionary-component",
            Self::Tokenize { .. } => "segment-failed",
        }
    }
}

impl std::fmt::Display for SegmenterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: ", self.code())?;
        match self {
            Self::Container { detail } => write!(f, "dictionary container: {detail}"),
            Self::MissingFile { name } => {
                write!(f, "the dictionary has no {name:?}")
            }
            Self::Component { file, detail } => {
                write!(f, "{file:?} is not a usable dictionary component: {detail}")
            }
            Self::Tokenize { detail } => write!(f, "could not segment: {detail}"),
        }
    }
}

impl std::error::Error for SegmenterError {}

/// Map a component loader's error to [`SegmenterError::Component`], naming the
/// file whose bytes were rejected.
fn component<E: std::fmt::Display>(file: &'static str) -> impl FnOnce(E) -> SegmenterError {
    move |error| SegmenterError::Component {
        file: file.to_string(),
        detail: error.to_string(),
    }
}

/// Map a tar error to [`SegmenterError::Container`].
fn container_error<E: std::fmt::Display>(error: E) -> SegmenterError {
    SegmenterError::Container {
        detail: error.to_string(),
    }
}

/// Japanese tokenization, backed by one loaded UniDic dictionary.
pub struct SegmenterJa {
    segmenter: Segmenter,
    /// The dictionary's placeholder for a detail field it does not have.
    ///
    /// UniDic writes `*` into every field it has no value for, and lindera keeps
    /// that placeholder rather than leaving the field out — so `Token::get`
    /// returns `Some("*")` for the reading of a word the dictionary does not
    /// know. kuromoji, which is what the JavaScript pipeline runs, reports no
    /// reading at all for the same word, and kuroshiro then falls back to the
    /// surface form.
    ///
    /// Reading the placeholder as a value is not a cosmetic difference: ゔぁ
    /// has no UniDic entry, so its "reading" is `*`, and a pipeline that believed
    /// it produced `*` where the surface is `ゔぁ` — one character of output where
    /// there were two.
    ///
    /// Taken from the dictionary's own metadata rather than hard-coded, because
    /// the placeholder is a property of the dictionary file and a differently
    /// built one could use another character.
    absent_field: String,
}

impl SegmenterJa {
    /// Build a segmenter from the decompressed dictionary container.
    ///
    /// `container` is the tar archive the registry holds — already decompressed,
    /// because the zstd frame is unwrapped before it reaches this module.
    pub fn from_container(container: &[u8]) -> Result<Self, SegmenterError> {
        let mut files = unpack(container)?;

        let prefix_dictionary = PrefixDictionary::load(
            take(&mut files, TRIE)?,
            take(&mut files, VALS_IDX)?,
            take(&mut files, VALS)?,
            take(&mut files, WORDS_IDX)?,
            take(&mut files, WORDS)?,
        )
        .map_err(component(TRIE))?;

        let connection_cost_matrix =
            ConnectionCostMatrix::load(take(&mut files, MATRIX)?).map_err(component(MATRIX))?;

        let character_definition =
            CharacterDefinition::load(&take(&mut files, CHAR_DEF)?).map_err(component(CHAR_DEF))?;

        let unknown_dictionary =
            UnknownDictionary::load(&take(&mut files, UNK)?).map_err(component(UNK))?;

        let metadata = Metadata::load(&take(&mut files, METADATA)?).map_err(component(METADATA))?;

        let absent_field = metadata.default_field_value.clone();

        let dictionary = Dictionary {
            prefix_dictionary: Arc::new(prefix_dictionary),
            connection_cost_matrix: Arc::new(connection_cost_matrix),
            character_definition: Arc::new(character_definition),
            unknown_dictionary: Arc::new(unknown_dictionary),
            metadata: Arc::new(metadata),
        };

        // `Mode::Normal` is MeCab's normal mode, which is what kuromoji's
        // default tokenizer uses — and kuromoji is what the JavaScript pipeline
        // this has to agree with runs.
        Ok(Self {
            segmenter: Segmenter::new(Mode::Normal, dictionary, None),
            absent_field,
        })
    }

    /// Split `text` into words, with the pronunciation UniDic gives each one.
    pub fn tokenize(&self, text: &str) -> Result<Vec<JaToken>, SegmenterError> {
        let mut tokens = self
            .segmenter
            .segment(Cow::Borrowed(text))
            .map_err(|error| SegmenterError::Tokenize {
                detail: error.to_string(),
            })?;

        Ok(tokens
            .iter_mut()
            .map(|token| JaToken {
                surface: token.surface.to_string(),
                pronunciation: token
                    .get(PRONUNCIATION_FIELD)
                    // A field holding the dictionary's placeholder is a field the
                    // dictionary has no value for; see `absent_field`.
                    .filter(|reading| *reading != self.absent_field)
                    .map(str::to_string),
            })
            .collect())
    }

    /// The reading of `text` as katakana, which is what the IPA table is keyed in.
    ///
    /// **`text` should be a run of Japanese, not a run of one script.** The
    /// dictionary is what decides where the words are, and a kana run is not a
    /// word: 「詳しい」 is a Han character followed by a kana run, and reading those
    /// two separately reads 「詳」 as its own word (ツマビラカ) instead of as the
    /// start of クワシー — the same split
    /// reads 「語る」 as カタリ + ル, which is a different word.
    /// `pipeline::phonemize_ja` therefore hands this one
    /// [run](crate::text::segment_japanese) at a time: a clause at most, split by
    /// punctuation and by Latin rather than between the scripts. Latin, digits and
    /// marks never reach it.
    ///
    /// The interesting part is not the dictionary lookup but what happens when
    /// it has no answer, and that is copied from kuroshiro's `patchTokens`
    /// because the JavaScript pipeline's output depends on it:
    ///
    /// - A word UniDic has no reading for — digits, a symbol, a name it does not
    ///   know — falls back to its surface form, **except** when the surface is
    ///   entirely kana, which is shifted to katakana. So an unknown かな word
    ///   still becomes カナ and is phonemized, while an unknown 漢字 word stays
    ///   as itself and its characters are dropped by the vocabulary gate.
    /// - A reading that contains hiragana is shifted to katakana. UniDic readings
    ///   are katakana already, so this only fires on the fallback above.
    /// - A surface with no Japanese in it is used as-is, which is how Latin text
    ///   inside a Japanese sentence reaches the pipeline as its own characters.
    ///
    /// The empty string counts as "no reading" here as it does in JavaScript,
    /// where the check is a truthiness test rather than a null test.
    pub fn read_as_katakana(&self, text: &str) -> Result<String, SegmenterError> {
        let tokens = self.tokenize(text)?;
        Ok(tokens.iter().map(read_one_token).collect())
    }

    /// [`SegmenterJa::read_as_katakana`], one contribution per dictionary token.
    ///
    /// The pieces concatenate to exactly what [`SegmenterJa::read_as_katakana`]
    /// returns — same tokens, same `read_one_token` — but a caller that wants to
    /// know which reading came from which word (word-level highlighting) gets
    /// the split here, plus where each token sat in the text: surfaces are
    /// contiguous, so a character count up to the token is its position.
    pub fn read_as_katakana_pieces(&self, text: &str) -> Result<Vec<KanaPiece>, SegmenterError> {
        let tokens = self.tokenize(text)?;
        let mut pieces = Vec::with_capacity(tokens.len());
        let mut at = 0usize;
        for token in tokens {
            let start = at;
            let surface_len = token.surface.chars().count();
            at += surface_len;
            pieces.push(KanaPiece {
                start,
                surface_len,
                reading: read_one_token(&token),
            });
        }
        Ok(pieces)
    }
}

/// One dictionary token's contribution to a katakana reading.
#[derive(Debug, Clone)]
pub struct KanaPiece {
    /// Character index of the token's first character, within the text it was
    /// read from.
    pub start: usize,
    /// The token's surface, in characters — the input range its reading came
    /// from.
    pub surface_len: usize,
    /// What [`SegmenterJa::read_as_katakana`] contributes for this token (see
    /// `read_one_token`): the dictionary's katakana reading, the kana-shifted
    /// surface when there is none, or the surface itself for text with no
    /// Japanese in it.
    pub reading: String,
}

/// One token's contribution to the katakana reading, following kuroshiro.
fn read_one_token(token: &JaToken) -> String {
    if !has_japanese(&token.surface) {
        return token.surface.clone();
    }

    let reading = token.pronunciation.as_deref().unwrap_or("");
    if reading.is_empty() {
        return if token.surface.chars().all(is_kana) {
            to_raw_katakana(&token.surface)
        } else {
            token.surface.clone()
        };
    }

    if has_hiragana(reading) {
        to_raw_katakana(reading)
    } else {
        reading.to_string()
    }
}

/// Take one file out of the unpacked container, by name.
///
/// Removes rather than copies: the largest component is 101 MB (`dict.words`),
/// and handing lindera a clone of it would double that for no reason — `Data`
/// owns its `Vec` either way.
fn take(files: &mut Vec<(String, Vec<u8>)>, name: &str) -> Result<Vec<u8>, SegmenterError> {
    let index = files
        .iter()
        .position(|(file, _)| file == name)
        .ok_or_else(|| SegmenterError::MissingFile {
            name: name.to_string(),
        })?;
    Ok(files.remove(index).1)
}

/// Read the nine files out of the tar container.
///
/// Matched on the file name alone, so the archive's directory prefix is the
/// packer's business and not a second thing that has to agree. Only the names in
/// [`COMPONENTS`] are read: an entry this dictionary is not made of never reaches
/// the heap, and a *missing* one is caught by name in [`take`] rather than by
/// arithmetic here — so an unexpected extra entry is skipped rather than an error,
/// which is what the loader did with it before there was a whitelist.
fn unpack(container: &[u8]) -> Result<Vec<(String, Vec<u8>)>, SegmenterError> {
    let mut archive = tar::Archive::new(container);
    let entries = archive.entries().map_err(container_error)?;

    let mut files = Vec::with_capacity(COMPONENTS.len());
    for entry in entries {
        let mut entry = entry.map_err(container_error)?;

        let path = entry.path().map_err(container_error)?.to_path_buf();

        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            // A directory entry, or a name that is not UTF-8. Neither is a file
            // this dictionary is made of, so skipping is right.
            continue;
        };
        if !entry.header().entry_type().is_file() {
            continue;
        }
        if !COMPONENTS.contains(&name) {
            continue;
        }

        // Checked before the read, and before the capacity: a header's size is
        // what it claims, so a 4 GB entry has to fail here rather than allocate.
        let size = entry.size();
        if size > MAX_COMPONENT_BYTES {
            return Err(SegmenterError::Container {
                detail: format!(
                    "{name}: {size} bytes is above the {MAX_COMPONENT_BYTES} byte limit"
                ),
            });
        }
        // `usize::try_from` rather than `as usize`: on `wasm32` a `usize` is 32
        // bits, so a `u64` size that survived the ceiling above would otherwise
        // be truncated into a plausible-little capacity.
        let capacity = usize::try_from(size).map_err(|_| SegmenterError::Container {
            detail: format!("{name}: {size} bytes does not fit this target's usize"),
        })?;

        let mut bytes = Vec::with_capacity(capacity);
        entry
            .read_to_end(&mut bytes)
            .map_err(|error| SegmenterError::Container {
                detail: format!("{name}: {error}"),
            })?;
        files.push((name.to_string(), bytes));
    }

    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tar archive holding `files`, zero-filled.
    fn container(files: &[(&str, u64)]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (name, size) in files {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Regular);
            header.set_mode(0o644);
            header.set_size(*size);
            builder
                .append_data(&mut header, name, std::io::repeat(0).take(*size))
                .expect("writes the entry");
        }
        builder.into_inner().expect("finishes the archive")
    }

    /// A tar header alone: a declared size with no bytes behind it, which is
    /// exactly what an entry too large to allocate looks like to `unpack`.
    fn header_only(name: &str, size: u64) -> Vec<u8> {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_mode(0o644);
        header.set_size(size);
        header.set_path(name).expect("sets the path");
        header.set_cksum();
        header.as_bytes().to_vec()
    }

    #[test]
    fn an_entry_the_dictionary_is_not_made_of_is_skipped() {
        // A container is one asset from the wire. An archive carrying more than
        // the nine components must not turn that extra into a heap copy.
        let files = unpack(&container(&[("dict.trie", 4), ("README.md", 64)]))
            .expect("a tar of one component and one stranger");

        assert_eq!(files, vec![("dict.trie".to_string(), vec![0; 4])]);
    }

    #[test]
    fn a_component_is_matched_by_its_file_name_alone() {
        // The archive's directory prefix is the packer's business; lindera's
        // `load_from_path` reads the names without it.
        let files =
            unpack(&container(&[("unidic/dict.trie", 4)])).expect("a tar with a directory prefix");

        assert_eq!(files, vec![("dict.trie".to_string(), vec![0; 4])]);
    }

    #[test]
    fn a_component_above_the_ceiling_is_an_error_before_it_is_allocated() {
        let archive = header_only(WORDS, MAX_COMPONENT_BYTES + 1);

        let error = unpack(&archive).expect_err("101 MiB is the largest real component");

        assert!(
            matches!(error, SegmenterError::Container { ref detail }
                if detail.contains(WORDS) && detail.contains("limit")),
            "{error:?}"
        );
    }
}
