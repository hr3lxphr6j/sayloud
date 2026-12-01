import { type Browser, browser } from 'wxt/browser';
import {
  findScrollContainer,
  followDelta,
  SCROLL_PAUSE_MS,
  ScrollSuspension,
  scrollBehavior,
  scrollFrame,
  sentenceRect,
} from '~/lib/autoscroll';
import { isEngineEvent } from '~/lib/engine-event';
import { extractBlocks } from '~/lib/extractor';
import { Highlighter, installHighlightStyles } from '~/lib/highlighter';
import { browserLanguages, createTranslator, resolveLang, type Translator } from '~/lib/i18n';
import { PORT_NAME } from '~/lib/port';
import { type EngineCommand, type EngineStatus, isVoiceSelectionError } from '~/lib/protocol';
import { buildReadingDoc, type ReadingDoc, toEngineSentences } from '~/lib/reading-doc';
import type { Settings, SettingsStore } from '~/lib/settings-store';
import { type CaptionState, CaptionWindow } from './CaptionWindow';

/**
 * Reasons the reader cannot read, each with its own bubble card.
 *
 * `'orphaned'` is the odd one out: the others come from the engine, and this
 * one is the reader's own — the extension was reloaded under the page, so there
 * is no engine left to have an opinion about anything.
 *
 * `'no-voice-selected'` reaches this tier stripped of its provider name: the
 * engine carries it as `no-voice-selected:<provider>` so a log says which
 * service is unconfigured, but the hint reads the same for all of them.
 */
export type ReaderError =
  | 'no-content'
  | 'no-voice'
  | 'no-voice-selected'
  | 'tts-error'
  | 'orphaned';

/** The word being spoken, as offsets into the sentence's own text. */
export interface WordPosition {
  index: number;
  charStart: number;
  charEnd: number;
}

export interface ReaderState {
  /** Null until the service worker reports a session. */
  status: EngineStatus | null;
  hasContent: boolean;
  error: ReaderError | null;
  /**
   * What the failing service said, in its own words, or null.
   *
   * `error` names the kind of failure and picks the wording around it; this is
   * the text inside that wording, and it is never translated. For a provider
   * that is the difference between "playback failed" and "HTTP 403: invalid
   * api key".
   */
  errorDetail: string | null;
  /** The reader scrolled away from the sentence being read. */
  scrolledAway: boolean;
  /**
   * The word being spoken, or null before the first word event of a sentence.
   *
   * Null is also what a provider without word timings leaves behind, which the
   * caption window reads the same way the page highlight does: no estimate.
   */
  word: WordPosition | null;
  /** Whether the caption window is open. */
  captionOpen: boolean;
}

/** The starting rate, for a reader built without a saved preference. */
const DEFAULT_RATE = 1;

/** A port that dies because the worker is busy must not spin forever. */
const MAX_RECONNECTS = 5;
const RECONNECT_DELAY_MS = 250;
/**
 * The longest gap between two reconnects.
 *
 * Doubling from {@link RECONNECT_DELAY_MS} spreads the five tries over 250,
 * 500, 1000, 2000 and 4000 ms — about 7.75 s. A recycled worker is usually
 * back within a second, so the first retries stay quick, while the later ones
 * stop hammering a worker that is not coming back.
 */
const MAX_RECONNECT_DELAY_MS = RECONNECT_DELAY_MS * 2 ** (MAX_RECONNECTS - 1);

/** Clicks on these belong to the page, not to "read from here". */
const INTERACTIVE = 'a, button, input, textarea, select, [contenteditable], [role="button"]';

/** Keys that move the page. Pressed elsewhere, they may be typing. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/** A scroll event smaller than this is layout noise, not the reader. */
const SCROLL_NOISE_PX = 4;

/** How long after a resize the layout has settled enough to re-align. */
const RESIZE_REALIGN_MS = 150;

type Port = Browser.runtime.Port;

