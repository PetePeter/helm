/**
 * U1: the user creates a factory and starts its factory manager from the app. The real factory IPC
 * handlers over the real control service; only electron's ipcMain is a stand-in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setupFactoryHandlers } from '../../src/electron/ipc/factory-handlers.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.setConfig({ testTimeout: 60_000 });
beforeEach(() => { handlers.clear(); });

function wire(h: ReturnType<typeof makeFactoryHarness>) {
  setupFactoryHandlers({
    factoryManager: h.factories,
    roleManager: h.roles,
    sessionManager: h.sessionManager as never,
    getService: () => h.service,
  });
  return (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);
}

describe('creating a factory from the app', () => {
  it('starts the factory manager inside the new factory through the same path as session_create', async () => {
    const h = makeFactoryHarness();
    const invoke = wire(h);
    const factory = await invoke('factory:create', { projectId: h.project.id, name: 'Alpha', targetBranch: 'main' }) as { id: string };

    const created = await invoke('session:create-with-role', {
      cliType: 'claude-code', dirPath: h.workDir, roleId: 'factory-manager', factoryId: factory.id, initialPrompt: 'Ship it',
    }) as { id: string };

    expect(h.sessions.get(created.id)).toMatchObject({ factoryId: factory.id, factoryRoleId: 'factory-manager' });
  });
});
