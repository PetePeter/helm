/**
 * useHookLoginFolders — the renderer's mirror of per-login-folder hook state
 * (second Claude/Codex account). The real composable runs; only the preload IPC
 * boundary is faked, with the contract main honours: install/remove take the
 * provider plus an optional non-default folder, never a free path.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const config = vi.hoisted(() => ({
  hooksGetLoginFolders: vi.fn(),
  hooksInstall: vi.fn(),
  hooksUninstall: vi.fn(),
}));

vi.mock('../renderer/ipc/clients', () => ({ configClient: config }));

const folder = (over: Record<string, unknown>) => ({
  provider: 'claude',
  label: 'Claude Code',
  dir: 'C:\\Users\\u\\.claude',
  isDefault: true,
  installable: true,
  canInject: true,
  status: 'installed',
  configFile: 'C:\\Users\\u\\.claude\\settings.json',
  cliTypes: [],
  ...over,
});

const MAIN = folder({ cliTypes: [{ id: 'claude-main', label: 'Claude' }] });
const WORK = folder({
  dir: 'D:\\accounts\\work',
  isDefault: false,
  status: 'not-installed',
  cliTypes: [{ id: 'claude-work', label: 'Claude (work)' }, { id: 'claude-work-yolo', label: 'Claude (work, yolo)' }],
});

async function mountComposable() {
  vi.resetModules();
  const { useHookLoginFolders } = await import('../renderer/composables/useHookLoginFolders');
  return useHookLoginFolders();
}

describe('useHookLoginFolders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.hooksGetLoginFolders.mockResolvedValue({ success: true, folders: [MAIN, WORK] });
    config.hooksInstall.mockResolvedValue({ success: true, status: 'installed', written: true });
    config.hooksUninstall.mockResolvedValue({ success: true, changed: true });
  });

  it('keeps default folders apart from second-account folders', async () => {
    const hooks = await mountComposable();
    await hooks.refresh();

    expect(hooks.folders.value).toHaveLength(2);
    expect(hooks.accountFolders.value.map(f => f.dir)).toEqual(['D:\\accounts\\work']);
  });

  it('answers per CLI type which folder it logs in under, so a tool row can offer Install hooks', async () => {
    const hooks = await mountComposable();
    await hooks.refresh();

    expect(hooks.folderOfCliType('claude-work-yolo')?.dir).toBe('D:\\accounts\\work');
    expect(hooks.folderOfCliType('claude-main')?.isDefault).toBe(true);
    expect(hooks.folderOfCliType('ghost')).toBeUndefined();
    expect(hooks.needsHooks(hooks.folderOfCliType('claude-work-yolo')!)).toBe(true);
    expect(hooks.needsHooks(hooks.folderOfCliType('claude-main')!)).toBe(false);
  });

  it('installs a second-account folder by passing that folder, then re-reads state', async () => {
    const hooks = await mountComposable();
    await hooks.refresh();

    config.hooksGetLoginFolders.mockResolvedValue({ success: true, folders: [MAIN, { ...WORK, status: 'installed' }] });
    await hooks.install(hooks.accountFolders.value[0]);

    expect(config.hooksInstall).toHaveBeenCalledWith('claude', 'D:\\accounts\\work');
    expect(hooks.accountFolders.value[0].status).toBe('installed');
    expect(hooks.error.value).toBe('');
  });

  it('installs a default folder without naming it — main resolves the provider default', async () => {
    const hooks = await mountComposable();
    await hooks.refresh();

    await hooks.install(hooks.folders.value[0]);

    expect(config.hooksInstall).toHaveBeenCalledWith('claude', undefined);
  });

  it('surfaces a refused install (sandbox, non-admin, unknown folder) and still refreshes', async () => {
    config.hooksInstall.mockResolvedValue({ success: false, error: 'Admin only' });
    const hooks = await mountComposable();
    await hooks.refresh();

    await hooks.install(hooks.accountFolders.value[0]);

    expect(hooks.error.value).toBe('Admin only');
    expect(config.hooksGetLoginFolders).toHaveBeenCalledTimes(2);
    expect(hooks.busyDir.value).toBeNull();
  });

  it('removes hooks from one folder', async () => {
    const hooks = await mountComposable();
    await hooks.refresh();

    await hooks.remove(hooks.accountFolders.value[0]);

    expect(config.hooksUninstall).toHaveBeenCalledWith('claude', 'D:\\accounts\\work');
  });

  it('reports a failed read instead of throwing, and leaves the last known folders in place', async () => {
    const hooks = await mountComposable();
    await hooks.refresh();
    config.hooksGetLoginFolders.mockRejectedValue(new Error('ipc down'));

    await hooks.refresh();

    expect(hooks.error.value).toContain('ipc down');
    expect(hooks.folders.value).toHaveLength(2);
  });

  it('never offers Install for a folder Helm cannot resolve (relative path)', async () => {
    config.hooksGetLoginFolders.mockResolvedValue({
      success: true,
      folders: [folder({ dir: 'rel/work', isDefault: false, installable: false, status: 'not-installed', cliTypes: [{ id: 'rel', label: 'Rel' }] })],
    });
    const hooks = await mountComposable();
    await hooks.refresh();

    expect(hooks.needsHooks(hooks.folderOfCliType('rel')!)).toBe(false);
  });
});