/** What the reader needs from the settings before it starts reading. */
export interface ReaderControllerOptions {
  /**
   * The saved default rate for a new session.
   *
   * Read before the reader is built rather than subscribed to afterwards: the
   * rate travels in the `load` command, which is sent once, and the service
   * worker takes a rate change from storage for every later one.
   */
  initialRate?: number;
  /**
   * The saved preferences, for the caption window's language and the page's
   * auto-scrolling.
   *
   * Subscribed to rather than read once: the caption window's text follows the
   * interface language, and turning auto-scrolling off must take effect in the
   * page that is already reading.
   */
  settings?: SettingsStore;
  /**
   * The document to read, when the page already has one.
   *
   * The PDF viewer extracts its blocks from a canvas it drew itself, so there
   * is nothing in the DOM for {@link extractBlocks} to find. Passing the ready
   * document skips extraction entirely; omitting it keeps the content script's
   * original behaviour.
   */
  doc?: ReadingDoc;
}

/**
 * Owns the content script's half of a reading session.
 *
 * The service worker owns playback state; this class extracts the document,
 * keeps the highlight in sync with the events it receives, and turns page
 * interactions into engine commands. The Side Player renders `ReaderState` and
 * sends commands back through here.
 */
export class ReaderController {
  private readonly doc: ReadingDoc | null;
  private readonly highlighter = new Highlighter();
  private readonly suspension = new ScrollSuspension();
  private readonly listeners = new Set<(state: ReaderState) => void>();
  /**
   * Identifies this document instance, so the engine can tell a reconnected
   * player apart from a page that navigated away.
   */
  private readonly docId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  private state: ReaderState;
  private readonly initialRate: number;
  private readonly caption = new CaptionWindow((open) => this.setCaptionOpen(open));
  private unsubscribeSettings: (() => void) | null = null;
  /** The language the caption window's own line is written in. */
  private t: Translator = createTranslator('en');
  /** Whether the page follows the sentence being read. */
  private autoScroll = true;
  private port: Port | null = null;
  /**
   * Whether a `connect()` is running right now.
   *
   * A port that refuses its very first message sends `post` down the recovery
   * path, and that path connects again — which posts again. Both calls are
   * synchronous, so without this guard the retry is a recursion that ends when
   * the stack does, not when the worker is ready.
   */
  private connecting = false;
  private reconnects = 0;
  private reconnectTimer: number | null = null;
  private scrollTimer: number | null = null;
  /** The element whose scrolling the article lives in; null is the page. */
  private scroller: Element | null = null;
  /** Last scrollTop seen, so layout-driven scrolls can be told from the reader's. */
  private lastScrollTop = 0;
  private resizeTimer: number | null = null;
  private disposed = false;
  /**
   * Owns the page listeners, so teardown is one call.
   *
   * Aborting removes every listener registered with the signal, which is what
   * makes the nine registrations and the nine removals impossible to drift
   * apart. It is created per attach rather than once: an aborted controller is
   * dead, and re-attaching has to start from a live one.
   */
  private pageListeners: AbortController | null = null;
  /** Whether the sentence list was already handed to the engine. */
  private loaded = false;
  /** Sentence whose highlight is on screen, so scrolling only follows changes. */
  private highlighted = -1;

  constructor(
    private readonly host: Element | null = null,
    options: ReaderControllerOptions = {}
  ) {
    installHighlightStyles();
    this.initialRate = options.initialRate ?? DEFAULT_RATE;

    const blocks = options.doc ? null : extractBlocks();
    this.doc = options.doc ?? (blocks && blocks.length > 0 ? buildReadingDoc(blocks) : null);
    this.state = {
      status: null,
      hasContent: this.doc !== null,
      error: this.doc ? null : 'no-content',
      errorDetail: null,
      scrolledAway: false,
      word: null,
      captionOpen: false,
    };

    const settings = options.settings;
    if (settings) {
      void settings
        .load()
        .then((loaded) => this.applySettings(loaded))
        .catch((error: unknown) => {
          console.error('[SayLoud] cannot read the saved settings', error);
        });
      this.unsubscribeSettings = settings.subscribe((loaded) => this.applySettings(loaded));
    }

    this.attachPageListeners();
  }

