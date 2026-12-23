/** A pause or resume reaches the phones of the profile it happened in, whichever profiles come and go. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigLoader } from '../src/config/loader.js';
import { UserProfileStore } from '../src/config/user-profile-store.js';
import { ActiveProfileRuntimeView } from '../src/electron/active-profile-runtime.js';
import { ProfileIpcController } from '../src/electron/ipc/profile-handlers.js';
import { ProfileRuntimeComposition } from '../src/electron/profile-runtime-composition.js';
import { WindowManager } from '../src/electron/window-manager.js';
import { MobileDeviceStore } from '../src/mobile/mobile-device-store.js';
import { MobileFactoryNotifier } from '../src/mobile/mobile-factory-notifier.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { getProfileConfigDir } from '../src/utils/app-paths.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

let root: string;
let composition: ProfileRuntimeComposition;
let notifier: MobileFactoryNotifier;
let controller: ProfileIpcController;
let told: string[];
let failAdd: boolean;
let added: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-factory-notifier-'));
  const globalConfigDir = join(root, 'Helm', 'config');
  const profileConfigDir = getProfileConfigDir('1', root);
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(profileConfigDir, { recursive: true });
  writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
  const profileStore = new UserProfileStore(globalConfigDir);
  composition = new ProfileRuntimeComposition({
    configLoader: new ConfigLoader({ userProfileId: '1', profileConfigDir, globalConfigDir }),
    userProfileStore: profileStore,
    ptyManager: new PtyManager(),
  });
  told = [];
  added = [];
  failAdd = false;
  notifier = new MobileFactoryNotifier(id => { told.push(id); });
  for (const runtime of composition.registry.all()) notifier.add(runtime);
  controller = new ProfileIpcController({
    profileStore, composition,
    runtimeView: new ActiveProfileRuntimeView(composition.getRequiredRuntime('1')),
    devices: new MobileDeviceStore(),
    windowManager: new WindowManager(),
    onProfileAdded: id => {
      added.push(id);
      notifier.add(composition.getRequiredRuntime(id));
      if (failAdd) throw new Error('add failed');
    },
    onProfileRemoved: id => notifier.remove(id),
  });
});

afterEach(() => {
  notifier.dispose();
  composition.dispose();
  rmSync(root, { recursive: true, force: true });
});

/** The factory manager of a profile, holding one factory whose switch can be flipped. */
function factoryOf(profileId: string) {
  const runtime = composition.getRequiredRuntime(profileId);
  const project = runtime.projectStore.createProject(join(root, `project-${profileId}`), 'Toycalc');
  const factory = runtime.factoryManager.create({ projectId: project.id, name: 'Toycalc', targetBranch: 'main' });
  return { manager: runtime.factoryManager, id: factory.id };
}

describe('MobileFactoryNotifier', () => {
  it('tells only of a real flip, and binds a runtime once however often it is added', () => {
    const { manager, id } = factoryOf('1');
    notifier.add(composition.getRequiredRuntime('1'));
    manager.setPaused(id, true);
    manager.setPaused(id, true);
    manager.update(id, { name: 'Renamed' });
    expect(told).toEqual(['1']);
    manager.setPaused(id, false);
    expect(told).toEqual(['1', '1']);
  });

  it('covers a profile added while Helm runs, before and after a switch to it, each under its own id', async () => {
    const child = controller.createProfile('Child');
    const own = factoryOf(child.id);
    const admin = factoryOf('1');
    own.manager.setPaused(own.id, true);
    expect(told).toEqual([child.id]);

    expect(await controller.switchProfile(child.id)).toEqual({ ok: true });
    own.manager.setPaused(own.id, false);
    admin.manager.setPaused(admin.id, true);
    expect(told).toEqual([child.id, child.id, '1']);
  });

  it('lets go of a removed profile, of one whose creation was rolled back, and of all at quit', () => {
    const child = controller.createProfile('Child');
    const removed = composition.getRequiredRuntime(child.id).factoryManager;
    expect(removed.listenerCount('paused')).toBe(1);
    expect(controller.deleteProfile(child.id)).toMatchObject({ ok: true });
    expect(removed.listenerCount('paused')).toBe(0);

    failAdd = true;
    let rolledBack: typeof removed | undefined;
    const add = notifier.add.bind(notifier);
    notifier.add = runtime => { rolledBack = runtime.factoryManager as typeof removed; add(runtime); };
    expect(() => controller.createProfile('Broken')).toThrow('add failed');
    expect(added).toHaveLength(2);
    expect(rolledBack?.listenerCount('paused')).toBe(0);

    notifier.dispose();
    expect(composition.getRequiredRuntime('1').factoryManager.listenerCount('paused')).toBe(0);
  });

  it('keeps a pause working when the phone cannot be told', () => {
    const { manager, id } = factoryOf('1');
    notifier.dispose();
    notifier = new MobileFactoryNotifier(() => { throw new Error('link gone'); });
    notifier.add(composition.getRequiredRuntime('1'));
    expect(manager.setPaused(id, true).paused).toBe(true);
  });
});
