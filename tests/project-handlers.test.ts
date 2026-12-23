import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, Function>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => { handlers.set(channel, handler); }),
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setupProjectHandlers } from '../src/electron/ipc/project-handlers.js';

describe('project:removeDir', () => {
  beforeEach(() => {
    handlers.clear();
  });

  it('removes an alternate folder that no longer exists on disk', () => {
    const projectStore = {
      onChanged: vi.fn(),
      removeDirectory: vi.fn(),
      save: vi.fn(),
    };
    setupProjectHandlers(projectStore as any);

    const result = handlers.get('project:removeDir')!({}, 'project-1', 'X:\\coding\\removed-folder');

    expect(result).toEqual({ success: true });
    expect(projectStore.removeDirectory).toHaveBeenCalledWith('project-1', 'X:\\coding\\removed-folder');
    expect(projectStore.save).toHaveBeenCalledOnce();
  });
});

describe('project:pruneMissingDirs', () => {
  it('removes only missing alternate folders and persists them away', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { ProjectStore } = await import('../src/session/project-store.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-prune-ipc-'));
    try {
      const file = path.join(tmp, 'projects.json');
      const [main, alive, dead] = ['main', 'alive', 'dead'].map(n => path.join(tmp, n));
      for (const d of [main, alive]) fs.mkdirSync(d);
      const store = new ProjectStore(file);
      const id = store.resolveForPath(main).id;
      store.addDirectory(id, alive);
      store.addDirectory(id, dead);
      handlers.clear();
      setupProjectHandlers(store);

      const result = handlers.get('project:pruneMissingDirs')!({}, id);

      expect(result.success).toBe(true);
      expect(result.removed).toHaveLength(1);
      expect(new ProjectStore(file).getById(id)?.alternatePaths).toHaveLength(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