  /**
   * Listen to the page.
   *
   * The options are part of each listener, not of the helper: a scroll or a
   * wheel handler must not force a layout pass (`passive`), and the click that
   * dismisses the player has to see the event before the page does (`capture`),
   * so both flags travel with their own registration.
   */
  private attachPageListeners(): void {
    // An attach after a teardown must not inherit a dead controller, and an
    // attach without a teardown must not double every listener.
    this.pageListeners?.abort();
    const controller = new AbortController();
    this.pageListeners = controller;
    const { signal } = controller;

    window.addEventListener('scroll', this.onScroll, { passive: true, signal });
    // User intent comes from the input itself: a scroll event cannot tell the
    // reader from a lazy image, a reflow, or our own smooth scroll.
    window.addEventListener('wheel', this.onWheel, { passive: true, signal });
    window.addEventListener('touchmove', this.onTouchMove, { passive: true, signal });
    window.addEventListener('keydown', this.onKeyDown, { signal });
    window.addEventListener('pointerdown', this.onPointerDown, { passive: true, signal });
    window.addEventListener('resize', this.onResize, { signal });
    window.visualViewport?.addEventListener('resize', this.onResize, { signal });
    document.addEventListener('scrollend', this.onScrollEnd, { signal });
    document.addEventListener('click', this.onClick, { capture: true, signal });
  }

  getState(): ReaderState {
    return this.state;
  }

  subscribe(listener: (state: ReaderState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Connect to the service worker, resuming an existing session if there is one.
   *
   * Reconnecting is not optional: the worker is recycled while idle, and a
   * reader who paused for a minute should still find their place.
   */
  connect(): void {
    if (this.port || this.disposed || this.connecting) return;

    this.connecting = true;
    try {
      this.openPort();
    } finally {
      // Released even when `browser.runtime.connect` throws, so the scheduled
      // retry is free to try again.
      this.connecting = false;
    }
  }

  /** Open a port and introduce the document; `connect` owns the guard. */
  private openPort(): void {
    // Whatever is here is hung up rather than forgotten: Chrome keeps the
    // worker's half of a port alive until someone disconnects, so a controller
    // that reconnected on top of one would leave a listener behind per retry.
    this.dropPort();

    let port: Port;
    try {
      port = browser.runtime.connect({ name: PORT_NAME });
    } catch (error) {
      // Two different failures look alike here and could not be less alike in
      // what they need: a worker that is merely restarting is worth retrying,
      // while a reloaded extension has left this content script permanently
      // unable to reach anything. Only the second one is worth telling the
      // reader about, because nothing they do will fix it.
      if (this.contextGone()) {
        this.orphan();
        return;
      }
      console.warn('[SayLoud] cannot reach the service worker', error);
      this.scheduleReconnect();
      return;
    }

    this.port = port;
    port.onMessage.addListener((message) => {
      this.reconnects = 0;
      this.onEvent(message);
    });
    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = null;
      this.scheduleReconnect();
    });

    if (!this.doc) return;

    // `sync` first: it tells the engine which document this is, and makes it
    // re-announce the current state when it already has this session. It also
    // answers when the engine has nothing — see `session-lost` below.
    //
    // Sent through `tryPost`, not `post`: a port created a line ago that already
    // refuses a message is not a stale port worth resending to, it is a worker
    // that is not accepting connections at all. `post` answers that by opening
    // another connection, from inside this one, forever.
    if (!this.tryPost({ type: 'sync', docId: this.docId })) {
      this.dropPort();
      this.scheduleReconnect();
      return;
    }
    if (this.loaded) return;

    this.sendLoad(0);
  }

  /**
   * Hand the document to the engine.
   *
   * `startIndex` is what separates a first send from a recovery: on a recovery
   * the reader resumes where it was, because losing the worker is not the same
   * as being asked to start over.
   *
   * `resume` carries the other half of that difference. A fresh document should
   * start reading; a recovered one has to arrive without speaking, because the
   * user may have paused on purpose and only they can say when to go on.
   *
   * The rate is deliberately the one this controller was built with, not the
   * engine's current one: this sends a document the engine has never seen. A
   * document that grows while it is being read is reloaded through
   * `sendCommand` for that reason — see `resend` in
   * `entrypoints/pdf-viewer/main.tsx`.
   */
  private sendLoad(startIndex: number, resume = false): void {
    if (!this.doc) return;
    // `loaded` means "the engine has this document", so it may only be set when
    // a port took the command. A load dropped on a dead port has to be sent
    // again by the next connection, which skips it while this is true.
    this.loaded = this.post({
      type: 'load',
      sentences: toEngineSentences(this.doc.sentences),
      startIndex,
      rate: this.initialRate,
      ...(resume ? { resume: true } : {}),
    });
  }

  sendCommand(command: EngineCommand): void {
    this.post(command);
  }

