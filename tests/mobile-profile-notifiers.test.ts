/** Every notice a profile's phones get follows the profile: added, switched, removed or rolled back while Helm runs. */
import { EventEmitter } from 'node:events';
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
import { HelmControlService } from '../src/mcp/helm-control-service.js';
import { ProfileMcpRouter } from '../src/mcp/profile-mcp-router.js';
import {
  bindProfileMcpServicesToMobile, ProfileMcpServiceFactory, type ProfileMcpServiceSet,
} from '../src/mcp/profile-mcp-service-factory.js';
import { MobileAlertNotifier } from '../src/mobile/mobile-alert-notifier.js';
import { MobileArtifactNotifiers } from '../src/mobile/mobile-artifact-notifier.js';
import { MobileChatBridge } from '../src/mobile/mobile-chat-bridge.js';
import { MobileChatJournal } from '../src/mobile/mobile-chat-journal.js';
import { MobileDeviceStore } from '../src/mobile/mobile-device-store.js';
import { decodeRecord, encodeCall } from '../src/mobile/mobile-envelope.js';
import { MobileUserTaskNotifier } from '../src/mobile/mobile-user-task-notifier.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { getProfileConfigDir } from '../src/utils/app-paths.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

class PhoneLinks extends EventEmitter {
  heard: string[] = [];
  isOnline(): boolean { return true; }
  send(machineId: string, payload: Buffer): boolean {
    const record = decodeRecord(payload) as { t: string; kind?: string };
    if (record.t !== 'result' && record.t !== 'error') this.heard.push(`${machineId} ${record.t} ${record.kind}`);
    return true;
  }
}

let root: string;
let composition: ProfileRuntimeComposition;
let services: ProfileMcpServiceFactory;
let devices: MobileDeviceStore;
let links: PhoneLinks;
let bridge: MobileChatBridge;
let controller: ProfileIpcController;
let notifiers: Array<{ add(runtime: ProfileRuntime): void; remove(id: string): void; dispose(): void }>;
/** Listeners each new runtime had of its own, before any notice was bound. */
let ownListeners: Map<string, number>;
let failAdd: ((runtime: ProfileRuntime) => void) | undefined;

function serviceSet(runtime: ProfileRuntime, pty: PtyManager): ProfileMcpServiceSet {
  const service = new HelmControlService(
    runtime.planManager, runtime.sessionManager, pty, runtime.configLoader,
    runtime.planAttachmentManager, runtime.scheduledTaskManager,
    runtime.projectStore, runtime.skillManager, runtime.skillAnalyticsManager,
  );
  service.sessionChangeFeed.attach(runtime.sessionManager);
  return { userProfileId: runtime.userProfileId, service };
}

beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), 'helm-profile-notifiers-'));
  const globalConfigDir = join(root, 'Helm', 'config');
  const profileConfigDir = getProfileConfigDir('1', root);
  mkdirSync(globalConfigDir, { recursive: true });
  mkdirSync(profileConfigDir, { recursive: true });
  writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
  const profileStore = new UserProfileStore(globalConfigDir);
  const pty = new PtyManager();
  composition = new ProfileRuntimeComposition({
    configLoader: new ConfigLoader({ userProfileId: '1', profileConfigDir, globalConfigDir }),
    userProfileStore: profileStore,
    ptyManager: pty,
  });
  devices = new MobileDeviceStore();
  pair('1');
  links = new PhoneLinks();
  services = new ProfileMcpServiceFactory(
    new ProfileMcpRouter(composition, devices),
    serviceSet(composition.getRequiredRuntime('1'), pty),
    runtime => {
      const set = serviceSet(runtime, pty);
      bindProfileMcpServicesToMobile([set], bridge);
      return set;
    },
    id => id === '1',
  );
  const owner = (sessionId: string) => composition.registry.findSessionOwner(sessionId);
  bridge = new MobileChatBridge({
    links, deviceStore: devices, journal: new MobileChatJournal(),
    // What the phone holds is the feed's seq at the time of its fetch.
    gate: () => ({
      handle: async (deviceId: string) =>
        ({ seq: services.forProfile(devices.get(deviceId)!.userProfileId).service.sessionChangeFeed.seq }),
    }) as never,
    sessionFeeds: () => services.sessionFeeds(),
    sessionFeedForProfile: id => services.forProfile(id).service.sessionChangeFeed,
    profileForSession: id => owner(id)?.userProfileId,
    sessions: { getSession: id => owner(id)?.sessionManager.getSession(id) ?? null, updateSession: () => undefined },
  });
  bindProfileMcpServicesToMobile(services.all(), bridge);
  notifiers = [new MobileAlertNotifier(bridge), new MobileArtifactNotifiers(bridge), new MobileUserTaskNotifier(bridge)];
  for (const notifier of notifiers) notifier.add(composition.getRequiredRuntime('1'));
  bridge.start();
  failAdd = undefined;
  ownListeners = new Map();
  controller = new ProfileIpcController({
    profileStore, composition, devices,
    runtimeView: new ActiveProfileRuntimeView(composition.getRequiredRuntime('1')),
    windowManager: new WindowManager(),
    onProfileAdded: id => {
      const runtime = composition.getRequiredRuntime(id);
      ownListeners.set(id, listenersOf(runtime));
      for (const notifier of notifiers) notifier.add(runtime);
      services.forProfile(id);
      failAdd?.(runtime);
    },
    onProfileRemoved: id => {
      for (const notifier of notifiers) notifier.remove(id);
      services.removeProfile(id);
    },
  });
});

