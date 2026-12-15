/**
 * The services a sandbox must NOT run by default. Real handlers / composition;
 * only Electron's ipcMain surface and the network edge are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handlers = new Map<string, Function>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => { handlers.set(channel, handler); }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel); }),
  },
  app: { isPackaged: true, getVersion: () => '9.9.9', getPath: () => tmpdir(), quit: vi.fn() },
  net: { fetch: vi.fn() },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ConfigLoader } from '../../src/config/loader.js';
import { UserProfileStore } from '../../src/config/user-profile-store.js';
import { ProfileRuntimeComposition } from '../../src/electron/profile-runtime-composition.js';
import { setupConfigHandlers } from '../../src/electron/ipc/config-handlers.js';
import { UPDATES_DISABLED_MESSAGE, setupUpdateHandlers } from '../../src/electron/ipc/update-handlers.js';
import { PtyManager } from '../../src/session/pty-manager.js';
import { getProfilePersistencePaths } from '../../src/session/persistence-paths.js';
import { saveScheduledTasks } from '../../src/session/scheduled-task-persistence.js';
import { getProfileConfigDir } from '../../src/utils/app-paths.js';
import { SANDBOX_SERVICES, activateSandbox, deactivateSandbox, isServiceAllowed } from '../../src/utils/sandbox-state.js';
import { SANDBOX_HOOKS_MESSAGE, resolveSandboxContext } from '../../src/utils/sandbox.js';
import type { ScheduledTask } from '../../src/types/scheduled-task.js';

let root: string;

function startSandbox(extraArgs: string[] = []) {
  const context = resolveSandboxContext({
    argv: ['electron', '.', `--sandbox=${join(root, 'box')}`, ...extraArgs],
    env: {},
    realAppDataBase: join(root, 'real-appdata'),
  })!;
  activateSandbox(context);
  return context;
}

beforeEach(() => {
  handlers.clear();
  root = mkdtempSync(join(tmpdir(), 'helm-sandbox-services-'));
});
afterEach(() => {
  deactivateSandbox();
  vi.clearAllTimers();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('service gate', () => {
  it('every service runs outside a sandbox', () => {
    for (const service of SANDBOX_SERVICES) expect(isServiceAllowed(service), service).toBe(true);
  });

  it('inside one, exactly the re-enabled services run — a service added later is covered automatically', () => {
    startSandbox(['--sandbox-enable=fleet,mqtt']);
    for (const service of SANDBOX_SERVICES) {
      expect(isServiceAllowed(service), service).toBe(service === 'fleet' || service === 'mqtt');
    }
  });

  it('the names the tests and the gates use are real services (a typo here would make a gate test vacuous)', () => {
    expect([...SANDBOX_SERVICES].sort()).toEqual(['comfyui', 'fleet', 'mobile-lan', 'mqtt', 'scheduler', 'updater', 'voice']);
  });
});

describe('scheduler', () => {
  function setupDueTask() {
    const appData = join(root, 'appdata');
    const globalConfigDir = join(appData, 'Helm', 'config');
    const profileDir = getProfileConfigDir('1', appData);
    mkdirSync(globalConfigDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
    writeFileSync(join(profileDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    const scheduledTime = new Date(Date.now() + 60_000);
    const task: ScheduledTask = {
      id: 'due-task', title: 'Due', planIds: [], initialPrompt: 'run', cliType: 'test', scheduledTime,
      nextRunAt: scheduledTime, dirPath: 'X:\\elsewhere', scheduleKind: 'once', mode: 'direct',
      targetSessionId: 'frozen-session', onFrozen: 'quickCompact', status: 'pending', createdAt: Date.now(),
    };
    saveScheduledTasks([task], getProfilePersistencePaths(profileDir).scheduledTasksFile);
    const profiles = new UserProfileStore(globalConfigDir);
    const configLoader = new ConfigLoader({ userProfileId: '1', profileConfigDir: profileDir, globalConfigDir });
    const ptyManager = new PtyManager();
    ptyManager.has = () => true;
    const composition = new ProfileRuntimeComposition({ configLoader, userProfileStore: profiles, ptyManager });
    const runtime = composition.registry.getRequiredRuntime('1');
    runtime.sessionManager.addSession({ id: 'frozen-session', name: 'F', cliType: 'test', processId: 2, workingDir: 'X:\\elsewhere', frozen: true });
    const fired: string[] = [];
    composition.bindQuickCompactHandler('1', async id => { fired.push(id); });
    return { composition, runtime, fired };
  }

  it('does not fire scheduled tasks in a sandbox', async () => {
    vi.useFakeTimers();
    startSandbox();
    const { composition, runtime, fired } = setupDueTask();
    try {
      composition.startScheduledTasks();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fired).toEqual([]);
      // The manager was never started: it neither loaded nor armed the due task.
      expect(runtime.scheduledTaskManager.listTasks()).toEqual([]);
    } finally {
      composition.dispose();
    }
  });

  it('fires them again when the sandbox re-enables the scheduler (and in a normal launch)', async () => {
    vi.useFakeTimers();
    startSandbox(['--sandbox-enable=scheduler']);
    const { composition, fired } = setupDueTask();
    try {
      composition.startScheduledTasks();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fired).toEqual(['frozen-session']);
    } finally {
      composition.dispose();
    }
  });
});

describe('auto-updater', () => {
  const tempDir = () => join(root, 'updates');
  const modeStore = { getUpdateCheckMode: () => 'auto' as const, setUpdateCheckMode: vi.fn() };

  it('never reaches the network, downloads, spawns an installer, or quits', async () => {
    const fetchFn = vi.fn();
    const spawnFn = vi.fn();
    const quit = vi.fn();
    setupUpdateHandlers({ tempDir: tempDir(), modeStore, disabled: true, fetchFn, spawnFn, quit });

    expect(await handlers.get('update:check')!()).toEqual({ packaged: false, current: '9.9.9', update: null, unavailable: UPDATES_DISABLED_MESSAGE });
    expect(await handlers.get('update:listReleases')!({}, { force: true })).toMatchObject({ releases: [], defaultVersion: null });
    expect(await handlers.get('update:install')!({}, '9.9.10')).toEqual({ success: false, error: UPDATES_DISABLED_MESSAGE });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(existsSync(tempDir())).toBe(false);
  });
});

describe('global CLI hook files', () => {
  it('refuses to install or remove hooks in a sandbox and writes nothing under the home dir', async () => {
    startSandbox();
    const home = join(root, 'home');
    mkdirSync(home);
    const hookDeps = { homeDir: () => home, shimPath: join(home, 'shim.py'), runCommand: async () => ({ code: 0 }) };
    setupConfigHandlers(
      { getCliTypes: () => [], getCliTypeEntry: () => undefined } as never,
      undefined, undefined, undefined, undefined, hookDeps as never, undefined, undefined,
      { isAdmin: () => true, requireAdmin: () => {} } as never,
    );

    for (const provider of ['claude', 'codex', 'copilot']) {
      expect(await handlers.get('hooks:install')!({}, provider)).toEqual({ success: false, error: SANDBOX_HOOKS_MESSAGE });
      expect(await handlers.get('hooks:uninstall')!({}, provider)).toEqual({ success: false, error: SANDBOX_HOOKS_MESSAGE });
    }
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(existsSync(join(home, '.copilot'))).toBe(false);

    const status = await handlers.get('hooks:getStatus')!();
    expect(status.success).toBe(true);
    expect(status.sandboxNote).toMatch(/Sandbox:/);
  });
});
