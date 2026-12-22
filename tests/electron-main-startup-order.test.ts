import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempDirs: string[] = [];

afterEach(() => {
  vi.doUnmock('electron');
  vi.resetModules();
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('Electron main startup module order', () => {
  it('queues an existing crash report while evaluating main.ts', async () => {
    const appDataDir = mkdtempSync(join(tmpdir(), 'helm-main-crash-order-'));
    tempDirs.push(appDataDir);
    const neverReady = new Promise<void>(() => undefined);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    vi.doMock('electron', () => ({
      app: {
        commandLine: { appendSwitch: vi.fn() },
        getPath: vi.fn((name: string) => name === 'appData' ? appDataDir : join(appDataDir, name)),
        setPath: vi.fn(),
        setName: vi.fn(),
        setAppLogsPath: vi.fn(),
        setAppUserModelId: vi.fn(),
        requestSingleInstanceLock: vi.fn(() => true),
        whenReady: vi.fn(() => neverReady),
        on: vi.fn(),
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
      crashReporter: {
        start: vi.fn(),
        getLastCrashReport: vi.fn(() => ({ date: 'previous-crash' })),
      },
      dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
      protocol: { registerSchemesAsPrivileged: vi.fn() },
    }));

    await expect(import('../src/electron/main.js')).resolves.toBeDefined();

    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Previous native crash report'));
  });
});
