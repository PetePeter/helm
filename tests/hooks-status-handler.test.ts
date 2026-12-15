/**
 * hooks:* IPC handlers — the pane's provider-keyed surface.
 *
 * The rows come from the canonical HOOK_PROVIDERS list, NOT from cli-types
 * config: exactly three providers, regardless of what CLI types the user has.
 * One interpreter probe per call, shared across every row's status read and
 * snippet build (not one per row). Install/uninstall are keyed by provider.
 * Mirrors the config-fleet-handlers ipcMain harness: real handler, fake
 * loader, real hookDeps against a throwaway HOME.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handleCalls = new Map<string, Function>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => { handleCalls.set(channel, handler); }),
    removeHandler: vi.fn((channel: string) => { handleCalls.delete(channel); }),
  },
  dialog: {},
  BrowserWindow: { getFocusedWindow: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
}));

vi.mock('../src/utils/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { setupConfigHandlers } = await import('../src/electron/ipc/config-handlers.js');
const testAdminGuard = { isAdmin: () => true, requireAdmin: () => {} };

function getHandler(channel: string): Function {
  const handler = handleCalls.get(channel);
  if (!handler) throw new Error(`No handler for "${channel}"`);
  return handler;
}

/** A loader whose CLI types are irrelevant — rows must NOT come from here. */
function fakeConfigLoader() {
  return {
    getCliTypes: () => ['custom-uuid-a', 'custom-uuid-b'],
    getCliTypeEntry: (key: string) => ({ name: key, displayName: key }),
  } as any;
}

