//! The dictionary protocol.
//!
//! The wasm is the source of truth for *which* dictionaries are needed and what
//! is inside one; the JavaScript side only moves bytes. That split is why this
//! module speaks in names rather than paths, and why `load` takes compressed
//! bytes and does the unpacking itself: swapping a dictionary format must not
//! make the JS change.
//!
//! The registry holds decompressed bytes until a backend takes them. That is the
//! format the protocol asks for — "解压即可用" — and the one the lindera dictionary
//! already has: its trie and connection matrix are prebuilt, so decompression is
//! the whole of the load (measured: 199 MB in ~505 ms on a native release build).
//!
//! "Until a backend takes them" is the second half: the segmenters and normalizers
//! copy what they need out of the container while they are built, and a 190 MB
//! tar nothing will read again is the largest thing this module could leak on a
//! `wasm32` heap that never shrinks. See [`DictionaryRegistry::consume`].

use std::collections::HashMap;
use std::io::Read;

use ruzstd::decoding::StreamingDecoder;

use crate::vocab::Vocab;

/// The zstd frame magic number (RFC 8878 §3.1.1), as it appears on the wire.
pub const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

/// The Japanese dictionary's name, as the JavaScript side sees it.
///
/// A constant rather than a literal in two places, because the pipeline and the
/// name list have to agree on it and nothing else would notice if they stopped:
/// the registry would hand the bytes to no one and `finish` would report them
/// loaded.
pub const UNIDIC_JA: &str = "lindera-unidic-ja";

/// The Chinese dictionary's name, as the JavaScript side sees it.
///
/// jieba's word-frequency list, uncompressed to text and handed to `jieba-rs`.
/// A dictionary rather than a compiled-in table: the crate's `default-dict`
/// feature embeds exactly this file, through `include-flate`, and that path pulls
/// in the C `zstd` crate at runtime, which cannot link for
/// `wasm32-unknown-unknown` on macOS (see `scripts/setup/setup-jieba-dict.sh`).
/// Shipping it as an asset also keeps 4.8 MB of dictionary out of the wasm.
///
/// 1.6 MB compressed, built by `scripts/setup/setup-jieba-dict.sh`.
pub const JIEBA_ZH: &str = "jieba-zh-dict";

/// The English TN tagger FST's name, as the JavaScript side sees it.
///
/// English is the one language whose *phonemes* need no dictionary — the CMU
/// dictionary is compiled in — but its *numerals* come from the vendored WeText
/// engine (`crate::tn::wetext`), and that engine's grammars are OpenFST binaries,
/// so they arrive through the registry like everything else rather than being
/// embedded rather than fetched.
///
/// **The grammars are small where the numbers are.** English's pair is 707 KB
/// compressed because its cardinal grammar is enormous; Chinese's is 160 KB and
/// Japanese's 70 KB, so wiring all three adds 223 KB to an extension whose
/// dictionaries are already 9.8 MB. What is *not* small is the code: `rustfst`
/// is shared by all three.
///
/// The tagger is the half that recognizes an entity; the verbalizer below is the
/// half that says it. Both are needed and neither is usable without the other,
/// which is why they are two names rather than one archive: the registry's unit
/// is one zstd frame, and it already has a rule for "everything declared must
/// arrive".
pub const WETEXT_EN_TN_TAGGER: &str = "wetext-en-tn-tagger";

/// The English TN verbalizer FST's name, as the JavaScript side sees it.
///
/// 546 KB compressed, against the tagger's 161 KB. See
/// [`WETEXT_EN_TN_TAGGER`] for why there are two.
pub const WETEXT_EN_TN_VERBALIZER: &str = "wetext-en-tn-verbalizer";

/// The Chinese TN tagger FST's name, as the JavaScript side sees it.
///
/// 56 KB compressed, built by the same script from the same wheel. The tagger
/// reads full-width numerals and full-width punctuation itself, which the probes
/// in `crates/phonemize/tests/wetext_zh.rs` pin — but it does not read
/// full-width *Latin*, and [`WETEXT_TN_FULL_TO_HALF`] now runs ahead of it
/// anyway, so those probes exercise the half-width path.
pub const WETEXT_ZH_TN_TAGGER: &str = "wetext-zh-tn-tagger";

