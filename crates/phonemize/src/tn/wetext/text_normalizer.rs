//! FST-based text normalizer
//!
//! This module provides FST (Finite State Transducer) based text normalization,
//! equivalent to kaldifst.TextNormalizer in Python.
//!
//! Upstream's `from_file` is gone (modification 1 in `NOTICE`): the FST is
//! parsed from a byte slice. `rustfst` needs no change for that —
//! `SerializableFst::load` takes the whole OpenFST binary as `&[u8]`, and
//! upstream's `from_file` only wraps it in `read`, which reads the file first.
//! So this is upstream's parse with the file read removed, and
//! `wasm32-unknown-unknown` has no file to read.

use rustfst::algorithms::compose::compose;
use rustfst::fst_impls::VectorFst;
use rustfst::fst_traits::SerializableFst;
use rustfst::prelude::*;
use rustfst::semirings::TropicalWeight;
use rustfst::utils::acceptor;
use rustfst::{Label, StateId, EPS_LABEL};

use crate::tn::wetext::error::{Result, WeTextError};

/// How one FST's labels spell their characters.
///
/// Read from the FST rather than guessed from a path's labels: the encoding is a
/// property of the grammar, and a path that happens to contain only ASCII does
/// not make a code-point grammar a byte grammar. See [`LabelEncoding::of`] for
/// how it is read and [`LabelEncoding::of`]'s comment for what the shipped
/// grammars measured.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LabelEncoding {
    /// One label per UTF-8 byte, so a non-ASCII character arrives as several
    /// labels that have to be decoded together.
    Utf8Bytes,
    /// One label per Unicode scalar value.
    CodePoints,
}

impl LabelEncoding {
    /// Which encoding `fst`'s labels are in, read from the labels themselves.
    ///
    /// A label above `u8::MAX` cannot be a UTF-8 byte, so the highest label in
    /// the FST is the answer, and it is the same answer for every path through
    /// it. An all-ASCII code-point FST reads as [`Self::Utf8Bytes`], which
    /// decodes identically — the two encodings agree on every character below
    /// U+0100.
    ///
    /// **Every grammar this crate ships is byte-labelled**, measured on the
    /// eight assets in `public/dictionaries/`: 243 distinct labels each, the
    /// highest 244 (0xF4, a UTF-8 lead byte), and no label above 255 anywhere.
    /// That is pynini's default — the grammars are built from Python strings by
    /// `tools/fst-build/`, which uses the byte token type — and it is the reason
    /// the composed FST below is fed UTF-8 bytes. The scan is kept rather than
    /// the conclusion hard-coded so that an asset built another way says so here
    /// instead of being decoded with the wrong half of the branch.
    fn of(fst: &VectorFst<TropicalWeight>) -> Result<Self> {
        for state in 0..fst.num_states() {
            let trs = fst.get_trs(state as StateId).map_err(|error| {
                WeTextError::FstOperationError(format!("cannot read state {state}: {error}"))
            })?;
            if trs.trs().iter().any(|tr| tr.olabel > u8::MAX as Label) {
                return Ok(Self::CodePoints);
            }
        }
        Ok(Self::Utf8Bytes)
    }
}

/// FST-based text normalizer
///
/// Equivalent to kaldifst.TextNormalizer in Python
pub struct FstTextNormalizer {
    fst: VectorFst<TropicalWeight>,
    /// How this FST's output labels spell their characters, read once at parse
    /// time. `rustfst`'s `TrsVec` is an `Arc`, so the scan is a pointer clone per
    /// state rather than a copy of the arcs.
    label_encoding: LabelEncoding,
}

impl FstTextNormalizer {
    /// Parse an FST from an in-memory OpenFST binary.
    ///
    /// `SerializableFst::load` takes the whole binary as `&[u8]`, so this is
    /// upstream's `from_file` with the `read` that would have read a file
    /// removed — the parse itself is the same call on the same bytes.
    ///
    /// The bytes are borrowed only for the parse; the resulting `VectorFst` owns
    /// its states and arcs. That is what lets a caller hand over a slice out of
    /// a dictionary the wasm holds, rather than keeping the bytes alive for the
    /// lifetime of the normalizer.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        let fst = VectorFst::<TropicalWeight>::load(bytes)
            .map_err(|e| WeTextError::FstLoadError(e.to_string()))?;
        let label_encoding = LabelEncoding::of(&fst)?;

