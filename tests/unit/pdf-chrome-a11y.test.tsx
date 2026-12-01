/**
 * The PDF viewer's toolbar, where it says things out loud.
 *
 * The reading-order hint is one sentence with three copies on screen: the
 * button's accessible name, a visually hidden paragraph kept for assertions,
 * and the hover/focus tooltip. Only the first belongs in the accessibility
 * tree — a screen reader that reads all three says the same sentence three
 * times.
 */
import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { Chrome, type ChromeState } from '~/entrypoints/pdf-viewer/chrome-ui';
import { SettingsStore } from '~/lib/settings-store';

/** A `storage.local` area with the defaults in it, for the language lookup. */
function emptyArea() {
  return {
    async get() {
      return {};
    },
    async set() {
      return undefined;
    },
  };
}

const NOOP = () => undefined;

const HINT = 'Reading follows the PDF text order. Multi-column pages may be read out of order.';

function renderChrome(notice: ChromeState['notice'] = 'pick') {
  const state: ChromeState = {
    notice,
    zoom: 1,
    password: null,
    open: false,
    page: 1,
    total: 0,
    sidebar: true,
    search: { open: false, query: '', active: -1, total: 0, loading: false },
  };

  return render(
    <Chrome
      settings={new SettingsStore(emptyArea())}
      state={state}
      api={null}
      onZoom={NOOP}
      onFitWidth={NOOP}
      onPick={NOOP}
      onPassword={NOOP}
      onPage={NOOP}
      onOpenSearch={NOOP}
      onSearchQuery={NOOP}
      onSearchNext={NOOP}
      onSearchPrevious={NOOP}
      onSearchClose={NOOP}
      onToggleSidebar={NOOP}
      onDownload={NOOP}
    />
  );
}

describe('the reading-order hint', () => {
  it('names the info button once, and hides its copies from screen readers', () => {
    const view = renderChrome();

    // The button is the one thing that is announced.
    expect(screen.getByRole('button', { name: HINT })).toBeTruthy();

    const hidden = view.container.querySelector('.pdf-order-hint');
    // Still in the DOM, because the e2e test asserts on its text, but not a
    // second reading.
    expect(hidden?.textContent).toBe(HINT);
    expect(hidden?.getAttribute('aria-hidden')).toBe('true');

    const tooltip = view.container.querySelector('.pdf-info-tooltip');
    expect(tooltip?.textContent).toBe(HINT);
    // Visual duplicate of the name; role="tooltip" would put it in the tree.
    expect(tooltip?.getAttribute('aria-hidden')).toBe('true');
  });

  it('leaves the file picker reachable from the keyboard', () => {
    const view = renderChrome('pick');

    const input = view.container.querySelector<HTMLInputElement>('.pdf-pick input');
    // The CSS hides it visually only (`.sr-only` geometry, not `display:
    // none`), so it keeps its place in the tab order; what this test can see
    // is that nothing in the markup takes it out of the tree as well.
    expect(input).not.toBeNull();
    expect(input?.getAttribute('type')).toBe('file');
    expect(input?.hasAttribute('hidden')).toBe(false);
    expect(input?.getAttribute('aria-hidden')).toBeNull();
    expect(input?.getAttribute('tabindex')).toBeNull();
  });
});
