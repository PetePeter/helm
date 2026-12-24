/**
 * Factory mode follows Helm's user profiles. Real ProfileRuntimes (each with its own config dir, role
 * manager, factory manager and session table), the real MCP router, the real active-profile view and
 * the real factory IPC handlers; only electron's ipcMain and the windows are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ConfigLoader } from '../../src/config/loader.js';
import { UserProfileStore } from '../../src/config/user-profile-store.js';
import { ActiveProfileRuntimeView } from '../../src/electron/active-profile-runtime.js';
import { setupFactoryHandlers } from '../../src/electron/ipc/factory-handlers.js';
import { ProfileRuntimeComposition } from '../../src/electron/profile-runtime-composition.js';
import { MobileDeviceStore } from '../../src/mobile/mobile-device-store.js';
import { mobileAuthContext } from '../../src/mobile/mobile-identity.js';
import { ProfileMcpRouter } from '../../src/mcp/profile-mcp-router.js';
import { PtyManager } from '../../src/session/pty-manager.js';
import { buildFactoryStatus } from '../../src/session/factory-status.js';
import { getProfileConfigDir } from '../../src/utils/app-paths.js';
import type { ProfileRuntime } from '../../src/session/profile-runtime.js';
import { makeFactoryHarness } from './factory-harness.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { handlers.clear(); });

function twoProfiles() {
  const appData = mkdtempSync(join(tmpdir(), 'helm-factory-profiles-'));
  roots.push(appData);
  const globalConfigDir = join(appData, 'Helm', 'config');
  const profileOneDir = getProfileConfigDir('1', appData);
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(profileOneDir, { recursive: true });
  writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
  const configLoader = new ConfigLoader({ userProfileId: '1', profileConfigDir: profileOneDir, globalConfigDir });
  const profileStore = new UserProfileStore(globalConfigDir);
  const composition = new ProfileRuntimeComposition({ configLoader, userProfileStore: profileStore, ptyManager: new PtyManager() });
  const kids = composition.createProfile('Kids');
  const one = composition.getRequiredRuntime('1');
  const two = composition.getRequiredRuntime(kids.id);
  const project = (runtime: ProfileRuntime, name: string) => {
    const dir = join(appData, name);
    mkdirSync(dir, { recursive: true });
    return runtime.projectStore.resolveForPath(dir);
  };
  return { appData, composition, one, two, kidsId: kids.id, project };
}

describe('storage and configuration are per profile', () => {
  it('keeps a factory created in one profile out of the other, on disk and in memory', () => {
    const { one, two, project } = twoProfiles();
    const created = one.factoryManager.create({ projectId: project(one, 'proj-a').id, name: 'Alpha', targetBranch: 'main' });

    expect(one.factoryManager.list().map(f => f.id)).toEqual([created.id]);
    expect(two.factoryManager.list()).toEqual([]);
    expect(() => two.factoryManager.update(created.id, { name: 'Hijacked' })).toThrow(/Factory not found/);
    expect(() => two.factoryManager.delete(created.id)).toThrow(/Factory not found/);
    expect(one.paths.factoriesFile).not.toBe(two.paths.factoriesFile);
    expect(existsSync(one.paths.factoriesFile)).toBe(true);
    expect(readFileSync(one.paths.factoriesFile, 'utf8')).toContain('Alpha');
    expect(existsSync(two.paths.factoriesFile) ? readFileSync(two.paths.factoriesFile, 'utf8') : '').not.toContain('Alpha');
  });

  it('will not make a factory of profile A on a project of profile B', () => {
    const { one, two, project } = twoProfiles();
    const foreign = project(two, 'proj-b');
    expect(() => one.factoryManager.create({ projectId: foreign.id, name: 'Nope', targetBranch: 'main' })).toThrow(/Project not found/);
  });

  it('keeps role definitions per profile: a role set in one is not in the other', () => {
    const { one, two } = twoProfiles();
    one.roleManager.set({ id: 'tester', name: 'Tester', write: 'none', canSpawn: false, skills: [], brief: 'x' });
    expect(one.roleManager.get('tester')).not.toBeNull();
    expect(two.roleManager.get('tester')).toBeNull();
    expect(one.paths.rolesFile).not.toBe(two.paths.rolesFile);
  });

  it('counts only a profile\'s own sessions toward its factory (delete rule)', () => {
    const { one, two, project } = twoProfiles();
    const created = one.factoryManager.create({ projectId: project(one, 'proj-a').id, name: 'Alpha', targetBranch: 'main' });
    two.sessionManager.addSession({ id: 'kid-session', name: 'k', cliType: 'x', processId: 1, factoryId: created.id } as never);
    expect(() => one.factoryManager.delete(created.id)).not.toThrow();
  });
});

describe('the factory tools reach the caller\'s own profile', () => {
  it('routes a session to its owner, and a phone to the profile it is bound to', () => {
    const { composition, one, two, kidsId } = twoProfiles();
    one.sessionManager.addSession({ id: 'adult-session', name: 'a', cliType: 'x', processId: 1 } as never);
    two.sessionManager.addSession({ id: 'kid-session', name: 'k', cliType: 'x', processId: 1 } as never);
    const devices = new MobileDeviceStore();
    const phone = devices.add({ name: 'Kid phone', machineId: 'm-kid', pskRef: 's', allow: [], userProfileId: kidsId });
    const router = new ProfileMcpRouter(composition, devices);

    expect(router.runtimeForCaller({ sessionId: 'adult-session' }).userProfileId).toBe('1');
    expect(router.runtimeForCaller({ sessionId: 'kid-session' }).userProfileId).toBe(kidsId);
    expect(router.runtimeForCaller(mobileAuthContext(phone.id)).userProfileId).toBe(kidsId);
    // A factory tool call therefore runs against that runtime's FactoryManager, and no other.
    expect(router.runtimeForCaller({ sessionId: 'kid-session' }).factoryManager).toBe(two.factoryManager);
    expect(router.runtimeForCaller({ sessionId: 'kid-session' }).factoryManager).not.toBe(one.factoryManager);
  });
});

describe('factory:changed follows the desktop\'s active profile', () => {
  function wire(view: ActiveProfileRuntimeView, windowsBefore: unknown[] = []) {
    const sent: Array<{ factories: string[] }> = [];
    const window = { isDestroyed: () => false, webContents: { send: (_channel: string, status: { factories: Array<{ name: string }> }) => { sent.push({ factories: status.factories.map(f => f.name) }); } } };
    const runtime = view.runtime;
    setupFactoryHandlers({
      factoryManager: runtime.factoryManager,
      roleManager: runtime.roleManager,
      sessionManager: runtime.sessionManager,
      getService: () => ({
        factoryStatus: () => buildFactoryStatus({
          factories: runtime.factoryManager.list(),
          sessions: runtime.sessionManager.getAllSessions(),
          roleWrite: () => 'none', repoDir: () => undefined, startablePlans: () => [], planOf: () => null,
        }),
        roleEnforcementTable: async () => ({}),
        factoryAttach: () => ({ ok: true as const, sessionId: '', factoryId: '' }),
      }),
      windowManager: { getAllWindows: () => [...windowsBefore, window] } as never,
      onActiveProfileChanged: listener => { view.onSelect(listener); },
    });
    return sent;
  }
  const settle = () => vi.advanceTimersByTimeAsync(400);

  it('pushes only the active profile\'s changes, and re-pushes the new profile\'s tree on a switch', async () => {
    vi.useFakeTimers();
    try {
      const { one, two, project } = twoProfiles();
      const view = new ActiveProfileRuntimeView(one);
      const sent = wire(view);

      // Another profile's factory appears: the desktop is on profile 1 and hears nothing.
      two.factoryManager.create({ projectId: project(two, 'proj-b').id, name: 'Kids factory', targetBranch: 'main' });
      await settle();
      expect(sent).toEqual([]);

      one.factoryManager.create({ projectId: project(one, 'proj-a').id, name: 'Alpha', targetBranch: 'main' });
      await settle();
      expect(sent).toEqual([{ factories: ['Alpha'] }]);

      // A member of another profile's factory changes: still nothing for this desktop.
      two.sessionManager.addSession({ id: 'kid-m', name: 'm', cliType: 'x', processId: 1, factoryId: two.factoryManager.list()[0].id } as never);
      await settle();
      expect(sent).toHaveLength(1);

      // The user switches profile: the pane is told the new profile's tree at once, and then follows it.
      view.select(two);
      await settle();
      expect(sent.at(-1)).toEqual({ factories: ['Kids factory'] });
      const afterSwitch = sent.length;
      one.factoryManager.create({ projectId: project(one, 'proj-a2').id, name: 'Beta', targetBranch: 'main' });
      await settle();
      expect(sent).toHaveLength(afterSwitch);
      two.factoryManager.update(two.factoryManager.list()[0].id, { name: 'Kids renamed' });
      await settle();
      expect(sent.at(-1)).toEqual({ factories: ['Kids renamed'] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a window that cannot be sent to does not keep the change from the others', async () => {
    vi.useFakeTimers();
    try {
      const { one, project } = twoProfiles();
      const broken = { isDestroyed: () => false, webContents: { send: () => { throw new Error('Object has been destroyed'); } } };
      const sent = wire(new ActiveProfileRuntimeView(one), [broken]);
      one.factoryManager.create({ projectId: project(one, 'proj-a').id, name: 'Alpha', targetBranch: 'main' });
      await settle();
      expect(sent).toEqual([{ factories: ['Alpha'] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a factory member joining, changing or leaving re-pushes; any other session does not', async () => {
    vi.useFakeTimers();
    try {
      const { one, project } = twoProfiles();
      const sent = wire(new ActiveProfileRuntimeView(one));
      const factoryId = one.factoryManager.create({ projectId: project(one, 'proj-a').id, name: 'Alpha', targetBranch: 'main' }).id;
      await settle();
      const pushes = () => sent.length;
      const before = pushes();

      one.sessionManager.addSession({ id: 'loner', name: 'l', cliType: 'x', processId: 1 } as never);
      one.sessionManager.updateSession('loner', { name: 'l2' });
      await settle();
      expect(pushes()).toBe(before);

      one.sessionManager.addSession({ id: 'm', name: 'm', cliType: 'x', processId: 1, factoryId } as never);
      await settle();
      expect(pushes()).toBe(before + 1);
      one.sessionManager.updateSession('m', { name: 'm2' });
      await settle();
      expect(pushes()).toBe(before + 2);
      one.sessionManager.removeSession('m');
      await settle();
      expect(pushes()).toBe(before + 3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('factory_ask notifications are addressed by session', () => {
  it('posts the question to the asker\'s own chat, by session id, which the chat bridges route to that session\'s profile only', async () => {
    const h = makeFactoryHarness();
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
    h.sessions.set('fm', { id: 'fm', name: 'FM', cliType: 'claude-code', factoryId: factory.id, factoryRoleId: 'factory-manager' });
    const sent: Array<{ sessionId: string; text: string }> = [];
    h.service.setChatBroker({ send: async (message: { sessionId: string; text: string }) => { sent.push(message); return [{ provider: 'mobile', sent: true }]; } } as never);

    await h.service.factoryAsk('fm', { question: 'Which database?', why: 'schema', options: ['pg', 'sqlite'] });
    expect(sent).toHaveLength(1);
    expect(sent[0].sessionId).toBe('fm'); // MobileChatBridge fans a message to the phones bound to profileForSession(sessionId)
    expect(sent[0].text).toContain('Which database?');
    // A session this profile does not own cannot be written to at all: chat is addressed by id, never by name.
    await expect(h.service.factoryAsk('someone-else-s-session', { question: 'q', why: 'w' })).rejects.toThrow(/factory manager or sequence manager/);
    expect(sent).toHaveLength(1);
  });
});
