/**
 * useUpdateCheck — the auto/manual gate on the launch check and the
 * always-answer contract of "Check now". The IPC client is faked at the
 * preload boundary; toasts are the real singleton.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const update = vi.hoisted(() => ({
  updateGetMode: vi.fn(),
  updateCheck: vi.fn(),
  updateInstall: vi.fn(),
}));

vi.mock('../renderer/ipc/clients', () => ({
  updateClient: update,
  eventsClient: { onUpdateProgress: () => () => {} },
}));

import { checkForAppUpdate, resetUpdateStateForTesting } from '../renderer/composables/useUpdateCheck';
import { useToast } from '../renderer/composables/useToast';

const NEWER = {
  packaged: true,
  current: '3.11.1',
  update: { version: '3.12.0', releaseUrl: '', installerUrl: 'https://github.com/PetePeter/helm/releases/download/v3.12.0/x.exe' },
};

function offerToast() {
  return useToast().toasts.find(t => t.key === 'helm-update');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetUpdateStateForTesting();
  const { toasts, removeToast } = useToast();
  [...toasts].forEach(t => removeToast(t.id));
});

afterEach(() => vi.useRealTimers());

describe('launch toast', () => {
  it('installs by version when clicked — main, not the renderer, resolves the installer', async () => {
    update.updateGetMode.mockResolvedValue('auto');
    update.updateCheck.mockResolvedValue(NEWER);
    update.updateInstall.mockResolvedValue({ success: true });
    checkForAppUpdate();
    await vi.runAllTimersAsync();
    offerToast()!.onClick!();
    await vi.runAllTimersAsync();
    expect(update.updateInstall).toHaveBeenCalledTimes(1);
    expect(update.updateInstall).toHaveBeenCalledWith('3.12.0');
  });
});