/// The Chinese TN verbalizer FST's name, as the JavaScript side sees it.
///
/// 104 KB compressed. See [`WETEXT_ZH_TN_TAGGER`].
pub const WETEXT_ZH_TN_VERBALIZER: &str = "wetext-zh-tn-verbalizer";

/// The Japanese TN tagger FST's name, as the JavaScript side sees it.
///
/// 32 KB compressed — the smallest of the three, because Japanese entities are
/// the most regular. Like Chinese's, it reads full-width numerals itself and
/// still has [`WETEXT_TN_FULL_TO_HALF`] in front of it.
pub const WETEXT_JA_TN_TAGGER: &str = "wetext-ja-tn-tagger";

/// The Japanese TN verbalizer FST's name, as the JavaScript side sees it.
///
/// 36 KB compressed. See [`WETEXT_JA_TN_TAGGER`].
pub const WETEXT_JA_TN_VERBALIZER: &str = "wetext-ja-tn-verbalizer";

/// The full-width-to-half-width preprocessor's name, as the JavaScript side sees
/// it.
///
/// **English and Japanese**, not all three: Chinese's fold is
/// [`crate::text::to_half_width`], called by the pipeline after its punctuation map
/// — see `crate::tn::engine::chinese` for why the order forces the two to differ.
///
/// `full_to_half.fst` from the same wheel, 956 bytes compressed — small because it
/// is a character map and not a grammar, which is exactly why it is worth having:
/// it folds `ＡＢＣ`, `１２３` and `！` to their ASCII forms, and without it a
/// full-width run reaches [`crate::text::segment_text`], whose `classify` accepts
/// `A-Za-z` and nothing else — so full-width Latin used to be dropped and the
/// sentence came out short. See `crate::tn::engine::english` for the measurement.
pub const WETEXT_TN_FULL_TO_HALF: &str = "wetext-tn-full-to-half";

/// Chinese's traditional-to-simplified preprocessor, as the JavaScript side sees
/// it.
///
/// 25 KB compressed, and Chinese only. pinyin-pro's polyphone disambiguation is a
/// phrase table over *simplified* spellings, so a traditional spelling misses it
/// and the reading is the default one for the character: 銀行 is `xíng` rather
/// than `háng`, 音樂 is `lè` rather than `yuè`, 會計 is `huì` rather than `kuài`.
/// Rewriting the text first is what puts those phrases back in front of the table
/// — see `crate::tn::engine::chinese` for the measured table.
pub const WETEXT_ZH_TN_TRADITIONAL_TO_SIMPLE: &str = "wetext-zh-tn-traditional-to-simple";

/// What each vocabulary can speak.
///
/// The name is the model's ([`crate::vocab::KOKORO_V1`], [`crate::vocab::KOKORO_V11_ZH`], owned by
/// [`crate::vocab`]) and the two do not cover the same languages: v1.1-zh has no
/// Japanese pipeline at all, so a Japanese voice on that model has to fail loudly
/// rather than phonemize into characters its tokenizer drops.
pub fn supported_languages(vocab: &str) -> Option<&'static [&'static str]> {
    crate::vocab::Vocab::for_id(vocab).map(supported_languages_vocab)
}

/// [`supported_languages`] for a vocabulary that has already been resolved.
fn supported_languages_vocab(vocab: Vocab) -> &'static [&'static str] {
    match vocab {
        Vocab::V1_0 => &["zh", "ja", "en"],
        Vocab::V1_1_ZH => &["zh", "en"],
    }
}

/// Which pipeline a language tag selects.
///
/// One variant per pipeline this build has, which is not the same set as the
/// languages a vocabulary can speak — [`supported_languages`] answers that, and
/// v1.1-zh answers it without Japanese. The dictionary tables and the phonemize
/// entry point both key on this enum rather than on a string, so a vocabulary's
/// asset list and its phonemize dispatch cannot disagree about a tag.
///
/// Deliberately not [`crate::tn::Lang`]: that enum names which language's
/// *numerals* are being read, and its behaviour is numeral policy. Which pipeline
/// exists, and which assets it needs, is the dictionary protocol's question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Ja,
    Zh,
    En,
}

