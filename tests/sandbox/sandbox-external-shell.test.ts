/**
 * system:runInExternalShell runs MCP setup snippets that re-register Helm in the user's REAL global CLI configs.
 * The renderer hides the button in a sandbox, but the renderer is not the boundary: main refuses too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handlers = new Map<string, Function>();
const spawnCalls: unknown[][] = [];

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: Function) => { handlers.set(channel, handler); }) },
  app: { getVersion: () => '0.0.0', isPackaged: false, getAppPath: () => '.' },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: class {},
}));
vi.mock('../../src/utils/logger.js', () => ({
  logDir: tmpdir(),
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn((...args: unknown[]) => { spawnCalls.push(args); return { unref: () => {} }; }),
}));

import { setupSystemHandlers } from '../../src/electron/ipc/system-handlers.js';
import { activateSandbox, deactivateSandbox } from '../../src/utils/sandbox-state.js';
import { SANDBOX_EXTERNAL_SHELL_MESSAGE, resolveSandboxContext } from '../../src/utils/sandbox.js';

const SETUP = 'claude mcp add --transport http helm http://127.0.0.1:47683/mcp';
let root: string;

beforeEach(() => {
  handlers.clear();
  spawnCalls.length = 0;
  root = mkdtempSync(join(tmpdir(), 'helm-sandbox-extshell-'));
  setupSystemHandlers(join(root, 'dist-electron'));
});
afterEach(() => {
  deactivateSandbox();
  rmSync(root, { recursive: true, force: true });
});

describe('system:runInExternalShell', () => {
  it('is refused in the main process in a sandbox, and nothing is spawned or written', async () => {
    activateSandbox(resolveSandboxContext({
      argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: join(root, 'real'),
    })!);

    const result = await handlers.get('system:runInExternalShell')!({}, SETUP);

    expect(result).toEqual({ success: false, error: SANDBOX_EXTERNAL_SHELL_MESSAGE });
    expect(spawnCalls).toEqual([]);
  });

  it('still runs a legitimate setup snippet in the real instance (Windows)', async () => {
    if (process.platform !== 'win32') return;
    const result = await handlers.get('system:runInExternalShell')!({}, SETUP);
    expect(result).toEqual({ success: true });
    expect(spawnCalls).toHaveLength(1);
  });
});