  /**
   * Open the caption window, or close it when it is already open.
   *
   * Called straight from the button's click and deliberately synchronous all
   * the way down: `requestWindow()` needs that click's transient user
   * activation, which the first `await` would spend.
   */
  toggleCaption(): void {
    if (this.caption.isOpen) {
      this.caption.close();
      return;
    }
    this.caption.open(this.captionState());
  }

  /** Bring the sentence being read back into view and re-enable auto-scrolling. */
  returnToPosition(): void {
    this.suspension.resume();
    this.clearScrollTimer();
    this.setState({ ...this.state, scrolledAway: false });
    this.reveal(this.state.status?.index ?? 0, true);
  }

  dispose(): void {
    // `pagehide` and the close button both get here, and WXT calls `remove`
    // again when the context is invalidated. Tearing down twice is harmless but
    // pointless, and the second pass would act on state the first one already
    // released.
    if (this.disposed) return;
    this.disposed = true;

    // Stop playback before cleaning up: when the page navigates away, the
    // content script is torn down but the engine session may still be playing.
    // Send the stop command before disconnecting the port.
    if (this.port && this.state.status && this.state.status.phase !== 'idle') {
      this.tryPost({ type: 'stop' });
    }

    // The listeners go before the caption window does: closing it reports
    // `open: false` through `setCaptionOpen`, and a listener woken in the
    // middle of teardown would be handed a controller that is already dead.
    this.listeners.clear();
    this.caption.close();
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    this.pageListeners?.abort();
    this.pageListeners = null;
    this.trackScroller(null);
    this.clearScrollTimer();
    if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.dropPort();
    this.highlighter.dispose();
  }

  /** Send a command, reopening a port that turns out to be stale. */
  private post(command: EngineCommand): boolean {
    if (!this.port) this.connect();

    if (this.tryPost(command)) return true;

    if (this.contextGone()) {
      this.orphan();
      return false;
    }

    // A stale port is the one failure here that a new connection fixes, and the
    // command is worth keeping: it is whatever the reader just asked for, so
    // dropping it is indistinguishable from a bar that ignores clicks. That is
    // the whole symptom — no error, no effect, and nothing to retry by hand.
    console.warn('[SayLoud] the port was stale; reconnecting and resending');
    this.dropPort();
    this.connect();
    if (this.tryPost(command)) return true;
    this.scheduleReconnect();
    return false;
  }

  /**
   * Forget the current port, hanging up on it first.
   *
   * Worth doing even for a port that is already dead: the call may throw, and
   * the worker's own `onDisconnect` is what frees its side.
   */
  private dropPort(): void {
    const port = this.port;
    this.port = null;
    if (!port) return;
    try {
      port.disconnect();
    } catch {
      // Already gone with the worker.
    }
  }

  /** Send once, reporting whether the port took it. */
  private tryPost(command: EngineCommand): boolean {
    if (!this.port) return false;
    try {
      this.port.postMessage(command);
      return true;
    } catch {
      // Chrome throws on a port it has already torn down.
      return false;
    }
  }

  /**
   * Whether this content script's extension context is still alive.
   *
   * Reloading the extension — which `wxt dev` does on every save — turns every
   * content script already in a page into an orphan: the DOM it drew is still
   * there and its buttons still click, but `runtime.id` is gone and every call
   * into the extension throws. Nothing recovers from that but a page reload, so
   * it is checked before a retry rather than discovered after a few.
   */
  private contextGone(): boolean {
    try {
      const id: unknown = browser.runtime.id;
      return typeof id !== 'string';
    } catch {
      // Reading `runtime` itself throws once the context is gone.
      return true;
    }
  }

  /**
   * Report that the extension was reloaded under this page.
   *
   * Said once and never retried. A reader that keeps trying its dead port looks
   * exactly like one that ignores clicks, and that is the worst of the
   * available failures: the person clicking has no way to tell the two apart,
   * so they wait for something that is never coming.
   */
  private orphan(): void {
    if (this.state.error === 'orphaned') return;
    this.setState({ ...this.state, error: 'orphaned' });
  }