impl Language {
    /// The primary subtag this language is spelled with in a BCP-47 tag.
    fn tag(self) -> &'static str {
        match self {
            Self::Ja => "ja",
            Self::Zh => "zh",
            Self::En => "en",
        }
    }

    /// The pipeline a primary subtag names, if it names one of these.
    fn from_tag(tag: &str) -> Option<Self> {
        [Self::Ja, Self::Zh, Self::En]
            .into_iter()
            .find(|language| language.tag().eq_ignore_ascii_case(tag))
    }
}

/// The dictionaries one language's pipeline needs.
///
/// The English CMU dictionary and the Chinese pinyin tables are compiled into the
/// wasm, so only the parts that cannot be are fetched.
///
/// **Every language fetches the WeText grammars, and two of them fetch a
/// preprocessor besides.** These are the *numeral*, *script* and *script-folding*
/// steps rather than the phoneme step, which is why a non-empty list here does not
/// contradict the rule that the phoneme data is compiled in. Chinese is the
/// language whose fold is *not* an asset — see [`Language::Zh`]'s entry and
/// [`crate::tn::engine::chinese`].
fn dictionaries_for(language: Language) -> &'static [&'static str] {
    match language {
        // UniDic: prebuilt trie + connection matrix, 34 MB compressed and
        // 199 MB in memory.
        Language::Ja => &[
            UNIDIC_JA,
            WETEXT_JA_TN_TAGGER,
            WETEXT_JA_TN_VERBALIZER,
            WETEXT_TN_FULL_TO_HALF,
        ],
        // jieba's word list: plain text, 1.6 MB compressed and 4.8 MB in memory,
        // read by `jieba-rs` rather than by a dictionary builder. It is the one
        // part of Chinese that is not compiled in, because the only way
        // `jieba-rs` can embed it cannot link for wasm (see [`JIEBA_ZH`]).
        Language::Zh => &[
            JIEBA_ZH,
            WETEXT_ZH_TN_TAGGER,
            WETEXT_ZH_TN_VERBALIZER,
            WETEXT_ZH_TN_TRADITIONAL_TO_SIMPLE,
        ],
        // English's *phonemes* need no dictionary at all — the CMU dictionary is
        // compiled in — so this list is entirely numerals and script folding.
        Language::En => &[
            WETEXT_EN_TN_TAGGER,
            WETEXT_EN_TN_VERBALIZER,
            WETEXT_TN_FULL_TO_HALF,
        ],
    }
}

/// The primary subtag of a BCP-47 tag, lowercased.
///
/// `ja-JP`, `ja` and `JA` all name the same pipeline; `zh-Hant-TW` and `zh-CN`
/// do too, because the choice of Chinese script is the frontend's business, not
/// the dictionary's. Underscores are accepted because tags that came through
/// some other system's locale formatting use them.
pub fn primary_language(lang: &str) -> String {
    primary_subtag(lang).to_ascii_lowercase()
}

/// The primary subtag of a BCP-47 tag, as the caller spelled it.
///
/// Shared with [`primary_language`] so that the borrowing internal form and the
/// allocating public one cannot disagree about where a tag's language ends.
fn primary_subtag(lang: &str) -> &str {
    lang.split(['-', '_']).next().unwrap_or("").trim()
}

/// Which pipeline `(vocab, lang)` selects, or why the pair cannot be prepared.
///
/// The single answer to "can this vocabulary speak this language": both
/// [`dictionary_names`] and `crate::Phonemizer::phonemize_with` ask it, so a
/// pair that `prepare` accepted cannot be refused at the first sentence, and a
/// pair it rejected cannot phonemize.
///
/// Allocates only on the error path. A supported pair is answered by inspection:
/// the language tag is compared without a lowercase copy, which is what keeps this
/// off the heap on every phonemize request.
pub fn check_supported(vocab: &str, lang: &str) -> Result<Language, DictionaryError> {
    let vocab = Vocab::for_id(vocab).ok_or_else(|| DictionaryError::UnknownVocab {
        vocab: vocab.to_string(),
    })?;

    check_supported_vocab(vocab, lang)
}

