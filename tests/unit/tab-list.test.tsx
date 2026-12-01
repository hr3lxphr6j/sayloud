/**
 * The shared tab-list keyboard contract.
 *
 * Both tab lists in the extension — the side panel's tabs and the PDF
 * sidebar's — are one Tab stop with the arrow keys moving inside them. The
 * pieces that are easy to get wrong are the wrap at either end and focus
 * following selection; both are asserted here rather than once per caller.
 */
import { fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { describe, expect, it, vi } from 'vitest';
import { useTabList } from '~/entrypoints/sidepanel/ui/tab-list';

const LABELS = ['Reading', 'Settings', 'Models'];

function Harness({ onSelect = () => {} }: { onSelect?: (index: number) => void }) {
  const [selected, setSelected] = useState(0);
  const tabs = useTabList({
    selected,
    select: (index) => {
      setSelected(index);
      onSelect(index);
    },
  });

  return (
    <div role="tablist" aria-label="Sections" onKeyDown={tabs.onKeyDown}>
      {LABELS.map((label, index) => (
        <button
          key={label}
          type="button"
          role="tab"
          aria-selected={selected === index}
          tabIndex={tabs.tabIndex(index)}
          onClick={() => setSelected(index)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function tabs(): HTMLElement[] {
  return screen.getAllByRole('tab');
}

describe('useTabList', () => {
  it('is one tab stop, on the selected tab', () => {
    render(<Harness />);

    expect(tabs().map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
  });

  it('moves right and left, wrapping at both ends', () => {
    render(<Harness />);
    const [reading, settings, models] = tabs() as [HTMLElement, HTMLElement, HTMLElement];

    fireEvent.keyDown(reading, { key: 'ArrowRight' });
    expect(settings.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(settings);
    expect(settings.getAttribute('tabindex')).toBe('0');

    fireEvent.keyDown(settings, { key: 'ArrowRight' });
    expect(models.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(models, { key: 'ArrowRight' });
    expect(reading.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(reading);

    fireEvent.keyDown(reading, { key: 'ArrowLeft' });
    expect(models.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(models);
  });

  it('jumps to the first and last tab with Home and End', () => {
    render(<Harness />);
    const [reading, , models] = tabs() as [HTMLElement, HTMLElement, HTMLElement];

    fireEvent.keyDown(reading, { key: 'End' });
    expect(models.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(models);

    fireEvent.keyDown(models, { key: 'Home' });
    expect(reading.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(reading);
  });

  it('leaves other keys to the browser', () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);

    fireEvent.keyDown(tabs()[0] as HTMLElement, { key: 'a' });
    fireEvent.keyDown(tabs()[0] as HTMLElement, { key: 'Tab' });

    expect(onSelect).not.toHaveBeenCalled();
  });
});