afterEach(() => {
  bridge.stop();
  for (const notifier of notifiers) notifier.dispose();
  services.dispose();
  composition.dispose();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function pair(profileId: string): void {
  devices.add({
    name: `Phone ${profileId}`, machineId: `phone-${profileId}`, pskRef: `psk-${profileId}`,
    allow: ['session_list'], userProfileId: profileId,
  });
}

/** Raise all four events in one profile, its phone having just fetched the list; what each phone then hears. */
async function noticesOf(profileId: string): Promise<string[]> {
  const runtime = composition.getRequiredRuntime(profileId);
  links.emit('message', `phone-${profileId}`, encodeCall('c1', 'session_list', { since: 0 }));
  await vi.advanceTimersByTimeAsync(2_000);
  links.heard = [];

  const id = `session-${profileId}`;
  if (!runtime.sessionManager.getSession(id)) runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 1 });
  runtime.sessionManager.updateSession(id, { activityLevel: 'active' });
  runtime.sessionManager.updateSession(id, { activityLevel: 'inactive' });
  runtime.artifactManager.create(id, 'Report', 'markdown', 'body');
  runtime.userTaskManager.add({ title: 'Try it' }, { kind: 'user' });
  await vi.advanceTimersByTimeAsync(2_000);
  return [...links.heard].sort();
}

const allFour = (profileId: string) => [
  `phone-${profileId} changes sessions`,
  `phone-${profileId} changes userTasks`,
  `phone-${profileId} chat artifact`,
  `phone-${profileId} chat completion`,
];

/** Listeners on everything the four notices hang on. */
function listenersOf(runtime: ProfileRuntime): number {
  const count = (source: unknown, event: string) => (source as EventEmitter).listenerCount(event);
  return count(runtime.sessionManager, 'session:updated') + count(runtime.sessionManager, 'session:removed')
    + count(runtime.artifactManager, 'artifact:changed') + count(runtime.artifactManager, 'artifact:reveal')
    + count(runtime.userTaskManager, 'userTasks:changed');
}

describe('phone notices per profile', () => {
  it('reach the phones of a profile added while Helm runs, once each, and no other phone', async () => {
    const child = controller.createProfile('Child').id;
    pair(child);
    expect(await noticesOf(child)).toEqual(allFour(child));
    expect(await noticesOf('1')).toEqual(allFour('1'));

    expect(await controller.switchProfile(child)).toEqual({ ok: true });
    expect(await noticesOf(child)).toEqual(allFour(child));
    expect(await noticesOf('1')).toEqual(allFour('1'));
  });

  it('stop with a removed profile, whose phone now belongs to another one', async () => {
    const child = controller.createProfile('Child').id;
    pair(child);
    await noticesOf(child);
    // The phone fetched under the old profile and is still owed a notice when it moves.
    links.emit('message', `phone-${child}`, encodeCall('c2', 'session_list', { since: 0 }));
    await vi.advanceTimersByTimeAsync(2_000);
    devices.update(devices.getByMachineId(`phone-${child}`)!.id, { userProfileId: '1' });

    const removed = composition.getRequiredRuntime(child);
    const feed = services.forProfile(child).service.sessionChangeFeed;
    expect(feed.listenerCount('moved')).toBe(1);
    removed.sessionManager.removeSession(`session-${child}`);
    expect(controller.deleteProfile(child)).toEqual({ ok: true });
    expect(feed.listenerCount('moved')).toBe(0);
    expect(listenersOf(removed)).toBeLessThanOrEqual(ownListeners.get(child)!);

    // The owed notice of the gone profile must not trip over it when another list moves.
    const heard = await noticesOf('1');
    expect(heard.filter(line => line.startsWith('phone-1 '))).toEqual(allFour('1'));
    expect(heard).not.toContain(`phone-${child} changes sessions`);
  });

  it('leave no listener behind when adding a profile fails', () => {
    let runtime: ProfileRuntime | undefined;
    let feed: EventEmitter | undefined;
    failAdd = added => {
      runtime = added;
      feed = services.forProfile(added.userProfileId).service.sessionChangeFeed;
      throw new Error('add failed');
    };
    expect(() => controller.createProfile('Broken')).toThrow('add failed');
    expect(listenersOf(runtime!)).toBeLessThanOrEqual(ownListeners.get(runtime!.userProfileId)!);
    expect(feed!.listenerCount('moved')).toBe(0);
  });

  it('bind a profile once however often it is added, and let go of all at quit', async () => {
    const admin = composition.getRequiredRuntime('1');
    const bound = listenersOf(admin);
    for (const notifier of notifiers) notifier.add(admin);
    expect(listenersOf(admin)).toBe(bound);

    for (const notifier of notifiers) notifier.dispose();
    bridge.stop();
    expect(await noticesOf('1')).toEqual([]);
    expect(services.forProfile('1').service.sessionChangeFeed.listenerCount('moved')).toBe(0);
  });
});