        Ok(Self {
            fst,
            label_encoding,
        })
    }

    /// Apply FST for text transformation
    ///
    /// Implementation flow:
    /// 1. Convert input string to linear FST (acceptor) using UTF-8 bytes
    /// 2. Compose with the loaded FST
    /// 3. Find the cheapest path with `cheapest_path_labels`
    /// 4. Extract output string from the path
    ///
    /// # Arguments
    /// * `input` - Input text to normalize
    ///
    /// # Returns
    /// Normalized text string
    pub fn normalize(&self, input: &str) -> Result<String> {
        if input.is_empty() {
            return Ok(String::new());
        }

        // Step 1: Convert input string to linear FST using UTF-8 bytes
        // WeText FSTs use UTF-8 byte encoding for labels
        let labels: Vec<Label> = input.as_bytes().iter().map(|&b| b as Label).collect();
        let input_fst: VectorFst<TropicalWeight> = acceptor(&labels, TropicalWeight::one());

        // Step 2: Compose with the normalizer FST
        // Note: compose() requires output type to implement AllocableFst
        // Explicitly specify all type parameters for compose
        let composed: VectorFst<TropicalWeight> = compose::<
            TropicalWeight,
            VectorFst<TropicalWeight>,
            VectorFst<TropicalWeight>,
            VectorFst<TropicalWeight>,
            _,
            _,
        >(&input_fst, &self.fst)
        .map_err(|e| WeTextError::FstOperationError(format!("compose failed: {}", e)))?;

        // Check if compose result is empty (no match)
        if composed.num_states() == 0 {
            // If no match, return original input (same as kaldifst behavior)
            return Ok(input.to_string());
        }

        // Step 3: Find the cheapest path, by Bellman-Ford rather than by
        // `rustfst::shortest_path`. Why is in `cheapest_path_labels`; the short
        // version is that these grammars have negative arc weights and
        // `shortest_path` does not handle them.
        //
        // `Ok(None)` is "no successful path" and falls back to the input, which
        // is what an empty compose does above and what kaldifst does. `Err` is
        // an internal failure — the composition is unreadable, or the grammar
        // has a negative cycle — and it travels to the caller as
        // `NoReader::Failed` rather than being reported as "nothing to read".
        let labels = match cheapest_path_labels(&composed)? {
            Some(labels) => labels,
            None => return Ok(input.to_string()),
        };

        // Step 4: Assemble the output string from the path's labels.
        self.labels_to_string(&labels)
    }

    /// Assemble the output string from the output labels of one path.
    ///
    /// The encoding is [`Self::label_encoding`], decided when the FST was parsed,
    /// and nothing here guesses from the labels in hand: a code-point grammar
    /// whose path happens to be ASCII is still a code-point grammar. This is the
    /// second half of upstream's `fst_to_string`; the first half — walking a
    /// path — is [`cheapest_path_labels`], which returns these labels.
    ///
    /// **Nothing is dropped.** A label that is not a valid character for the
    /// encoding is an error, not a character missing from the middle of a word —
    /// upstream's `filter_map(char::from_u32)` turned a lone surrogate into
    /// silence, and silence in the middle of a numeral is a wrong reading that
    /// nothing downstream can see.
    fn labels_to_string(&self, labels: &[Label]) -> Result<String> {
        match self.label_encoding {
            LabelEncoding::Utf8Bytes => {
                let mut bytes = Vec::with_capacity(labels.len());
                for &label in labels {
                    if label == EPS_LABEL {
                        continue;
                    }
                    let Ok(byte) = u8::try_from(label) else {
                        return Err(WeTextError::FstOperationError(format!(
                            "label {label} is above 255 but this FST's labels are UTF-8 bytes"
                        )));
                    };
                    bytes.push(byte);
                }

                String::from_utf8(bytes).map_err(|e| {
                    WeTextError::FstOperationError(format!("Invalid UTF-8 in FST output: {}", e))
                })
            }
            LabelEncoding::CodePoints => {
                let mut output = String::with_capacity(labels.len());
                for &label in labels {
                    if label == EPS_LABEL {
                        continue;
                    }
                    let Some(character) = char::from_u32(label) else {
                        return Err(WeTextError::FstOperationError(format!(
                            "label {label} is not a Unicode scalar value"
                        )));
                    };
                    output.push(character);
                }
                Ok(output)
            }
        }
    }
}