/// [`check_supported`] for a vocabulary that has already been resolved.
///
/// The pipeline resolves the id once, before the language check, and passes the
/// answer here: `PhonemizeError::Dictionary(UnknownVocab)` is the same error
/// either way, and a second string match on every phonemize call was one match
/// more than the question needs.
pub(crate) fn check_supported_vocab(vocab: Vocab, lang: &str) -> Result<Language, DictionaryError> {
    let languages = supported_languages_vocab(vocab);

    Language::from_tag(primary_subtag(lang))
        .filter(|language| languages.contains(&language.tag()))
        .ok_or_else(|| DictionaryError::UnsupportedLanguage {
            vocab: vocab.name().to_string(),
            lang: lang.to_string(),
        })
}

/// The names one `(frontend, lang)` pair needs, or why it cannot be prepared.
pub fn dictionary_names(vocab: &str, lang: &str) -> Result<Vec<String>, DictionaryError> {
    let language = check_supported(vocab, lang)?;

    Ok(dictionaries_for(language)
        .iter()
        .map(|name| (*name).to_string())
        .collect())
}

/// Why a dictionary could not be loaded.
///
/// Each variant has a stable [`code`](Self::code) so the JavaScript wrapper can
/// classify the failure without parsing the message, which is free to change.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DictionaryError {
    /// The vocabulary name is not one this build knows.
    #[error("{}: {vocab:?} is not a vocabulary this build knows", self.code())]
    UnknownVocab { vocab: String },
    /// The vocabulary exists but has no pipeline for this language.
    #[error("{}: {vocab} has no pipeline for {lang:?}", self.code())]
    UnsupportedLanguage { vocab: String, lang: String },
    /// `load` was called with a name `declare_required` never returned.
    #[error("{}: {name:?} was never required{tail}", self.code(), tail = declared_suffix(.declared))]
    UnknownDictionary { name: String, declared: Vec<String> },
    /// The bytes are not a zstd frame at all.
    #[error("{}: {name:?} is not a zstd frame{tail}", self.code(), tail = leading_bytes(.leading))]
    NotZstd { name: String, leading: Vec<u8> },
    /// A zstd frame that does not survive decoding.
    #[error("{}: {name:?} could not be decompressed: {detail}", self.code())]
    Decompress { name: String, detail: String },
    /// A frame that would decompress to more than the asset's ceiling.
    ///
    /// Separate from [`Decompress`](Self::Decompress) so the message can carry
    /// both numbers — what the frame claimed and what the limit is — because they
    /// are what a packaging bug is diagnosed from. Still a *decompression*
    /// failure from the caller's side, and it keeps that code: the JavaScript
    /// side's reason table lists the codes it knows (`lib/models/phonemize-dict.ts`)
    /// and a new string would degrade to `unknown` there.
    #[error(
        "{}: {name:?} would decompress to {size} bytes, above its {limit} byte limit",
        self.code()
    )]
    TooLarge { name: String, size: u64, limit: u64 },
    /// `finish` was called before every required dictionary had arrived.
    #[error("{}: no bytes arrived for {list}", self.code(), list = .names.join(", "))]
    Missing { names: Vec<String> },
}

impl DictionaryError {
    /// The machine-readable half of the failure, mirrored by
    /// `DictionaryFailureReason` in `lib/models/phonemize-dict.ts`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownVocab { .. } => "unknown-vocab",
            Self::UnsupportedLanguage { .. } => "unsupported-language",
            Self::UnknownDictionary { .. } => "unknown-dictionary",
            Self::NotZstd { .. } => "dictionary-format",
            Self::Decompress { .. } | Self::TooLarge { .. } => "dictionary-decompress",
            Self::Missing { .. } => "missing-dictionaries",
        }
    }
}

/// The tail of `UnknownDictionary`'s message: what was expected instead.
fn declared_suffix(declared: &[String]) -> String {
    if declared.is_empty() {
        " (nothing has been)".to_string()
    } else {
        format!("; expected one of: {}", declared.join(", "))
    }
}