describe('hooks:getStatus', () => {
  let home: string;
  let probeCalls: number;

  beforeEach(() => {
    handleCalls.clear();
    home = mkdtempSync(join(tmpdir(), 'helm-hooks-status-'));
    probeCalls = 0;
    const hookDeps = {
      homeDir: () => home,
      shimPath: join(home, 'hooks', 'helm-hook-shim.py'),
      runCommand: async () => {
        probeCalls++;
        return { code: 0 };
      },
    };
    setupConfigHandlers(fakeConfigLoader(), undefined, undefined, undefined, undefined,
      hookDeps as any, undefined, undefined, testAdminGuard);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('lists exactly the three canonical providers regardless of configured CLI types', async () => {
    const res = await getHandler('hooks:getStatus')();

    expect(res.success).toBe(true);
    expect(res.items.map((item: any) => item.provider)).toEqual(['claude', 'codex', 'copilot']);
    expect(probeCalls).toBe(1);
    for (const item of res.items) {
      expect(item.status).toBe('not-installed');
      expect(item.label).toBeTruthy();
      expect(item.configPath).toMatch(/^~[\\/]/);
      expect(item.snippet).toContain('helm-hook-shim.py');
    }
    // The copy-ready code is shaped per provider, same as install writes it.
    expect(res.items[0].snippet).toContain('"matcher": "*"');
  });
});

describe('hooks:install / hooks:uninstall (by provider)', () => {
  let home: string;

  beforeEach(() => {
    handleCalls.clear();
    home = mkdtempSync(join(tmpdir(), 'helm-hooks-inst-'));
    const hookDeps = {
      homeDir: () => home,
      shimPath: join(home, 'hooks', 'helm-hook-shim.py'),
      runCommand: async (command: string) => (command === 'python' ? { code: 0 } : { code: 1 }),
    };
    setupConfigHandlers(fakeConfigLoader(), undefined, undefined, undefined, undefined,
      hookDeps as any, undefined, undefined, testAdminGuard);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('installs the Claude block into the real config file when asked by provider', async () => {
    const res = await getHandler('hooks:install')({}, 'claude');

    expect(res.success).toBe(true);
    expect(res.status).toBe('installed');
    const settings = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
    expect(Object.keys(settings.hooks)).toContain('StopFailure');
  });

  it('uninstalls by provider and rejects an unknown provider', async () => {
    await getHandler('hooks:install')({}, 'codex');
    const removed = await getHandler('hooks:uninstall')({}, 'codex');
    expect(removed.success).toBe(true);
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true); // user file kept, emptied

    const unknown = await getHandler('hooks:install')({}, 'ghost');
    expect(unknown.success).toBe(false);
  });
});

describe('hooks login folders (second Claude/Codex account)', () => {
  let home: string;
  let work: string;
  let side: string;

  /** Two Claude tools sharing one account folder, one on the default folder, one Codex on its own CODEX_HOME. */
  function loaderWithAccounts() {
    const entries: Record<string, any> = {
      'claude-main': { displayName: 'Claude', provider: 'claude' },
      'claude-work': { displayName: 'Claude (work)', provider: 'claude', env: [{ name: 'CLAUDE_CONFIG_DIR', value: work }] },
      'claude-work-yolo': { displayName: 'Claude (work, yolo)', provider: 'claude', env: [{ name: 'CLAUDE_CONFIG_DIR', value: work }] },
      'codex-side': { displayName: 'Codex (side)', provider: 'codex', env: [{ name: 'CODEX_HOME', value: side }] },
      shell: { displayName: 'cmd', provider: null },
    };
    return {
      getCliTypes: () => Object.keys(entries),
      getCliTypeEntry: (key: string) => entries[key] ?? null,
      getCliTypeLabel: (key: string) => entries[key]?.displayName ?? key,
    } as any;
  }

  beforeEach(() => {
    // A Helm-spawned test run may itself sit under a second account's folder.
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    vi.stubEnv('CODEX_HOME', '');
    handleCalls.clear();
    home = mkdtempSync(join(tmpdir(), 'helm-hooks-folders-'));
    work = join(home, 'accounts', 'work');
    side = join(home, 'accounts', 'side');
    const hookDeps = {
      homeDir: () => home,
      shimPath: join(home, 'hooks', 'helm-hook-shim.py'),
      runCommand: async (command: string) => (command === 'python' ? { code: 0 } : { code: 1 }),
    };
    setupConfigHandlers(loaderWithAccounts(), undefined, undefined, undefined, undefined,
      hookDeps as any, undefined, undefined, testAdminGuard);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('lists each folder once with the CLI types that share it and a per-folder status', async () => {
    await getHandler('hooks:install')({}, 'claude');

    const res = await getHandler('hooks:getLoginFolders')();

    expect(res.success).toBe(true);
    const summary = res.folders.map((f: any) => [f.provider, f.dir, f.isDefault, f.status, f.cliTypes.map((t: any) => t.id)]);
    expect(summary).toEqual([
      ['claude', join(home, '.claude'), true, 'installed', ['claude-main']],
      ['claude', work, false, 'not-installed', ['claude-work', 'claude-work-yolo']],
      ['codex', join(home, '.codex'), true, 'not-installed', []],
      ['codex', side, false, 'not-installed', ['codex-side']],
      ['copilot', join(home, '.copilot'), true, 'not-installed', []],
    ]);
    expect(res.folders[1].configFile).toBe(join(work, 'settings.json'));
    expect(res.folders[1].cliTypes[0]).toEqual({ id: 'claude-work', label: 'Claude (work)' });
  });

  it('installs into one account folder and reports it installed, leaving the default folder bare', async () => {
    const installed = await getHandler('hooks:install')({}, 'claude', work);

    expect(installed).toMatchObject({ success: true, status: 'installed', written: true });
    expect(existsSync(join(work, 'settings.json'))).toBe(true);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    const folders = (await getHandler('hooks:getLoginFolders')()).folders;
    expect(folders.find((f: any) => f.dir === work).status).toBe('installed');
    expect(folders.find((f: any) => f.provider === 'claude' && f.isDefault).status).toBe('not-installed');
  });

  it('refuses a folder no CLI type uses — the channel is not a write-anywhere primitive', async () => {
    const elsewhere = join(home, 'somewhere-else');

    const install = await getHandler('hooks:install')({}, 'claude', elsewhere);
    const uninstall = await getHandler('hooks:uninstall')({}, 'claude', elsewhere);

    expect(install.success).toBe(false);
    expect(uninstall.success).toBe(false);
    expect(existsSync(elsewhere)).toBe(false);
  });

  it('refuses a folder of another provider even when a CLI type uses it', async () => {
    const res = await getHandler('hooks:install')({}, 'claude', side);

    expect(res.success).toBe(false);
    expect(existsSync(side)).toBe(false);
  });

  it('uninstalls one folder without disturbing the default', async () => {
    await getHandler('hooks:install')({}, 'claude');
    await getHandler('hooks:install')({}, 'claude', work);

    const removed = await getHandler('hooks:uninstall')({}, 'claude', work);

    expect(removed).toMatchObject({ success: true, changed: true });
    const folders = (await getHandler('hooks:getLoginFolders')()).folders;
    expect(folders.find((f: any) => f.dir === work).status).toBe('not-installed');
    expect(folders.find((f: any) => f.provider === 'claude' && f.isDefault).status).toBe('installed');
  });
});