/// The output labels of the cheapest path through `fst`.
///
/// `Ok(None)` is "no successful path through this FST" — the caller falls back to
/// the input text, which is what kaldifst does and what an empty composition does
/// above. `Err` is the FST itself being unreadable or ill-formed: a state whose
/// arcs cannot be read, an arc pointing outside the state array, a negative cycle.
/// Those are not "no path" and must not be silently answered with the input, which
/// is what upstream's `?`-less version did — `get_trs(...).ok()?` turned a broken
/// FST into "the engine had nothing to say".
///
/// This is Bellman-Ford relaxation, not `rustfst::shortest_path`, and the reason
/// is a measured defect in the latter rather than a preference:
///
/// **The grammars carry negative arc weights, and `shortest_path` does not
/// handle them.** Upstream ranks competing readings with
/// `pynutil.add_weight(..., -0.0001)` — in `cardinal.py`, the British `and` is
/// cheaper than its absence — and a composed FST reaches `-0.0001`.
///
/// `shortest_path` with its default `nshortest = 1` is `single_shortest_path`:
/// a relaxation loop (in `rustfst` 1.3.1, `algorithms/shortest_path.rs`) whose
/// queue discipline comes from `AutoQueue` — LIFO for an unweighted FST, the
/// SCC condensation's order for an acyclic one, per-SCC queues otherwise — and
/// the sign of the weights is not one of the properties it looks at. So an
/// improvement cannot be assumed to be re-scheduled, and the call returns a path
/// that is **not** the cheapest one. `shortest_distance` shares the queue and has
/// the same blind spot; `push_weights` was tried and normalises the total without
/// changing which reading is chosen.
///
/// Measured on the composed FST for `cardinal { integer: "123" }`: seven
/// readings exist, `one hundred and twenty three` costs `0.000000` and is the
/// cheapest, and `shortest_path` returned `one two three` at `0.000200`. Of 18
/// probe sentences through the real pipeline, 7 were affected, and every one was
/// the engine picking a *more* expensive path.
///
/// Algorithm:
/// 1. relax every arc, `|V|` times, recording the arc each state was reached by;
/// 2. take the final state with the smallest `dist + final_weight`;
/// 3. walk the recorded arcs back to the start, collecting output labels.
///
/// Step 1's `|V|` rounds are the shortest-path bound **and** the negative-cycle
/// check: a shortest path visits at most `|V| - 1` arcs, so a change in round
/// `|V|` can only come from a walk that revisits a state, which is a cycle that
/// pays for itself. That is reported as an error rather than used: these grammars
/// have no such cycle, and the loop's own early exit is what keeps the check free
/// — a round that changes nothing ends the loop, measured at 2–4 rounds on the
/// shipped grammars. `|V|` rounds is the bound that makes termination
/// unconditional rather than dependent on the data.
fn cheapest_path_labels(fst: &VectorFst<TropicalWeight>) -> Result<Option<Vec<Label>>> {
    let num_states = fst.num_states();
    if num_states == 0 {
        return Ok(None);
    }
    let Some(start) = fst.start() else {
        return Ok(None);
    };
    let start = start as usize;
    if start >= num_states {
        return Err(WeTextError::FstOperationError(format!(
            "start state {start} is outside the {num_states}-state FST"
        )));
    }

    // `dist[s]`: cost of the cheapest path from `start` to `s` found so far.
    // `incoming[s]`: the arc that last improved it — what step 3 walks.
    let mut dist = vec![f32::INFINITY; num_states];
    let mut incoming: Vec<Option<(StateId, Label)>> = vec![None; num_states];
    dist[start] = 0.0;

    let mut changed_in_last_round = false;
    for _ in 0..num_states {
        let mut changed = false;
        for state in 0..num_states {
            let Some(&from_cost) = dist.get(state) else {
                return Err(WeTextError::FstOperationError(format!(
                    "state {state} is outside the {num_states}-state FST"
                )));
            };
            if !from_cost.is_finite() {
                continue;
            }
            let trs = fst.get_trs(state as StateId).map_err(|error| {
                WeTextError::FstOperationError(format!("state {state}: {error}"))
            })?;
            for tr in trs.trs() {
                let weight = *tr.weight.value();
                if !weight.is_finite() {
                    continue;
                }
                let candidate = from_cost + weight;
                let next = tr.nextstate as usize;
                let Some(next_cost) = dist.get_mut(next) else {
                    return Err(WeTextError::FstOperationError(format!(
                        "state {state} points at state {next}, outside the {num_states}-state FST"
                    )));
                };
                // Strictly less, so a tie leaves the earlier arc in place and
                // the backtrack below cannot walk a zero-cost cycle forever.
                if candidate < *next_cost {
                    *next_cost = candidate;
                    incoming[next] = Some((state as StateId, tr.olabel));
                    changed = true;
                }
            }
        }
        changed_in_last_round = changed;
        if !changed {
            break;
        }
    }

    if changed_in_last_round {
        return Err(WeTextError::FstOperationError(format!(
            "negative cycle: the cheapest path still improved on relaxation round {num_states}"
        )));
    }

    // Step 2: the cheapest successful path ends at whichever final state
    // minimizes the path cost plus that state's final weight.
    let mut best: Option<(f32, usize)> = None;
    for (state, cost) in dist.iter().enumerate() {
        let final_weight = fst
            .final_weight(state as StateId)
            .map_err(|error| WeTextError::FstOperationError(format!("state {state}: {error}")))?;
        let Some(final_weight) = final_weight else {
            continue;
        };
        let total = cost + *final_weight.value();
        if !total.is_finite() {
            continue;
        }
        if best.is_none_or(|(best_total, _)| total < best_total) {
            best = Some((total, state));
        }
    }
    let Some((_, final_state)) = best else {
        return Ok(None);
    };

    // Step 3: backtrack. `dist` strictly decreases along the recorded arcs, so
    // this reaches the start state in at most `num_states` steps.
    //
    // The bound is enforced rather than argued: the strict `<` above makes a
    // cycle here unreachable (a cycle of `incoming` pointers would need two
    // states to each have been strictly cheaper than the other), but a
    // malformed grammar would turn that reasoning into a hang, and a hang in
    // the wasm takes the whole worker with no error to report. An error is
    // reported rather than `None`: a path that does not reach the start state
    // means `incoming` and the FST disagree, which is not the same thing as a
    // grammar with no reading for the text.
    let mut labels = Vec::new();
    let mut state = final_state;
    for _ in 0..num_states {
        if state == start {
            labels.reverse();
            return Ok(Some(labels));
        }
        let Some((previous, olabel)) = incoming.get(state).copied().flatten() else {
            return Err(WeTextError::FstOperationError(format!(
                "the cheapest path reaches state {state} with no recorded arc"
            )));
        };
        if olabel != EPS_LABEL {
            labels.push(olabel);
        }
        state = previous as usize;
    }

    Err(WeTextError::FstOperationError(format!(
        "the cheapest path did not reach the start state in {num_states} arcs"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_acceptor_creation() {
        let labels: Vec<Label> = "hello".chars().map(|c| c as Label).collect();
        let fst: VectorFst<TropicalWeight> = acceptor(&labels, TropicalWeight::one());
        assert_eq!(fst.num_states(), 6); // 5 chars + 1 (start state)
    }

    /// The negative arc is on the second leg, and it improves a state that was
    /// already visited in the same round — so the answer needs more than one
    /// relaxation round, which is what the `|V|` loop is for.
    ///
    /// States are visited in index order. `0 -> 1` at `3.0` is relaxed first,
    /// then `0 -> 2` at `0.5`, and only then the `2 -> 1` arc at `-1.0` lowers
    /// state 1 to `-0.5`; state 1's outgoing arc is relaxed with the new cost on
    /// the second round. The cheapest route is `b c d` at `-0.5`, where the
    /// direct `a d` route costs `3.0` — the negative arc is what makes going
    /// through state 2 and back to state 1 worth it.
    #[test]
    fn cheapest_path_labels_uses_the_negative_arc_that_pays_for_the_detour() {
        let mut fst = VectorFst::<TropicalWeight>::new();
        let start = fst.add_state();
        let one = fst.add_state();
        let two = fst.add_state();
        let last = fst.add_state();
        fst.set_start(start).unwrap();

        // Labels are `'a'`, `'b'`, `'c'` and `'d'`; the transducer is an
        // acceptor, so each arc's input and output labels are the same.
        fst.add_tr(start, Tr::new(97, 97, TropicalWeight::new(3.0), one))
            .unwrap();
        fst.add_tr(start, Tr::new(98, 98, TropicalWeight::new(0.5), two))
            .unwrap();
        fst.add_tr(two, Tr::new(99, 99, TropicalWeight::new(-1.0), one))
            .unwrap();
        fst.add_tr(one, Tr::new(100, 100, TropicalWeight::new(0.0), last))
            .unwrap();
        fst.set_final(last, TropicalWeight::one()).unwrap();

        assert_eq!(
            cheapest_path_labels(&fst).expect("the FST is readable"),
            Some(vec![98, 99, 100]),
            "b (0.5) + c (-1.0) + d (0.0) costs -0.5; a (3.0) + d (0.0) costs 3.0"
        );
    }

    /// "No successful path" and "this FST is broken" used to be the same answer —
    /// `None`, which the caller treats as "the grammar had nothing to say" and
    /// falls back to the input text. They are different answers now: only the
    /// first one is `Ok(None)`.
    #[test]
    fn a_final_state_that_cannot_be_reached_is_no_path_and_not_an_error() {
        let mut fst = VectorFst::<TropicalWeight>::new();
        let start = fst.add_state();
        let orphan = fst.add_state();
        fst.set_start(start).unwrap();
        fst.set_final(orphan, TropicalWeight::one()).unwrap();

        assert_eq!(
            cheapest_path_labels(&fst).expect("the FST is readable"),
            None
        );
    }

    /// A cycle that makes each pass through it cheaper is the one shape that
    /// makes the `|V|`-round bound an error rather than a guarantee. Reported
    /// rather than followed: following it would be a best path of unbounded
    /// negative cost, and the old loop would have run to its bound and then
    /// returned the cheapest *prefix* it happened to have recorded.
    #[test]
    fn a_negative_cycle_is_an_error() {
        let mut fst = VectorFst::<TropicalWeight>::new();
        let start = fst.add_state();
        let looped = fst.add_state();
        fst.set_start(start).unwrap();
        fst.add_tr(start, Tr::new(97, 97, TropicalWeight::new(1.0), looped))
            .unwrap();
        fst.add_tr(looped, Tr::new(98, 98, TropicalWeight::new(-1.0), looped))
            .unwrap();
        fst.set_final(looped, TropicalWeight::one()).unwrap();

        match cheapest_path_labels(&fst) {
            Err(WeTextError::FstOperationError(message)) => {
                assert!(message.contains("negative cycle"), "{message}");
            }
            other => panic!("expected a negative-cycle error, got {other:?}"),
        }
    }

    /// A path whose labels are UTF-8 bytes decodes as UTF-8, multi-byte
    /// characters included. The FST is the identity over `héllo`, so the
    /// composition hands back the same bytes and the output has to be the same
    /// string.
    #[test]
    fn a_byte_labelled_fst_decodes_utf8() {
        let normalizer = normalizer_over("héllo");

        assert_eq!(normalizer.label_encoding, LabelEncoding::Utf8Bytes);
        assert_eq!(normalizer.normalize("héllo").unwrap(), "héllo");
    }

    /// A label that is not a byte is an error, not a character dropped from the
    /// middle of the output. Unreachable through a well-formed FST — the mode is
    /// read from the labels — and that is why it is asserted on the labels
    /// directly.
    #[test]
    fn a_label_a_byte_fst_cannot_produce_is_an_error_rather_than_a_dropped_character() {
        let normalizer = normalizer_over("a");

        match normalizer.labels_to_string(&[0x1F600]) {
            Err(WeTextError::FstOperationError(message)) => {
                assert!(message.contains("above 255"), "{message}");
            }
            other => panic!("expected a label error, got {other:?}"),
        }
    }

    /// The other encoding: a label above 255 makes the FST a code-point grammar,
    /// and a code point that is not a scalar value (a lone surrogate) is an
    /// error. Upstream's `filter_map(char::from_u32)` dropped it, and a dropped
    /// character in the middle of a numeral is a reading nothing reports.
    #[test]
    fn a_code_point_fst_reports_a_label_that_is_not_a_scalar_value() {
        let mut fst = VectorFst::<TropicalWeight>::new();
        let start = fst.add_state();
        let last = fst.add_state();
        fst.set_start(start).unwrap();
        // `字` is U+5B57, above every UTF-8 byte, so this FST is code-point
        // labelled by inspection.
        fst.add_tr(start, Tr::new(0x5B57, 0x5B57, TropicalWeight::one(), last))
            .unwrap();
        fst.set_final(last, TropicalWeight::one()).unwrap();

        let normalizer = parsed(fst);
        assert_eq!(normalizer.label_encoding, LabelEncoding::CodePoints);
        assert_eq!(normalizer.labels_to_string(&[0x5B57]).unwrap(), "字");

        match normalizer.labels_to_string(&[0xD800]) {
            Err(WeTextError::FstOperationError(message)) => {
                assert!(message.contains("not a Unicode scalar value"), "{message}");
            }
            other => panic!("expected a label error, got {other:?}"),
        }
    }

    /// An FST that cannot produce a cheapest path is an error, not the input
    /// text. An epsilon cycle with a negative weight composes straight through
    /// the input acceptor — it consumes nothing, so the composition does not
    /// bound it — and the relaxation bound catches it.
    #[test]
    fn a_negative_epsilon_cycle_is_reported_rather_than_returned_as_the_input() {
        let mut fst = VectorFst::<TropicalWeight>::new();
        let start = fst.add_state();
        let last = fst.add_state();
        fst.set_start(start).unwrap();
        fst.add_tr(
            start,
            Tr::new(EPS_LABEL, EPS_LABEL, TropicalWeight::new(-1.0), start),
        )
        .unwrap();
        fst.add_tr(start, Tr::new(97, 97, TropicalWeight::one(), last))
            .unwrap();
        fst.set_final(last, TropicalWeight::one()).unwrap();

        let normalizer = parsed(fst);
        match normalizer.normalize("a") {
            Err(WeTextError::FstOperationError(message)) => {
                assert!(message.contains("negative cycle"), "{message}");
            }
            other => panic!("expected an error, got {other:?}"),
        }
    }

    /// A normalizer whose FST is the identity over `text`, built the way the
    /// registry builds one: serialized and parsed back through [`FstTextNormalizer::from_bytes`].
    fn normalizer_over(text: &str) -> FstTextNormalizer {
        let labels: Vec<Label> = text.as_bytes().iter().map(|&b| b as Label).collect();
        parsed(acceptor(&labels, TropicalWeight::one()))
    }

    fn parsed(fst: VectorFst<TropicalWeight>) -> FstTextNormalizer {
        let mut bytes = Vec::new();
        fst.store(&mut bytes).expect("the FST serializes");
        FstTextNormalizer::from_bytes(&bytes).expect("the FST parses")
    }
}
