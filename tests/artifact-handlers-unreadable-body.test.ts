/**
 * A version body that cannot be read comes back empty from its accessor (a
 * property read cannot throw). Anything that exports or opens it must notice,
 * not write an empty file as if it were the artifact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handlers = new Map<string, Function>();
const mockShellOpenPath = vi.fn();
const mockShowSaveDialog = vi.fn();

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: Function) => { handlers.set(channel, handler); }) },
  shell: { openPath: (...args: unknown[]) => mockShellOpenPath(...args) },
  dialog: { showSaveDialog: (...args: unknown[]) => mockShowSaveDialog(...args), showOpenDialog: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let root: string;
vi.mock('../src/utils/app-paths.js', () => ({ getTempDir: () => root }));

import { setupArtifactHandlers } from '../src/electron/ipc/artifact-handlers.js';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { lazyVersion } from '../src/session/artifact-lazy-version.js';
import type { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';

function setup(bodyPath: string) {
  handlers.clear();
  const manager = new ArtifactManager();
  manager.importAll({ s1: [{
    id: 'a1', sessionId: 's1', title: 'Report', kind: 'markdown', createdAt: 1, updatedAt: 1,
    versions: [lazyVersion(1, 1, bodyPath)],
  }] });
  setupArtifactHandlers(manager, {} as ArtifactAttachmentManager, undefined, '/app');
  return manager;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-unreadable-body-'));
  vi.clearAllMocks();
  mockShellOpenPath.mockResolvedValue('');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('artifact export and open-externally with an unreadable body', () => {
  it('export writes nothing, then exports the real content once it can be read', async () => {
    const body = join(root, 'v1.md');
    setup(body); // the file does not exist yet: unreadable
    const target = join(root, 'out.md');
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: target });

    expect(await handlers.get('artifact:export')!({}, 'a1')).toBeNull();
    expect(existsSync(target)).toBe(false); // no empty file at the user's chosen path
    expect(mockShowSaveDialog).not.toHaveBeenCalled(); // and no dialog for something that cannot be saved

    writeFileSync(body, 'the real report');
    expect(await handlers.get('artifact:export')!({}, 'a1')).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe('the real report');
  });

  it('open-externally reports the problem instead of opening an empty file', async () => {
    const body = join(root, 'v1.md');
    setup(body);

    const failed = await handlers.get('artifact:openExternal')!({}, 'a1');
    expect(failed.success).toBe(false);
    expect(failed.error).toMatch(/cannot be read/);
    expect(mockShellOpenPath).not.toHaveBeenCalled();

    writeFileSync(body, 'the real report');
    const opened = await handlers.get('artifact:openExternal')!({}, 'a1');
    expect(opened.success).toBe(true);
    expect(readFileSync(opened.path, 'utf8')).toBe('the real report');
  });
});