  private scheduleReconnect(): void {
    // Disposed comes first: a dead controller must not call into the extension
    // API at all, and "the context is gone" would otherwise be reported as a
    // fresh orphan on a page this reader has already left.
    if (this.disposed || this.reconnectTimer !== null) return;
    // An orphaned reader can never reach anything again, and a retry loop would
    // only hide that from the person waiting on it.
    if (this.contextGone()) {
      this.orphan();
      return;
    }
    if (this.reconnects >= MAX_RECONNECTS) return;

    this.reconnects += 1;
    // 250, 500, 1000, 2000, 4000 ms: quick while a restarted worker is likely
    // to answer, patient once it is not.
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, RECONNECT_DELAY_MS * 2 ** (this.reconnects - 1));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private onEvent(message: unknown): void {
    // A message already in flight when the reader was closed: the port is gone
    // and so is everything this would touch (highlight, caption, listeners).
    if (this.disposed) return;
    // A message from a worker of another version, or from anything else that
    // found the port: the reader only acts on the events it knows the shape of.
    if (!isEngineEvent(message)) return;

    switch (message.type) {
      case 'status':
        this.onStatus(message.status);
        return;
      case 'word':
        this.onWord(message.index, message.charStart, message.charEnd);
        return;
      case 'session-lost': {
        // The worker was recycled and could not rebuild the session. Nothing
        // else will fix this: `loaded` is still true, so the sentences would
        // never be sent again, and the reader would sit there pressing a play
        // button that has nothing to play.
        //
        // No status has ever arrived, though, means this is the reader's own
        // `load` crossing the answer on the way back — the engine is empty
        // because it has not read the document yet, not because it lost it.
        // Answering that with `resume` would stop the very reading it started.
        const index = this.state.status?.index;
        if (index === undefined) return;

        console.warn('[SayLoud] the worker lost the session; sending the document again');
        this.sendLoad(index, true);
        return;
      }
      default:
        return;
    }
  }

  private onStatus(status: EngineStatus): void {
    const error = errorFor(status);
    // A new sentence invalidates the previous word: the next `word` event
    // belongs to it, and a stale one would mark the wrong text in the caption.
    const word =
      this.state.word !== null && this.state.word.index !== status.index ? null : this.state.word;
    this.setState({
      ...this.state,
      status,
      error,
      // Only the service's own failures carry a message. A missing voice or an
      // unreadable page says everything it has to say in the hint itself, and
      // keeping the last provider's text around would put it under the wrong
      // heading.
      errorDetail: error === 'tts-error' ? (status.errorMessage ?? null) : null,
      word,
    });

    if (status.phase === 'idle' || status.phase === 'ended') {
      this.highlighter.clear();
      this.highlighted = -1;
      this.syncCaption();
      return;
    }

    // An errored session keeps its highlight so the reader can see where it
    // stopped, but a word highlight would be a lie.
    this.highlighter.clearWord();

    const changed = status.index !== this.highlighted;
    if (!changed && status.phase === 'error') {
      this.syncCaption();
      return;
    }

    const range = this.doc?.rangeForSentence(status.index) ?? null;
    // The page may have replaced the nodes we extracted (SPA navigation);
    // highlighting a detached range would silently do nothing anyway.
    this.highlighter.setSentence(range?.startContainer.isConnected ? range : null);
    this.highlighted = status.index;

    if (changed) this.reveal(status.index);

    this.syncCaption();
  }

  private onWord(index: number, charStart: number, charEnd: number): void {
    this.setState({ ...this.state, word: { index, charStart, charEnd } });

    const range = this.doc?.rangeForWord(index, charStart, charEnd) ?? null;
    this.highlighter.setWord(range?.startContainer.isConnected ? range : null);

    this.syncCaption();
  }

  /** What the caption window should be showing right now. */
  private captionState(): CaptionState {
    const status = this.state.status;
    const index = status?.index ?? 0;
    const total = status?.total ?? 0;
    const word = this.state.word;

    return {
      // The sentence list is the reader's own, so the text comes from there
      // rather than from the engine's status.
      text: this.doc?.getSentence(index)?.text ?? '',
      charStart: word ? word.charStart : -1,
      charEnd: word ? word.charEnd : -1,
      index,
      total,
      counter: this.t('caption.counter', { index: index + 1, total }),
    };
  }

  /** Redraw the caption window with the current state; a no-op when closed. */
  private syncCaption(): void {
    this.caption.update(this.captionState());
  }

  private setCaptionOpen(open: boolean): void {
    // The window's own `requestWindow()` promise settles after teardown too,
    // which is not a reason to redraw a reader that no longer exists.
    if (this.disposed) return;
    if (open === this.state.captionOpen) return;
    this.setState({ ...this.state, captionOpen: open });
  }

