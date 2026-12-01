/**
 * Keyboard behaviour shared by the extension's tab lists.
 *
 * A `role="tablist"` promises a specific keyboard model: one Tab stop on the
 * selected tab, the arrow keys moving inside the list, and Home/End jumping to
 * the ends. Neither the side panel nor the PDF sidebar's tab list could rely on
 * the browser for that — they are made of ordinary buttons — so both use this
 * hook rather than each growing a slightly different copy of the same loop.
 *
 * The lists in this codebase are horizontal, so Up/Down are left alone for
 * whatever the page uses them for.
 */

/** What the hook needs to know about the list it is driving. */
export interface TabListOptions {
  /** Index of the selected tab. */
  selected: number;
  /** Select the tab at `index` (0-based). */
  select: (index: number) => void;
}

/** The attributes and handler a tab list applies to its markup. */
export interface TabListNavigation {
  /** `0` on the selected tab and `-1` on the rest: one stop for the group. */
  tabIndex: (index: number) => 0 | -1;
  /** Put this on the `role="tablist"` element, not on each tab. */
  onKeyDown: (event: KeyboardEvent) => void;
}

export function useTabList({ selected, select }: TabListOptions): TabListNavigation {
  return {
    tabIndex(index) {
      return index === selected ? 0 : -1;
    },

    onKeyDown(event) {
      const handled = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
      if (!handled.includes(event.key)) return;

      // The focused tab, which is normally the selected one. Reading it from
      // the DOM keeps this right even when focus was moved by a click before
      // the next render landed.
      const tabs = Array.from(
        (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')
      );
      if (tabs.length === 0) return;

      const focused = tabs.indexOf(document.activeElement as HTMLElement);
      const from = focused === -1 ? selected : focused;

      let next: number;
      switch (event.key) {
        case 'ArrowRight':
          next = (from + 1) % tabs.length;
          break;
        case 'ArrowLeft':
          next = (from - 1 + tabs.length) % tabs.length;
          break;
        case 'Home':
          next = 0;
          break;
        default:
          next = tabs.length - 1;
          break;
      }

      // Arrow keys and Home/End otherwise scroll the page, which would move
      // the list out from under the focus ring.
      event.preventDefault();
      select(next);
      tabs[next]?.focus();
    },
  };
}
