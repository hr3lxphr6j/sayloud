/**
 * The password prompt on the PDF viewer.
 *
 * A document can ask three times (`MAX_PASSWORD_ATTEMPTS`), and the card is
 * remounted between attempts so the refused password is not left in the field.
 * The remount is what this test is about: the second rejection used to arrive
 * with the same key as the first, so the card stayed mounted and the reader had
 * to clear the wrong password by hand before typing the next one.
 */
import { fireEvent, render } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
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

/** Everything on the toolbar that is not interesting here, left at rest. */
const IDLE: Omit<ChromeState, 'password'> = {
  notice: 'pick',
  zoom: 1,
  open: false,
  page: 1,
  total: 0,
  sidebar: true,
  search: { open: false, query: '', active: -1, total: 0, loading: false },
};

const NOOP = () => undefined;

describe('the password prompt', () => {
  function setup() {
    const settings = new SettingsStore(emptyArea());
    const onPassword = vi.fn();

    const element = (password: ChromeState['password']) => (
      <Chrome
        settings={settings}
        state={{ ...IDLE, password }}
        api={null}
        onZoom={NOOP}
        onFitWidth={NOOP}
        onPick={NOOP}
        onPassword={onPassword}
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

    const view = render(element({ wrong: false, attempt: 0 }));
    const field = (): HTMLInputElement => {
      const input = view.container.querySelector<HTMLInputElement>('.pdf-password input');
      if (!input) throw new Error('the password card is not on screen');
      return input;
    };
    return { view, element, field, onPassword };
  }

  it('clears the field after the first rejection', () => {
    const { view, element, field } = setup();

    fireEvent.input(field(), { target: { value: 'hunter2' } });
    expect(field().value).toBe('hunter2');

    view.rerender(element({ wrong: true, attempt: 1 }));
    expect(field().value).toBe('');
  });

  it('clears the field after the second rejection too', () => {
    const { view, element, field } = setup();

    fireEvent.input(field(), { target: { value: 'hunter2' } });
    view.rerender(element({ wrong: true, attempt: 1 }));

    fireEvent.input(field(), { target: { value: 'second guess' } });
    expect(field().value).toBe('second guess');

    view.rerender(element({ wrong: true, attempt: 2 }));
    expect(field().value).toBe('');
  });

  it('says the last answer was wrong, and reports what was typed', () => {
    const { view, element, field, onPassword } = setup();

    view.rerender(element({ wrong: true, attempt: 1 }));
    expect(view.container.querySelector('.pdf-password p[role=alert]')).not.toBeNull();

    fireEvent.input(field(), { target: { value: 'hunter2' } });
    fireEvent.submit(field().closest('form') as HTMLFormElement);
    expect(onPassword).toHaveBeenCalledWith('hunter2');
  });
});
