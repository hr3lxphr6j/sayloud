/**
 * How the content script takes the reader off the page.
 *
 * WXT removes the shadow host when the reader closes, but it knows nothing
 * about the tree inside it: without an unmount, every closed reader leaves
 * Preact's effects, the panel's settings subscription and the extracted
 * document alive for as long as the page is. `pagehide` has the mirror problem
 * — a handler that only removes itself when it fires, so a reader closed by its
 * own button keeps one on a page it no longer owns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import contentScript from '~/entrypoints/reader.content';

/** Runs when the panel unmounts; nothing else here can see an unmount. */
const { cleanup } = vi.hoisted(() => ({ cleanup: vi.fn() }));

/** The controller the content script builds, and the only method it must reach. */
const { dispose } = vi.hoisted(() => ({ dispose: vi.fn() }));

interface MountOptions {
  onMount: (
    container: HTMLElement,
    shadow: ShadowRoot,
    host: HTMLElement
  ) => (() => void) | undefined;
  onRemove?: (mounted: (() => void) | undefined) => void;
}

/** The slice of WXT's shadow-root UI the entrypoint touches. */
interface FakeUi {
  mount: () => void;
  remove: () => void;
}

/** What the fake `createShadowRootUi` produced for this test. */
const built = vi.hoisted(() => ({
  ui: null as FakeUi | null,
  container: null as HTMLElement | null,
  host: null as HTMLElement | null,
}));

vi.mock('~/entrypoints/reader.content/ReaderPanel', async () => {
  const { createElement } = await import('preact');
  // A layout effect, not an effect: Preact defers `useEffect` to the next
  // frame, and what this file asserts is that an unmount happens at all — not
  // that a frame went by first.
  const { useLayoutEffect } = await import('preact/hooks');
  return {
    ReaderPanel: () => {
      useLayoutEffect(() => cleanup, []);
      return createElement('div', { class: 'panel' });
    },
  };
});

vi.mock('~/entrypoints/reader.content/ReaderController', () => ({
  ReaderController: class {
    connect(): void {}
    dispose = dispose;
  },
}));

// The real one resolves an anchor, a custom element and a stylesheet; none of
// that is what this file is about, and `remove` is modelled on WXT's own.
vi.mock('wxt/utils/content-script-ui/shadow-root', () => ({
  createShadowRootUi: async (_ctx: unknown, options: MountOptions) => {
    const host = document.createElement('div');
    const container = document.createElement('div');
    document.body.append(host);

    let mounted: (() => void) | undefined;
    const ui: FakeUi = {
      mount: () => {
        mounted = options.onMount(container, {} as ShadowRoot, host);
      },
      remove: () => {
        options.onRemove?.(mounted);
        host.remove();
        while (container.lastChild) container.removeChild(container.lastChild);
        mounted = undefined;
      },
    };

    built.ui = ui;
    built.container = container;
    built.host = host;
    return ui;
  },
}));

describe('reader content script', () => {
  beforeEach(() => {
    cleanup.mockClear();
    dispose.mockClear();
  });

  afterEach(() => {
    built.host?.remove();
  });

  it('unmounts the panel and drops the pagehide handler when the reader closes', async () => {
    await contentScript.main?.({} as never);

    const container = built.container as HTMLElement;
    expect(container.querySelector('.panel')).not.toBeNull();
    expect(cleanup).not.toHaveBeenCalled();

    built.ui?.remove();

    // Removing the host leaves the tree mounted; this is the leak.
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);

    // A closed reader keeps no `pagehide` handler: `{ once: true }` only
    // removes one that has already fired.
    window.dispatchEvent(new Event('pagehide'));
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('tears down on pagehide as well as on the close button', async () => {
    await contentScript.main?.({} as never);

    window.dispatchEvent(new Event('pagehide'));

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);

    // WXT's own `remove` runs later (context invalidation, or the reader's
    // button). There is nothing left to unmount, so the tree must not be torn
    // down twice; `dispose` guards its own repeat, which the controller's own
    // suite covers.
    built.ui?.remove();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