  /** Take a settings change: the language the window reads in, and auto-scrolling. */
  private applySettings(settings: Settings): void {
    // The constructor's `load()` answers long after the reader was built, and
    // the subscription can fire late enough to cross a teardown. Applying it
    // then would re-align the page and bind a `scroll` listener that nothing
    // ever removes.
    if (this.disposed) return;
    this.t = createTranslator(resolveLang(settings.uiLang, browserLanguages()));
    this.setAutoScroll(settings.autoScroll);

    // Redraw an open window so its own line follows the interface language.
    this.syncCaption();
  }

  /**
   * Follow a change to the auto-scroll preference.
   *
   * Turning it off also clears a suspension that was already showing: the
   * "you scrolled away" hint offers to bring the page back, and that offer
   * makes no sense while the page is deliberately left alone.
   */
  private setAutoScroll(enabled: boolean): void {
    if (enabled === this.autoScroll) return;
    this.autoScroll = enabled;

    this.suspension.resume();
    this.syncScrolledAway();

    // Turning it back on catches up at once instead of waiting for the next
    // sentence boundary, which may be a paragraph away.
    const status = this.state.status;
    if (enabled && status && status.phase !== 'idle' && status.phase !== 'ended') {
      this.reveal(status.index, true);
    }
  }

  /**
   * Scroll the sentence back into view when it has left its comfort band.
   *
   * The sentence's own rect decides where it is and how far to move — not its
   * parent element: a paragraph can be taller than the viewport, and centring it
   * would leave the sentence being read off screen. `force` is for the reader
   * asking to go back, which overrides both the band and the suspension.
   */
  private reveal(index: number, force = false): void {
    if (!force && !this.autoScroll) return;
    if (!force && this.suspension.active) return;

    const range = this.doc?.rangeForSentence(index) ?? null;
    if (!range?.startContainer.isConnected) return;

    const scroller = findScrollContainer(range.startContainer);
    this.trackScroller(scroller);
    const frame = scrollFrame(scroller);
    const delta = followDelta({
      top: sentenceRect(range).top,
      viewportTop: frame.top,
      viewportHeight: frame.height,
    });

    // Near the document's edges the anchor is unreachable, so the clamped
    // target can be where we already are: do not start a pointless animation.
    const max = Math.max(0, frame.scrollHeight - frame.height);
    const target = Math.min(max, Math.max(0, frame.scrollTop + delta));
    if (!force && Math.abs(target - frame.scrollTop) < 1) return;

    // Our own smooth scroll fires scroll events; announce it so they are not
    // mistaken for the reader scrolling away.
    this.suspension.noteProgrammatic();

    const behavior = scrollBehavior();
    if (scroller) scroller.scrollTo({ top: target, behavior });
    else window.scrollTo({ top: target, behavior });
  }

  private readonly onScroll = (): void => {
    // With auto-scrolling off, a manual scroll is not something to come back
    // from: there is no suspension to show and no hint to offer.
    if (!this.autoScroll) return;

    const frame = scrollFrame(this.scroller);
    const delta = Math.abs(frame.scrollTop - this.lastScrollTop);
    this.lastScrollTop = frame.scrollTop;
    // A reflow or a lazy image nudges the page a pixel or two. Only a real move
    // is worth suspending for — and our own animation is already ignored by the
    // programmatic window inside `noteScroll`.
    if (delta < SCROLL_NOISE_PX) return;

    this.suspension.noteScroll();
    this.noteScrolled();
  };

  /**
   * Follow the container the article lives in.
   *
   * A nested scroller's `scroll` events do not reach the window, so the page's
   * listener alone would never see the reader dragging it. The window listener
   * stays: the page can still scroll around the container.
   */
  private trackScroller(next: Element | null): void {
    if (next === this.scroller) return;
    this.scroller?.removeEventListener('scroll', this.onScroll);
    this.scroller = next;
    next?.addEventListener('scroll', this.onScroll, { passive: true });
    this.lastScrollTop = scrollFrame(next).scrollTop;
  }

  /** Record that the reader moved the page and start the settle timer. */
  private noteScrolled(): void {
    this.syncScrolledAway();

    this.clearScrollTimer();
    if (!this.suspension.active) return;
    // Let the hint clear itself once the suspension window has passed.
    this.scrollTimer = window.setTimeout(() => {
      this.scrollTimer = null;
      this.syncScrolledAway();
    }, SCROLL_PAUSE_MS + 50);
  }

