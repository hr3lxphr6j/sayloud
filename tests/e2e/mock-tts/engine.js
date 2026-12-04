// A chrome.ttsEngine that speaks at a fixed pace and makes no sound.
//
// The suite needs a browser voice whose events are the same on every machine.
// The host's own voices are not: macOS has system voices, a Linux box has none
// without speech-dispatcher, and Chromium's Linux TTS bridge never emits word
// events at all (`content/browser/speech/tts_linux.cc` maps BEGIN/END/PAUSE/
// RESUME/CANCEL/INDEX_MARK, and index marks only become `marker`). So the e2e
// build filters `chrome.tts.getVoices()` down to this one engine (see
// `entrypoints/background.ts`), and the tests get start/word/end with real
// charIndex/length on any runner.
//
// Loaded by `--load-extension` from `tests/e2e/fixtures.ts`; wxt never sees it.

/** Milliseconds per word at rate 1. Fast enough to keep the suite short, slow
 *  enough that a click and a poll round-trip do not miss a whole sentence. */
const MS_PER_WORD = 90;

/** Incremented by every new utterance and by `onStop`; a timer whose captured
 *  generation no longer matches is stale and must not send anything. */
let generation = 0;
let timer = null;

function cancel() {
  generation += 1;
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

chrome.ttsEngine.onSpeak.addListener((utterance, options, sendTtsEvent) => {
  cancel();
  const id = generation;
  const rate = options?.rate ?? 1;
  const delay = Math.max(15, Math.round(MS_PER_WORD / rate));
  // Matched, not split: `split(/\s+/)` loses the offset of a word that follows
  // a run of spaces, and the client addresses the sentence by UTF-16 offset.
  // `m.index` is a UTF-16 index, which is what TtsEvent.charIndex means.
  const words = [...utterance.matchAll(/\S+/g)].map((match) => ({
    index: match.index,
    length: match[0].length,
  }));
  let next = 0;

  const send = (event) => {
    if (id !== generation) return;
    try {
      sendTtsEvent(event);
    } catch {
      // The client stopped between our check and the call; nothing to report.
      cancel();
    }
  };

  const tick = () => {
    if (id !== generation) return;
    if (next < words.length) {
      const word = words[next];
      next += 1;
      send({ type: 'word', charIndex: word.index, length: word.length });
      timer = setTimeout(tick, delay);
      return;
    }
    timer = null;
    send({ type: 'end', charIndex: utterance.length });
  };

  // `start` goes out of this task: the speaker is still wiring its callbacks
  // inside `speak()` when `onSpeak` runs.
  setTimeout(() => {
    if (id !== generation) return;
    send({ type: 'start', charIndex: 0 });
    if (words.length === 0) {
      send({ type: 'end', charIndex: 0 });
      return;
    }
    timer = setTimeout(tick, delay);
  }, 0);
});

chrome.ttsEngine.onStop.addListener(cancel);