/// The tail of `NotZstd`'s message: the bytes as hex, or that there were none.
///
/// The leading bytes are in the message on purpose: "not zstd" does not say
/// whether the file was gzip, plain text or an error page, and the first four
/// bytes usually do.
fn leading_bytes(leading: &[u8]) -> String {
    if leading.is_empty() {
        return " (it is empty)".to_string();
    }
    let hex: Vec<String> = leading.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(" (it starts with {})", hex.join(" "))
}

/// Which dictionaries have been asked for, and which have arrived.
///
/// Three sets, and the difference between them matters:
///
/// - `required` is what the *last* [`declare_required`](Self::declare_required)
///   asked for. [`finish`](Self::finish) checks this one, because the caller's
///   flow is ask → fetch → feed → finish.
/// - `declared` is everything ever asked for. [`load`](Self::load) accepts these
///   and no others, so a name that no one asked about is an error rather than a
///   silently useless 199 MB.
/// - `loaded` is what has arrived. A name is never removed from it — dropping
///   one on a voice switch would buy back 199 MB at the price of a
///   re-decompression on the way back — but the *bytes* behind a name that a
///   backend has taken are dropped; see `Slot` below.
#[derive(Debug, Default)]
pub struct DictionaryRegistry {
    required: Vec<String>,
    declared: Vec<String>,
    loaded: HashMap<String, Slot>,
}

/// One dictionary's state in the registry.
///
/// `Consumed` is not "missing". The name stays in `loaded`, so
/// [`DictionaryRegistry::finish`] still counts it as arrived and [`load`](DictionaryRegistry::load) is still
/// the no-op a second `prepare` relies on — what is gone is the bytes, which a
/// segmenter copied into its own structures while it was built.
///
/// The Japanese container is 190 MB and the segmenter built from it holds a
/// second copy of the same nine files, which is the doubling this slot exists to
/// remove: 400 MB of steady state becomes 200, and the freed 190 MB is reusable
/// heap for whatever comes next (the model weights) rather than dead weight that
/// can never be released again on `wasm32`.
#[derive(Debug)]
enum Slot {
    /// Decompressed bytes that no backend has taken yet.
    Bytes(Vec<u8>),
    /// A backend was built from them; they have been freed.
    Consumed,
}

impl DictionaryRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record what `(vocab, lang)` needs, and return those names.
    ///
    /// Returns only this pair's names, not the union of every call: the caller
    /// is asking "what do I fetch for this voice", and a list that grew with
    /// every voice the user had ever tried would make it fetch them all again.
    ///
    /// Fails for a frontend that does not exist and for a language that frontend
    /// cannot speak, which is what makes `prepare` the earliest point a bad
    /// voice/language pairing can be reported — the user has just picked a
    /// voice, and nothing is playing yet.
    pub fn declare_required(
        &mut self,
        vocab: &str,
        lang: &str,
    ) -> Result<Vec<String>, DictionaryError> {
        let names = dictionary_names(vocab, lang)?;

        // Only after the fallible part: a rejected call must leave the state the
        // caller can still finish.
        for name in &names {
            if !self.declared.contains(name) {
                self.declared.push(name.clone());
            }
        }
        self.required = names.clone();
        Ok(names)
    }

    /// The names the last [`declare_required`](Self::declare_required) asked for.
    pub fn required(&self) -> &[String] {
        &self.required
    }

    /// Feed one dictionary, compressed.
    ///
    /// Safe to call twice for the same name: the second call is ignored, because
    /// `prepare` runs again on every voice switch and re-decompressing 199 MB to
    /// arrive at bytes that already built a backend is pure cost. A name that was
    /// never declared is an error, not a silent no-op — dropping a dictionary
    /// would otherwise show up as a few words mispronounced rather than as a
    /// failure to start.
    pub fn load(&mut self, name: &str, compressed: &[u8]) -> Result<(), DictionaryError> {
        if !self.declared.iter().any(|declared| declared == name) {
            return Err(DictionaryError::UnknownDictionary {
                name: name.to_string(),
                declared: self.declared.clone(),
            });
        }
        if self.loaded.contains_key(name) {
            return Ok(());
        }

        let decompressed = decompress(name, compressed)?;
        self.loaded
            .insert(name.to_string(), Slot::Bytes(decompressed));
        Ok(())
    }

    /// Check that everything the last request asked for has arrived.
    ///
    /// This only answers "did everything arrive". Turning the bytes into
    /// something usable is the next step, and it is `Phonemizer::finish_loading`
    /// that takes it: the segmenters and the text normalizers are built there.
    pub fn finish(&self) -> Result<(), DictionaryError> {
        let missing: Vec<String> = self
            .required
            .iter()
            .filter(|name| !self.loaded.contains_key(*name))
            .cloned()
            .collect();

        if missing.is_empty() {
            Ok(())
        } else {
            Err(DictionaryError::Missing { names: missing })
        }
    }

    /// The decompressed bytes of one dictionary, once it has arrived.
    ///
    /// `None` both for a name that has not arrived and for one whose bytes
    /// [`consume`](Self::consume) freed; the two are deliberately not
    /// distinguishable here, because every caller reads bytes to build something
    /// and a consumed name has already built it. [`finish`](Self::finish) is the
    /// one that answers "did it arrive", and it counts both.
    pub fn get(&self, name: &str) -> Option<&[u8]> {
        match self.loaded.get(name)? {
            Slot::Bytes(bytes) => Some(bytes.as_slice()),
            Slot::Consumed => None,
        }
    }

    /// Free the bytes of one dictionary, keeping the name as arrived.
    ///
    /// This is the other half of [`load`](Self::load): the bytes have served
    /// their purpose once the segmenter or normalizer built from them owns what
    /// it needs, and for Japanese that is 190 MB of a `wasm32` heap that never
    /// gives memory back. After this, `get` answers `None`, `finish` still counts
    /// the name as arrived, and a later `load` of the same name is still the
    /// no-op that keeps a repeated `prepare` from re-decompressing the asset.
    ///
    /// Nothing can ask for the bytes afterwards: the only caller is
    /// `Phonemizer::build_backends`, which builds each backend behind an
    /// `is_none()` check, so from here on the backend is what answers.
    pub fn consume(&mut self, name: &str) {
        if let Some(slot) = self.loaded.get_mut(name) {
            *slot = Slot::Consumed;
        }
    }
}