  private readonly onWheel = (event: WheelEvent): void => {
    // Ctrl+wheel is zoom and a horizontal wheel is not a vertical scroll; nor
    // is a wheel inside the player, which belongs to its own list.
    if (event.ctrlKey || event.deltaY === 0) return;
    if (this.host && event.composedPath().includes(this.host)) return;
    this.noteUserScroll();
  };

  private readonly onTouchMove = (): void => {
    // `touchstart` is deliberately absent: tapping "read from here" would pause
    // auto-scrolling just before the seek it triggers.
    this.noteUserScroll();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || !SCROLL_KEYS.has(event.key)) return;
    const target = event.composedPath()[0];
    if (!(target instanceof Element)) return;
    if (target instanceof HTMLElement && target.isContentEditable) return;
    if (target.closest(INTERACTIVE)) return;
    this.noteUserScroll();
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    // Middle-click auto-scroll, or a click on the page's scrollbar. Overlay
    // scrollbars (the macOS default) leave no gutter to hit, which the scroll
    // event fallback covers.
    if (event.button === 1) {
      this.noteUserScroll();
      return;
    }
    const gutter = window.innerWidth - document.documentElement.clientWidth;
    if (gutter > 0 && event.clientX >= document.documentElement.clientWidth) {
      this.noteUserScroll();
    }
  };

  /**
   * A resize can move the sentence out of the band without changing the
   * sentence: the window got shorter, the mobile keyboard opened, the reader
   * zoomed. Re-align once the layout settles.
   */
  private readonly onResize = (): void => {
    if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = null;
      if (!this.autoScroll || this.suspension.active) return;
      const status = this.state.status;
      if (!status || status.phase === 'idle' || status.phase === 'ended') return;
      this.reveal(status.index, false);
    }, RESIZE_REALIGN_MS);
  };

  private readonly onScrollEnd = (): void => {
    // The browser says the page has settled: our animation is over, so a scroll
    // from here on is the reader's.
    this.suspension.clearProgrammatic();
  };

  private noteUserScroll(): void {
    if (!this.autoScroll) return;
    this.suspension.noteUserInput();
    this.noteScrolled();
  }

  private clearScrollTimer(): void {
    if (this.scrollTimer === null) return;
    window.clearTimeout(this.scrollTimer);
    this.scrollTimer = null;
  }

  private syncScrolledAway(): void {
    const scrolledAway = this.suspension.active;
    if (scrolledAway === this.state.scrolledAway) return;
    this.setState({ ...this.state, scrolledAway });
  }

  private readonly onClick = (event: MouseEvent): void => {
    const status = this.state.status;
    if (!this.doc || !status || status.phase === 'idle' || status.phase === 'error') return;

    const target = event.target;
    if (!(target instanceof Element)) return;
    // Clicks on the player itself are controls, not "read from here".
    if (this.host && event.composedPath().includes(this.host)) return;
    if (target.closest(INTERACTIVE)) return;

    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;

    const caret = caretFromPoint(event.clientX, event.clientY);
    if (!caret) return;

    const index = this.doc.sentenceAt(caret.node, caret.offset);
    if (index === null || index === status.index) return;
    this.post({ type: 'seek', index });
  };

  private setState(state: ReaderState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}

/** The engine's error, or `no-content` when there is nothing to read at all. */
function errorFor(status: EngineStatus): ReaderError | null {
  const error = status.error;
  if (error === undefined) return null;
  if (error === 'no-voice' || error === 'tts-error') return error;
  if (error === 'no-content') return 'no-content';
  // The provider name has nowhere to go at this tier, and does not need to:
  // the hint tells the user to pick a voice, not which service to pick it in.
  if (isVoiceSelectionError(error)) return 'no-voice-selected';
  return null;
}

interface CaretPositionLike {
  offsetNode: Node;
  offset: number;
}

/**
 * Where the pointer landed in the text.
 *
 * Chrome only has `caretPositionFromPoint` from version 128, so the older
 * WebKit-style `caretRangeFromPoint` stays as a fallback.
 */
function caretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  const target = document as unknown as {
    caretPositionFromPoint?: (x: number, y: number) => CaretPositionLike | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };

  const position = target.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };

  const range = target.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}
