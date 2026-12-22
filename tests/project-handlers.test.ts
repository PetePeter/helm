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

describe('project:delete with retired plan context data', () => {
  it('leaves both retired context files byte-for-byte unchanged through startup, save, import and delete', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { ConfigLoader } = await import('../src/config/loader.js');
    const { createProfileRuntime } = await import('../src/electron/profile-runtime-factory.js');
    const { PtyManager } = await import('../src/session/pty-manager.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-retired-plan-context-'));
    const configDir = path.join(root, 'profile');
    const globalConfigDir = path.join(root, 'global');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(globalConfigDir, { recursive: true });
    fs.writeFileSync(path.join(globalConfigDir, 'settings.yaml'), '{}\n');
    fs.writeFileSync(path.join(configDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    const contextFile = path.join(configDir, 'plan-contexts.json');
    const bindingFile = path.join(configDir, 'plan-context-bindings.json');
    const contextBytes = Buffer.from('{"contexts":[{"kind":"context","id":"retired-context","future":"keep"}]}\r\n');
    const bindingBytes = Buffer.from('{"bindings":[{"contextId":"retired-context","targetType":"plan","targetId":"retired-plan","createdAt":1,"future":"keep"}]}\r\n');
    fs.writeFileSync(contextFile, contextBytes);
    fs.writeFileSync(bindingFile, bindingBytes);

    const configLoader = new ConfigLoader({ userProfileId: 'test-profile', profileConfigDir: configDir, globalConfigDir });
    const runtime = createProfileRuntime({ userProfileId: 'test-profile', configDir, configLoader, ptyManager: new PtyManager() });
    try {
      const project = runtime.projectStore.createProject(path.join(root, 'workspace'), 'Fixture');
      runtime.projectStore.save();
      runtime.planManager.create(project.canonicalPath, 'Saved plan', '');
      runtime.planManager.importItem({
        id: 'imported-plan', dirPath: project.canonicalPath, title: 'Imported plan', description: '',
        status: 'ready', createdAt: 1, updatedAt: 1,
      }, []);

      (setupProjectHandlers as unknown as (...args: unknown[]) => void)(runtime.projectStore, runtime.planManager);
      const result = await handlers.get('project:delete')!({}, project.id);

      expect(result).toMatchObject({ success: true, plansDeleted: 2 });
      expect(fs.readFileSync(contextFile)).toEqual(contextBytes);
      expect(fs.readFileSync(bindingFile)).toEqual(bindingBytes);
    } finally {
      runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