/// The most bytes one dictionary asset may decompress to.
///
/// A zstd frame *declares* its decompressed size in the header (§3.1.1's
/// `Frame_Content_Size` field), and nothing obliges a shipped file to declare a
/// sane one: `read_to_end` on a frame whose header says 4 GiB allocates until the
/// worker dies. These are per-asset ceilings, a little above the size the shipped
/// file decompresses to, so a rebuilt dictionary has room while a mislabelled or
/// corrupt one is refused.
///
/// The numbers are checked against the assets that ship by
/// `every_shipped_asset_fits_its_decompression_limit` below, which reads the frame
/// headers without decompressing anything; an asset that grew past its ceiling
/// fails there rather than at the first `prepare` after a release.
fn decompression_limit(name: &str) -> u64 {
    const MIB: u64 = 1024 * 1024;
    match name {
        // 190 MiB decompressed: the nine UniDic components, `dict.words` alone
        // 101 MiB. 256 MiB leaves a rebuilt dictionary room and still keeps a
        // bomb from reaching the worker's 4 GiB linear memory in one allocation.
        UNIDIC_JA => 256 * MIB,
        // 4.8 MiB decompressed — jieba's word list is plain text.
        JIEBA_ZH => 16 * MIB,
        // The FSTs, whose largest is English's verbalizer at 6.8 MiB and whose
        // smallest is the shared preprocessor at 15 KB. One ceiling for all of
        // them rather than a fourth table, because the spread is not a decision
        // anyone makes: they are rebuilt together by one script.
        _ => 16 * MIB,
    }
}

