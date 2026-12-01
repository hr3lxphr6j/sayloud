/**
 * Dragging the PDF sidebar's handle.
 *
 * The bug this covers is the one that is invisible while the drag is in
 * progress: the handle's listeners and the body's cursor live on after the
 * sidebar is unmounted, which happens whenever the toolbar's toggle hides it.
 * What is observable — and asserted here — is that the body is put back the way
 * it was, whether the drag ends with a release or with the sidebar going away.
 */
import { fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clampSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useSidebarResize,
} from '~/entrypoints/pdf-viewer/sidebar-resize';

/** A stand-in for `PdfSidebar`'s handle, wired to the hook under test. */
function Handle() {
  const resize = useSidebarResize();
  return (
    <hr
      data-testid="handle"
      data-width={resize.width}
      onPointerDown={resize.onPointerDown}
      onPointerMove={resize.onPointerMove}
      onPointerUp={resize.onPointerUp}
      onLostPointerCapture={resize.onPointerUp}
    />
  );
}

function width(handle: HTMLElement): number {
  return Number(handle.dataset.width);
}

afterEach(() => {
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
});

describe('clampSidebarWidth', () => {
  it('keeps the width inside the bounds the thumbnails are laid out for', () => {
    expect(clampSidebarWidth(200)).toBe(200);
    expect(clampSidebarWidth(1)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(10_000)).toBe(SIDEBAR_MAX_WIDTH);
  });
});

describe('useSidebarResize', () => {
  it('starts at the sidebar default', () => {
    const { getByTestId } = render(<Handle />);
    expect(width(getByTestId('handle'))).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it('follows the pointer while the button is held', () => {
    const { getByTestId } = render(<Handle />);
    const handle = getByTestId('handle');

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 140, pointerId: 1 });

    expect(width(handle)).toBe(SIDEBAR_DEFAULT_WIDTH + 40);
  });

  it('stops following the pointer once the button is released', () => {
    const { getByTestId } = render(<Handle />);
    const handle = getByTestId('handle');

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 140, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 300, pointerId: 1 });

    expect(width(handle)).toBe(SIDEBAR_DEFAULT_WIDTH + 40);
  });

  it('clamps a drag that goes beyond either bound', () => {
    const { getByTestId } = render(<Handle />);
    const handle = getByTestId('handle');

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 10_000, pointerId: 1 });
    expect(width(handle)).toBe(SIDEBAR_MAX_WIDTH);

    fireEvent.pointerMove(handle, { clientX: -10_000, pointerId: 1 });
    expect(width(handle)).toBe(SIDEBAR_MIN_WIDTH);
  });

  it('shows the resize cursor and disables selection while dragging', () => {
    const { getByTestId } = render(<Handle />);
    const handle = getByTestId('handle');

    expect(document.body.style.cursor).toBe('');
    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');

    fireEvent.pointerUp(handle, { clientX: 100, pointerId: 1 });
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });

  it('restores the body when the sidebar is unmounted mid-drag', () => {
    // Hiding the sidebar with the toolbar's toggle is this case: the pointer
    // is still down, the component goes away, and nothing else would ever
    // clear the cursor or the selection lock.
    const { getByTestId, unmount } = render(<Handle />);
    const handle = getByTestId('handle');

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    expect(document.body.style.cursor).toBe('col-resize');

    unmount();

    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });
});
