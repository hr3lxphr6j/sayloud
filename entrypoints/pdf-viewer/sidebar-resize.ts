/**
 * Dragging the sidebar's handle.
 *
 * The pointer events are bound to the handle itself, not to `window`: the
 * handle captures the pointer on press, so every move and the release are
 * delivered to it until the drag ends. That is what makes the drag survive the
 * cursor leaving the 4 px strip — and, more importantly, what makes it clean up
 * after itself. The viewer hides the whole sidebar with the toolbar's toggle, so
 * an unmount in the middle of a drag is a real case; window listeners left
 * behind would keep resizing a sidebar that is no longer on screen, and the
 * body's cursor would stay `col-resize` until the page was reloaded.
 *
 * The cursor and the disabled text selection are `document.body` styles rather
 * than the handle's own because they have to apply to the whole page while the
 * drag lasts — the pointer is over the pages, not over the handle. They are set
 * and restored by an effect, so the same cleanup runs whether the drag ends
 * normally, loses its capture, or the component goes away mid-drag.
 */

import { useEffect, useRef, useState } from 'preact/hooks';

/** The narrowest the sidebar may be dragged, in pixels. */
export const SIDEBAR_MIN_WIDTH = 140;

/** The widest the sidebar may be dragged, in pixels. */
export const SIDEBAR_MAX_WIDTH = 360;

/** What the sidebar opens at, before anyone drags it. */
export const SIDEBAR_DEFAULT_WIDTH = 180;

/** How far one arrow key moves the handle, in pixels. */
const KEYBOARD_STEP = 10;

/** Keep a dragged width inside the bounds the thumbnails are laid out for. */
export function clampSidebarWidth(width: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, width));
}

/** The width to render at, and the handlers that change it. */
export interface SidebarResize {
  width: number;
  /** Press on the handle: start a drag and capture the pointer. */
  onPointerDown(event: PointerEvent): void;
  /** The pointer moved while captured. */
  onPointerMove(event: PointerEvent): void;
  /** The button was released, or the capture was taken away. */
  onPointerUp(event: PointerEvent): void;
  /**
   * Move the handle with the arrow keys.
   *
   * A separator is a control: the same widths a drag can reach have to be
   * reachable without a pointer.
   */
  onKeyDown(event: KeyboardEvent): void;
}

/** Where the drag started: the pointer's x and the width at the time. */
interface DragOrigin {
  x: number;
  width: number;
}

/** A draggable sidebar width, for as long as the caller is mounted. */
export function useSidebarResize(initialWidth = SIDEBAR_DEFAULT_WIDTH): SidebarResize {
  const [width, setWidth] = useState(initialWidth);
  const [dragging, setDragging] = useState(false);
  const origin = useRef<DragOrigin | null>(null);

  // While a drag is in progress the whole page shows the resize cursor and
  // refuses to select text. Restoring the *previous* values rather than '' keeps
  // whatever the page had set — and the cleanup runs on unmount too, which is
  // the case this effect exists for.
  useEffect(() => {
    if (!dragging) return;
    const body = document.body;
    const cursor = body.style.cursor;
    const userSelect = body.style.userSelect;
    body.style.cursor = 'col-resize';
    body.style.userSelect = 'none';
    return () => {
      body.style.cursor = cursor;
      body.style.userSelect = userSelect;
    };
  }, [dragging]);

  return {
    width,
    onPointerDown(event) {
      // A middle or right click is not a drag; a pen or a finger has no button.
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      const handle = event.currentTarget as Element | null;
      handle?.setPointerCapture?.(event.pointerId);
      origin.current = { x: event.clientX, width };
      setDragging(true);
    },
    onPointerMove(event) {
      const start = origin.current;
      if (!start) return;
      setWidth(clampSidebarWidth(start.width + event.clientX - start.x));
    },
    onPointerUp(event) {
      if (!origin.current) return;
      origin.current = null;
      setDragging(false);
      const handle = event.currentTarget as Element | null;
      if (handle?.hasPointerCapture?.(event.pointerId)) {
        handle.releasePointerCapture(event.pointerId);
      }
    },
    onKeyDown(event) {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      // Otherwise the arrow key scrolls the page underneath the sidebar.
      event.preventDefault();
      const delta = event.key === 'ArrowRight' ? KEYBOARD_STEP : -KEYBOARD_STEP;
      setWidth((current) => clampSidebarWidth(current + delta));
    },
  };
}