/// Unpack a zstd frame, telling "not zstd" apart from "broken zstd".
///
/// The distinction is the point: the first is a build or packaging mistake and
/// the second is a corrupted file, and they are not fixed by the same action.
/// `ruzstd` would report both as a decode failure.
fn decompress(name: &str, compressed: &[u8]) -> Result<Vec<u8>, DictionaryError> {
    if compressed.len() < ZSTD_MAGIC.len() || compressed[..ZSTD_MAGIC.len()] != ZSTD_MAGIC {
        return Err(DictionaryError::NotZstd {
            name: name.to_string(),
            leading: compressed.iter().take(ZSTD_MAGIC.len()).copied().collect(),
        });
    }

    let mut decoder =
        StreamingDecoder::new(compressed).map_err(|error| DictionaryError::Decompress {
            name: name.to_string(),
            detail: error.to_string(),
        })?;

    // `StreamingDecoder::new` has parsed the frame header by now, so the size the
    // frame declares is known before a byte of output is allocated. Checked
    // before it is trusted: a declared size above the ceiling is the failure, not
    // a reservation.
    let limit = decompression_limit(name);
    let declared = decoder.decoder.content_size();
    if declared > limit {
        return Err(DictionaryError::TooLarge {
            name: name.to_string(),
            size: declared,
            limit,
        });
    }

    // Preallocate what the header promises, which is what keeps `read_to_end`
    // from walking the 128 MiB → 256 MiB doubling copies the 190 MiB UniDic used
    // to cost. 0 means the frame does not declare a size; the `take` below is the
    // real guard either way.
    let reserved = usize::try_from(declared).unwrap_or(0);
    let mut decompressed = Vec::with_capacity(reserved);

    // `limit + 1` bytes of slack so that a frame of exactly the ceiling reads to
    // its end, and the byte past it is what proves there was more — a frame that
    // declares nothing, or lies, is bounded here rather than by its own header.
    let mut limited = (&mut decoder).take(limit + 1);
    limited
        .read_to_end(&mut decompressed)
        .map_err(|error| DictionaryError::Decompress {
            name: name.to_string(),
            detail: error.to_string(),
        })?;

    let size = decompressed.len() as u64;
    if size > limit {
        return Err(DictionaryError::TooLarge {
            name: name.to_string(),
            size,
            limit,
        });
    }

    Ok(decompressed)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::PathBuf;

    use super::*;

    /// Every asset name this build declares, deduplicated — `full_to_half` and the
    /// container are shared, and a name repeated is one asset.
    fn declared_names() -> BTreeSet<&'static str> {
        [Language::Ja, Language::Zh, Language::En]
            .into_iter()
            .flat_map(dictionaries_for)
            .copied()
            .collect()
    }

    /// Where one shipped asset lives.
    fn asset_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../public/dictionaries")
            .join(format!("{name}.bin.zst"))
    }

    #[test]
    fn every_shipped_asset_fits_its_decompression_limit() {
        // Header only: this reads the frame's declared size and decompresses
        // nothing, so it is cheap even for the 190 MB dictionary. It is the test
        // that makes the ceilings safe to keep low — a dictionary rebuilt bigger
        // than its budget fails here, with the number, rather than at the first
        // `prepare` after a release.
        for name in declared_names() {
            let path = asset_path(name);
            let compressed = std::fs::read(&path).unwrap_or_else(|error| {
                panic!(
                    "no dictionary at {} ({error}); run `pnpm install` or \
                     scripts/setup/setup-lindera-dict.sh",
                    path.display()
                )
            });

            let decoder =
                StreamingDecoder::new(compressed.as_slice()).expect("the asset is a zstd frame");
            let declared = decoder.decoder.content_size();
            // 0 is "the frame does not declare one"; `decompress`'s `take` is
            // what bounds such a frame, so there is nothing to compare here.
            if declared == 0 {
                continue;
            }

            assert!(
                declared <= decompression_limit(name),
                "{name}: the asset decompresses to {declared} bytes, above its {} byte limit",
                decompression_limit(name)
            );
        }
    }

    #[test]
    fn the_limit_is_reported_with_the_numbers_a_packaging_bug_needs() {
        let error = DictionaryError::TooLarge {
            name: UNIDIC_JA.to_string(),
            size: 400 * 1024 * 1024,
            limit: 256 * 1024 * 1024,
        };

        // The JavaScript side keys on the code, and this failure has to arrive on
        // the same code as the other decompression ones — a code it does not know
        // degrades to `unknown` and loses the message.
        assert_eq!(error.code(), "dictionary-decompress");
        let message = error.to_string();
        assert!(message.contains(UNIDIC_JA), "{message}");
        assert!(message.contains("419430400"), "{message}");
        assert!(message.contains("268435456"), "{message}");
    }
}
