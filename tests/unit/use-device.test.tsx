/**
 * The machine probe, as the panel asks for it.
 *
 * Probing asks the GPU for an adapter, which is not free. The preference is a
 * stored setting the panel re-renders on, so a probe per preference would mean
 * a new adapter request every time the user touches any other row.
 */
import { render, screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { type ModelAdmin, useDevice } from '~/entrypoints/sidepanel/use-models';
import type { DevicePreference } from '~/lib/models/device';

function Probe({ models, preference }: { models: ModelAdmin; preference: DevicePreference }) {
  const device = useDevice(models, preference);
  return <span data-testid="device">{device?.device ?? 'pending'}</span>;
}

describe('useDevice', () => {
  it('probes once while the preference changes', async () => {
    const probe = vi.fn(async () => ({ caps: { webgpu: true }, adapterName: 'apple metal-3' }));
    const models = { probe } as unknown as ModelAdmin;

    const view = render(<Probe models={models} preference="auto" />);
    await waitFor(() => expect(screen.getByTestId('device').textContent).toBe('webgpu'));

    view.rerender(<Probe models={models} preference="wasm" />);

    await waitFor(() => expect(screen.getByTestId('device').textContent).toBe('wasm'));
    // The answer did not change; only which device this machine resolves it to.
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('probes a different manager on its own', async () => {
    const first = vi.fn(async () => ({ caps: { webgpu: true } }));
    const second = vi.fn(async () => ({ caps: { webgpu: false } }));
    // Stable objects: the hook's dependency is the manager, and a fresh one on
    // every render would be a different question each time.
    const firstModels = { probe: first } as unknown as ModelAdmin;
    const secondModels = { probe: second } as unknown as ModelAdmin;

    const view = render(<Probe models={firstModels} preference="auto" />);
    await waitFor(() => expect(screen.getByTestId('device').textContent).toBe('webgpu'));

    view.rerender(<Probe models={secondModels} preference="auto" />);
    await waitFor(() => expect(screen.getByTestId('device').textContent).toBe('wasm'));

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
