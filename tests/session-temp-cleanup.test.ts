/**
 * When a session's temp folder is deleted, and above all when it is not.
 * Real folders, files and managers under TEMP; only the PTY and the profile's other stores are fakes.
 */
import { spawn as spawnProcess, spawnSync } from 'node:child_process';
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';
import { ConfigLoader } from '../src/config/loader.js';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { cleanupRemovedProfileSession } from '../src/electron/profile-session-cleanup.js';
import { RecycleBinPurgeMaintenance } from '../src/electron/recycle-bin-purge-maintenance.js';
import { MobileChatJournal } from '../src/mobile/mobile-chat-journal.js';
import { spawnConfiguredSession } from '../src/session/configured-session-spawn.js';
import { SessionManager } from '../src/session/manager.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { ProjectStore } from '../src/session/project-store.js';
import { PtyManager, type PtyProcess } from '../src/session/pty-manager.js';
import { RECYCLE_BIN_WINDOW_MS, RecycleBinManager } from '../src/session/recycle-bin-manager.js';
import { SessionTempCleanup } from '../src/session/session-temp-cleanup.js';
import { ensureSessionTempDir, getSessionTempRoot, releaseSessionTempDir, sessionTempPath } from '../src/session/session-temp-dir.js';
import { forgetOwnHelmProcess, prepareSessionTempStartup, writeMissingSessionFiles } from '../src/session/session-temp-startup.js';
import type { SessionInfo } from '../src/types/session.js';

const APP_DATA_VARS = ['APPDATA', 'XDG_CONFIG_HOME', 'HOME'] as const;
const onWindows = it.runIf(process.platform === 'win32');

let appData: string;
let outside: string;
let savedEnv: Array<string | undefined>;
let now: number;
let ptyIds: Set<string>;
let cleanups: SessionTempCleanup[];

beforeEach(() => {
  savedEnv = APP_DATA_VARS.map(name => process.env[name]);
  appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-stmp-clean-')));
  for (const name of APP_DATA_VARS) process.env[name] = appData;
  outside = join(appData, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'precious.txt'), 'precious');
  now = Date.now();
  ptyIds = new Set();
  cleanups = [];
});

afterEach(() => {
  cleanups.forEach(cleanup => cleanup.dispose());
  APP_DATA_VARS.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[i];
  });
  rmSync(appData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const configDirOf = (profileId: string) => join(dirname(getSessionTempRoot()), 'profiles', profileId, 'config');
const fileOf = (profileId: string, name: string) => join(configDirOf(profileId), name);
const outsideIsIntact = () => expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('precious');
const exists = (id: string) => existsSync(sessionTempPath(id)!);
const trashLeft = () => readdirSync(getSessionTempRoot()).filter(name => name.startsWith('.trash-'));

/** A folder with a file and a subfolder, as an earlier run or a closed session leaves it. */
function makeFolder(id: string): string {
  const dir = ensureSessionTempDir(id)!;
  releaseSessionTempDir(id);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'file.txt'), 'scratch');
  return dir;
}

/** A profile with its real session list and bin, read from disk as at a start. */
function makeProfile(id: string): ProfileRuntime {
  mkdirSync(configDirOf(id), { recursive: true });
  const ignore = () => undefined;
  return {
    userProfileId: id,
    configDir: configDirOf(id),
    sessionManager: new SessionManager({ userProfileId: id, sessionsFile: fileOf(id, 'sessions.yaml') }),
    recycleBinManager: new RecycleBinManager(() => now, fileOf(id, 'recycle-bin.yaml')),
    configLoader: { addBookmarkedDir: ignore },
    projectStore: { getById: ignore, findByPath: ignore },
    runtimeGroupManager: { groupForSession: ignore, removeSessionEverywhere: ignore },
    memoryManager: { purgeSession: ignore },
    artifactManager: { clearSession: ignore },
    artifactTempRegistry: { pathsFor: () => [], drain: ignore },
    draftManager: { clearSession: ignore },
    todoManager: { clearSession: ignore },
  } as unknown as ProfileRuntime;
}

function makeCleanup(profiles: ProfileRuntime[], options: Partial<ConstructorParameters<typeof SessionTempCleanup>[0]> = {}): SessionTempCleanup {
  const cleanup = new SessionTempCleanup({ profiles: () => profiles, hasPty: id => ptyIds.has(id), retryDelaysMs: [20, 20], ...options });
  cleanups.push(cleanup);
  return cleanup;
}

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id, name: id, cliType: 'claude', processId: 1, workingDir: appData, cliSessionName: `resume-${id}`, ...extra });

/** Wires close and purge the way handlers.ts does. */
function wire(profiles: ProfileRuntime[], cleanup = makeCleanup(profiles), options: { chatJournal?: MobileChatJournal; otherHelmAtStart?: boolean } = {}) {
  const maintenance = new RecycleBinPurgeMaintenance({ sessionTemp: cleanup, ...options });
  for (const runtime of profiles) {
    maintenance.add(runtime);
    runtime.sessionManager.on('session:removed', event =>
      cleanupRemovedProfileSession(runtime, event, { removeSessionTemp: id => { void cleanup.remove(id); } }));
  }
  maintenance.start();
  return { cleanup, maintenance };
}

function start(profile: ProfileRuntime, id: string, extra: Partial<SessionInfo> = {}): void {
  makeFolder(id);
  ensureSessionTempDir(id);
  profile.sessionManager.addSession(session(id, extra));
}

const gone = (id: string) => vi.waitFor(() => {
  expect(exists(id)).toBe(false);
  expect(trashLeft()).toEqual([]);
}, { timeout: 5_000 });
/** Long enough for every retry of the test clean-up. */
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

describe('close and recycle bin', () => {
  it('keeps the folder in the bin, and deletes it on Forget, Empty and expiry', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    for (const id of ['forget', 'expire', 'empty']) {
      start(profile, id);
      profile.sessionManager.removeSession(id);
    }
    await settle();
    expect(['forget', 'expire', 'empty'].map(exists)).toEqual([true, true, true]);

    const bin = profile.recycleBinManager;
    bin.forget(bin.list().find(entry => entry.sessionId === 'forget')!.id);
    await gone('forget');
    expect(exists('expire') && exists('empty')).toBe(true);
    bin.empty();
    await gone('empty');

    start(profile, 'expire-2');
    profile.sessionManager.removeSession('expire-2');
    now += RECYCLE_BIN_WINDOW_MS + 60_000;
    expect(exists('expire-2')).toBe(true);
    bin.pruneExpired();
    await gone('expire-2');
    expect(bin.pendingPurgeJobs()).toEqual([]);
  });

  it('deletes the folder of a shell at close, but not on a restore rollback or for a remote row', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    start(profile, 'shell', { cliType: 'shell' });
    start(profile, 'rollback', { cliType: 'shell' });
    start(profile, 'remote', { cliType: 'shell', remote: { peerId: 'peer', sessionId: 'there' } });
    profile.sessionManager.removeSession('rollback', { force: true, reason: 'restore-rollback' });
    profile.sessionManager.removeSession('remote');
    profile.sessionManager.removeSession('shell');
    await gone('shell');
    expect(exists('rollback') && exists('remote')).toBe(true);
  });

  it('keeps the folder of a session that was restored and closed again', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    start(profile, 'one');
    profile.sessionManager.removeSession('one');
    const bin = profile.recycleBinManager;
    bin.removeRestored(bin.list()[0].id);
    profile.sessionManager.addSession(session('one'));
    profile.sessionManager.removeSession('one');
    await settle();
    expect(readFileSync(join(sessionTempPath('one')!, 'sub', 'file.txt'), 'utf8')).toBe('scratch');
  });

  it('with two bin entries for one session, deletes only when the last one goes', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    start(profile, 'one');
    profile.sessionManager.removeSession('one');
    profile.sessionManager.addSession(session('one'));
    profile.sessionManager.removeSession('one');
    const [first, second] = profile.recycleBinManager.list();
    profile.recycleBinManager.forget(first.id);
    await settle();
    expect(exists('one')).toBe(true);
    profile.recycleBinManager.forget(second.id);
    await gone('one');
  });

  it('keeps a folder another profile still needs, live or in its bin, whatever the letter case', async () => {
    const [one, two] = [makeProfile('1'), makeProfile('2')];
    makeFolder('live');
    makeFolder('binned');
    two.sessionManager.addSession(session('LIVE'));
    two.recycleBinManager.append({ sessionId: 'BINNED', name: 'n', cliType: 'c', workingDir: appData, cliSessionName: 'r', closedAt: now });
    const cleanup = makeCleanup([one, two]);
    await cleanup.remove('live');
    await cleanup.remove('binned');
    expect(exists('live') && exists('binned')).toBe(true);
  });
});

describe('while Helm keeps running', () => {
  const HOUR = 60 * 60_000;
  /** Only the hourly timer is fake: the folders are removed with real file calls and real short retries. */
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.spyOn(Date, 'now').mockImplementation(() => now); // the time a session closes
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const hourPasses = () => { now += HOUR; vi.advanceTimersByTime(HOUR); };
  const closeIntoBin = (profile: ProfileRuntime, id: string) => {
    start(profile, id);
    profile.sessionManager.removeSession(id);
  };

  it('clears every profile within an hour of expiry, once, with the folder but not the memories', async () => {
    const profiles = [makeProfile('1'), makeProfile('2')];
    const cleared: string[] = [];
    const memoriesPurged = vi.fn();
    for (const profile of profiles) {
      profile.artifactManager.clearSession = (id: string) => { cleared.push(id); };
      profile.memoryManager.purgeSession = memoriesPurged;
    }
    wire(profiles);
    closeIntoBin(profiles[0], 'one');
    closeIntoBin(profiles[1], 'two');
    now += RECYCLE_BIN_WINDOW_MS - 2 * HOUR;
    closeIntoBin(profiles[0], 'recent');
    hourPasses();
    await settle();
    expect(['one', 'two', 'recent'].map(exists)).toEqual([true, true, true]);

    now += 1;
    hourPasses();
    await gone('one');
    await gone('two');
    hourPasses();
    await settle();
    expect(cleared.sort()).toEqual(['one', 'two']);
    expect(exists('recent')).toBe(true);
    expect(profiles[0].recycleBinManager.list().map(entry => entry.sessionId)).toEqual(['recent']);
    expect(profiles.flatMap(profile => profile.recycleBinManager.pendingPurgeJobs())).toEqual([]);
    expect(memoriesPurged).not.toHaveBeenCalled();
  });

  it('never touches a restored session, asleep or not, whose older bin entry expires', async () => {
    const profile = makeProfile('1');
    const cleared = vi.fn();
    profile.artifactManager.clearSession = cleared;
    wire([profile]);
    for (const [id, extra] of [['awake', {}], ['asleep', { frozen: true }]] as const) {
      closeIntoBin(profile, id);
      profile.sessionManager.addSession(session(id, extra));
    }
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await vi.waitFor(() => expect(profile.recycleBinManager.retainedSessionIds().size).toBe(0), { timeout: 4_000 });
    await settle();
    expect(exists('awake') && exists('asleep')).toBe(true);
    expect(cleared).not.toHaveBeenCalled();
  });

  it('keeps the data while a newer bin entry can still restore the session', async () => {
    const profile = makeProfile('1');
    const cleared = vi.fn();
    profile.artifactManager.clearSession = cleared;
    wire([profile]);
    closeIntoBin(profile, 'one');
    now += RECYCLE_BIN_WINDOW_MS;
    closeIntoBin(profile, 'one');
    hourPasses();
    await settle();
    expect(profile.recycleBinManager.count()).toBe(1);
    expect(exists('one')).toBe(true);
    expect(cleared).not.toHaveBeenCalled();
  });

  it('waits for a restore under way, and clears the entry after it fails', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    closeIntoBin(profile, 'one');
    const bin = profile.recycleBinManager;
    const { id } = bin.beginRestore(bin.list()[0].id)!;
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await settle();
    expect(exists('one')).toBe(true);
    bin.releaseRestore(id);
    await gone('one');
  });

  it('tries a failed purge again at the next hour', async () => {
    const profile = makeProfile('1');
    let fail = true;
    profile.artifactManager.clearSession = () => { if (fail) throw new Error('disk full'); };
    wire([profile]);
    closeIntoBin(profile, 'one');
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await settle();
    expect(exists('one')).toBe(true);
    expect(profile.recycleBinManager.pendingPurgeJobs()).toHaveLength(1);
    fail = false;
    hourPasses();
    await gone('one');
    expect(profile.recycleBinManager.pendingPurgeJobs()).toEqual([]);
  });

  it('stops for a removed profile, and for all when Helm quits', async () => {
    const [removed, stays] = [makeProfile('1'), makeProfile('2')];
    const { maintenance } = wire([removed, stays]);
    closeIntoBin(removed, 'removed');
    closeIntoBin(stays, 'stays');
    maintenance.remove('1');
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await gone('stays');
    expect(exists('removed')).toBe(true);
    expect(removed.recycleBinManager.retainedSessionIds().size).toBe(1);
    maintenance.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  onWindows('removes a folder that was in use at a later hour', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    closeIntoBin(profile, 'one');
    const file = join(sessionTempPath('one')!, 'sub', 'file.txt');
    const handle = openSync(file, 'r');
    try {
      now += RECYCLE_BIN_WINDOW_MS;
      hourPasses();
      await settle();
      hourPasses();
      await settle();
      expect(readFileSync(file, 'utf8')).toBe('scratch');
    } finally {
      closeSync(handle);
    }
    hourPasses();
    await gone('one');
  });

  it('checks everything again before a later try: a session that came back keeps its folder', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    closeIntoBin(profile, 'one');
    ptyIds.add('one');
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await settle();
    profile.sessionManager.addSession(session('one'));
    ptyIds.clear();
    hourPasses();
    await settle();
    expect(readFileSync(join(sessionTempPath('one')!, 'sub', 'file.txt'), 'utf8')).toBe('scratch');
  });

  it('a later try does not follow a link put in place of the folder', async () => {
    const profile = makeProfile('1');
    wire([profile]);
    closeIntoBin(profile, 'one');
    ptyIds.add('one');
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await settle();
    ptyIds.clear();
    renameSync(sessionTempPath('one')!, join(appData, 'moved'));
    symlinkSync(outside, sessionTempPath('one')!, 'junction');
    hourPasses();
    await gone('one');
    outsideIsIntact();
  });

  it('does nothing once another Helm was seen, also after that one is gone', async () => {
    const profile = makeProfile('1');
    const cleared = vi.fn();
    profile.artifactManager.clearSession = cleared;
    wire([profile]);
    closeIntoBin(profile, 'one');
    now += RECYCLE_BIN_WINDOW_MS;
    const otherHelm = join(getSessionTempRoot(), `.helm-${process.ppid}`);
    writeFileSync(otherHelm, '');
    hourPasses();
    await settle();
    // The other Helm may have restored it: only its lists say so, not this one's.
    rmSync(otherHelm);
    hourPasses();
    await settle();
    expect(cleared).not.toHaveBeenCalled();
    expect(exists('one')).toBe(true);
    expect(profile.recycleBinManager.retainedSessionIds()).toEqual(new Set(['one']));
  });

  it.each([['complete files', true], ['a keep list it cannot read', false]])('does nothing when another Helm was there at the start and left before the first check: %s', async (_what, complete) => {
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    makeFolder('any');
    if (!complete) writeFileSync(join(getSessionTempRoot(), '.keep.json'), '{ broken');
    const otherHelm = join(getSessionTempRoot(), `.helm-${process.ppid}`);
    writeFileSync(otherHelm, '');
    const startup = prepareSessionTempStartup(() => ['1']);
    rmSync(otherHelm);
    const cleared = vi.fn();
    profile.artifactManager.clearSession = cleared;
    wire([profile], undefined, { otherHelmAtStart: startup.otherHelm });
    closeIntoBin(profile, 'one');
    now += RECYCLE_BIN_WINDOW_MS;
    hourPasses();
    await settle();
    expect(cleared).not.toHaveBeenCalled();
    expect(exists('one')).toBe(true);
    expect(profile.recycleBinManager.retainedSessionIds()).toEqual(new Set(['one']));
  });

  it('keeps the shared chat of a session another profile still has, live or in its bin', async () => {
    const [one, two] = [makeProfile('1'), makeProfile('2')];
    const journal = new MobileChatJournal();
    for (const sessionId of ['live', 'binned', 'last']) journal.append({ sessionId, sessionName: sessionId, text: sessionId, at: now });
    wire([one, two], undefined, { chatJournal: journal });
    for (const id of ['live', 'binned', 'last']) closeIntoBin(one, id);
    now += RECYCLE_BIN_WINDOW_MS;
    two.sessionManager.addSession(session('live'));
    closeIntoBin(two, 'binned');
    hourPasses();
    await vi.waitFor(() => expect(one.recycleBinManager.retainedSessionIds().size).toBe(0), { timeout: 4_000 });
    expect(journal.since(0).map(entry => entry.record.text)).toEqual(['live', 'binned']);
  });
});

describe('a session that is starting', () => {
  it('keeps the folder from the moment it is made, before a PTY or a row exists', async () => {
    const profile = makeProfile('1');
    const cleanup = makeCleanup([profile]);
    ensureSessionTempDir('one');
    await cleanup.remove('one');
    await cleanup.remove('ONE');
    expect(exists('one')).toBe(true);
    releaseSessionTempDir('one');
    await cleanup.remove('one');
    expect(exists('one')).toBe(false);
  });

  it('keeps the folder during the real start, and a failed start gives it free', async () => {
    const projectStore = new ProjectStore();
    projectStore.resolveForPath(process.cwd());
    const sessionManager = new SessionManager({ userProfileId: '1', sessionsFile: join(appData, 's.yaml'), projectStore });
    const profile = { ...makeProfile('1'), sessionManager } as ProfileRuntime;
    const cleanup = makeCleanup([profile]);
    let duringStart: boolean | undefined;
    const ptyManager = new PtyManager({
      spawn: (): PtyProcess => {
        void cleanup.remove('one');
        duringStart = exists('one');
        throw new Error('no terminal');
      },
    });
    expect(() => spawnConfiguredSession({
      ptyManager, sessionManager, sessionId: 'one', cliType: 'claude',
      configLoader: { resolveCliType: () => ({ id: 'claude', config: { name: 'C', spawnCommand: 'c' } }), getCliTypeEntry: () => undefined } as never,
    })).toThrow('no terminal');
    expect(duringStart).toBe(true);
    await cleanup.remove('one');
    expect(exists('one')).toBe(false);
  });

  it('waits for a PTY that is still running, and keeps the folder when the session comes back meanwhile', async () => {
    const profile = makeProfile('1');
    const cleanup = makeCleanup([profile]);
    makeFolder('ends');
    makeFolder('returns');
    ptyIds.add('ends').add('returns');
    const removals = [cleanup.remove('ends'), cleanup.remove('returns')];
    ptyIds.clear();
    profile.sessionManager.addSession(session('returns'));
    await Promise.all(removals);
    expect(exists('ends')).toBe(false);
    expect(exists('returns')).toBe(true);
  });
});

describe('never outside the root', () => {
  it('removes links inside the folder, not what they point to', async () => {
    const dir = makeFolder('one');
    symlinkSync(outside, join(dir, 'link'), 'junction');
    symlinkSync(outside, join(dir, 'sub', 'deep'), 'junction');
    symlinkSync(join(outside, 'missing'), join(dir, 'dangling'), 'junction');
    await makeCleanup([makeProfile('1')]).remove('one');
    expect(exists('one')).toBe(false);
    expect(trashLeft()).toEqual([]);
    outsideIsIntact();
  });

  it('removes a link in place of the folder, not what it points to', async () => {
    mkdirSync(getSessionTempRoot(), { recursive: true });
    symlinkSync(outside, sessionTempPath('one')!, 'junction');
    await makeCleanup([makeProfile('1')]).remove('one');
    expect(readdirSync(getSessionTempRoot())).toEqual([]);
    outsideIsIntact();
  });

  it('deletes nothing when the root is a link', async () => {
    mkdirSync(join(outside, 'one'));
    mkdirSync(join(outside, '.trash-00000000-0000-0000-0000-000000000000'));
    mkdirSync(dirname(getSessionTempRoot()), { recursive: true });
    symlinkSync(outside, getSessionTempRoot(), 'junction');
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    const before = readdirSync(outside);
    const startup = prepareSessionTempStartup(() => ['1']);
    const cleanup = makeCleanup([profile], { startup });
    await cleanup.remove('one');
    await cleanup.sweep();
    expect(startup.blocked).toContain('is a link');
    expect(readdirSync(outside)).toEqual(before);
    outsideIsIntact();
  });

  it('makes and deletes nothing when the app-data path is relative', async () => {
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    makeFolder('one');
    const startup = prepareSessionTempStartup(() => ['1']);
    expect(startup.orphans).toEqual(['one']);
    for (const name of APP_DATA_VARS) process.env[name] = 'relative-app-data';

    expect(ensureSessionTempDir('one')).toBeNull();
    expect(prepareSessionTempStartup(() => ['1']).blocked).toContain('not an absolute path');
    const cleanup = makeCleanup([profile], { startup });
    await cleanup.sweep();
    await cleanup.remove('one');
    forgetOwnHelmProcess();

    expect(existsSync('relative-app-data')).toBe(false);
    for (const name of APP_DATA_VARS) process.env[name] = appData;
    expect(exists('one')).toBe(true);
  });

  it('leaves process files alone when the root is a link, also at exit', async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const files = [`.helm-${dead}`, `.helm-${process.pid}`].map(name => join(outside, name));
    files.forEach(file => writeFileSync(file, ''));
    // A good start first, so this process has a file of its own to forget.
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    makeFolder('one');
    const startup = prepareSessionTempStartup(() => ['1']);
    expect(startup.blocked).toBeNull();
    renameSync(getSessionTempRoot(), join(appData, 'moved'));
    symlinkSync(outside, getSessionTempRoot(), 'junction');
    mkdirSync(join(outside, 'one'));

    const cleanup = makeCleanup([profile], { startup });
    await cleanup.sweep();
    await cleanup.remove('one');
    prepareSessionTempStartup(() => ['1']);
    forgetOwnHelmProcess();
    expect(files.map(file => existsSync(file))).toEqual([true, true]);
    expect(existsSync(join(outside, 'one'))).toBe(true);
    outsideIsIntact();
  });

  it.each([
    ['a hard link', (file: string) => linkSync(join(outside, 'precious.txt'), file)],
    ['an empty hard link', (file: string) => linkSync(join(outside, 'empty.txt'), file)],
    ['a file link', (file: string) => symlinkSync(join(outside, 'precious.txt'), file, 'file')],
    ['a dangling file link', (file: string) => symlinkSync(join(outside, 'created.txt'), file, 'file')],
    ['a junction', (file: string) => symlinkSync(outside, file, 'junction')],
  ])('never writes through %s in place of its process file', async (_what, makeLink) => {
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    makeFolder('shell');
    const file = join(getSessionTempRoot(), `.helm-${process.pid}`);
    writeFileSync(join(outside, 'empty.txt'), '');
    try {
      makeLink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without the right to make file links
      throw error;
    }
    const startup = prepareSessionTempStartup(() => ['1']);
    expect(startup.blocked).not.toBeNull();
    await makeCleanup([profile], { startup }).sweep();
    expect(exists('shell')).toBe(true);
    forgetOwnHelmProcess();
    expect(readdirSync(getSessionTempRoot())).toContain(`.helm-${process.pid}`);
    expect(readdirSync(outside).sort()).toEqual(['empty.txt', 'precious.txt']);
    outsideIsIntact();
  });

  it.each(['', '.', '..', '../outside', '..\\outside', 'a/b', '.trash-x', '.keep.json'])('refuses the id %j', async (id) => {
    makeFolder('one');
    const before = readdirSync(getSessionTempRoot());
    await makeCleanup([makeProfile('1')]).remove(id);
    expect(readdirSync(getSessionTempRoot())).toEqual(before);
    outsideIsIntact();
  });
});

describe('a locked folder', () => {
  onWindows('does not hold up the purge, stays whole, and goes at the next start', async () => {
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    wire([profile]);
    start(profile, 'one');
    profile.sessionManager.removeSession('one');
    const file = join(sessionTempPath('one')!, 'sub', 'file.txt');
    const handle = openSync(file, 'r');
    try {
      profile.recycleBinManager.empty();
      await vi.waitFor(() => expect(profile.recycleBinManager.pendingPurgeJobs()).toEqual([]));
      await settle();
      expect(readFileSync(file, 'utf8')).toBe('scratch');
    } finally {
      closeSync(handle);
    }
    await makeCleanup([profile], { startup: prepareSessionTempStartup(() => ['1']) }).sweep();
    expect(exists('one')).toBe(false);
  });
});

describe('start-up sweep', () => {
  /** What the last run left: two profiles, one session live, one in the bin, one waiting for purge, and leftovers. */
  function lastRun() {
    for (const id of ['live', 'binned', 'purging', 'shell']) makeFolder(id);
    for (const profileId of ['1', '2']) {
      const profile = makeProfile(profileId);
      writeMissingSessionFiles(profile.configDir);
    }
    makeProfile('1').sessionManager.addSession(session('live'));
    const bin = makeProfile('2').recycleBinManager;
    const entry = { name: 'n', cliType: 'c', workingDir: appData, cliSessionName: 'r', closedAt: now };
    bin.forget(bin.append({ ...entry, sessionId: 'purging' }).id);
    bin.append({ ...entry, sessionId: 'binned' });
  }

  /** A Helm start: read the files, then restore, then sweep. */
  async function startHelm(profileIds = ['1', '2']) {
    const startup = prepareSessionTempStartup(() => profileIds);
    const profiles = profileIds.map(makeProfile);
    profiles.forEach(profile => profile.sessionManager.restoreSessions());
    await makeCleanup(profiles, { startup }).sweep();
    return startup;
  }
  const folders = () => readdirSync(getSessionTempRoot()).filter(name => !name.startsWith('.')).sort();
  const ALL = ['binned', 'live', 'purging', 'shell'];

  it('removes only the folder no profile knows, and finishes what an earlier run began', async () => {
    lastRun();
    const trash = join(getSessionTempRoot(), '.trash-00000000-0000-0000-0000-000000000000');
    mkdirSync(trash);
    symlinkSync(outside, join(trash, 'link'), 'junction');
    writeFileSync(join(getSessionTempRoot(), '.other'), 'not ours');
    expect((await startHelm()).blocked).toBeNull();
    expect(folders()).toEqual(['binned', 'live', 'purging']);
    expect(trashLeft()).toEqual([]);
    expect(existsSync(join(getSessionTempRoot(), '.other'))).toBe(true);
    outsideIsIntact();
  });

  it('leaves alone a folder made after the start-up check', async () => {
    lastRun();
    const startup = prepareSessionTempStartup(() => ['1', '2']);
    makeFolder('new');
    await makeCleanup(['1', '2'].map(makeProfile), { startup }).sweep();
    expect(folders()).toContain('new');
  });

  it('a missing recycle bin: nothing at this start, the leftover at the next', async () => {
    lastRun();
    rmSync(fileOf('1', 'recycle-bin.yaml'));
    expect((await startHelm()).blocked).toContain('recycle bin missing');
    expect(folders()).toEqual(ALL);
    await startHelm();
    expect(folders()).toEqual(['binned', 'live', 'purging']);
  });

  it.each([
    ['a broken session list', '1', 'sessions.yaml', '{ not yaml: ['],
    ['an empty session file', '1', 'sessions.yaml', ''],
    ['a session list with one bad row', '1', 'sessions.yaml', YAML.stringify({ sessions: [{ id: 'live' }] })],
    ["another profile's row", '1', 'sessions.yaml', YAML.stringify({ sessions: [{ ...session('live'), userProfileId: '2' }] })],
    ['a missing session list', '1', 'sessions.yaml', null],
    ['a broken recycle bin', '2', 'recycle-bin.yaml', '{ not yaml: ['],
    ['a recycle bin with one bad row', '2', 'recycle-bin.yaml', YAML.stringify({ entries: [{ id: 'x', sessionId: 'binned' }], pendingPurges: [] })],
    ['a recycle bin with a bad purge list', '2', 'recycle-bin.yaml', YAML.stringify({ entries: [], pendingPurges: 'x' })],
  ])('%s: keeps every folder there is, also after Helm wrote good files again', async (_what, profileId, name, content) => {
    lastRun();
    if (content === null) rmSync(fileOf(profileId, name));
    else writeFileSync(fileOf(profileId, name), content);
    expect((await startHelm()).blocked).not.toBeNull();
    expect(folders()).toEqual(ALL);

    writeFileSync(fileOf(profileId, name), YAML.stringify(name === 'sessions.yaml' ? { sessions: [] } : { entries: [], pendingPurges: [] }));
    makeFolder('later');
    expect((await startHelm()).blocked).toBeNull();
    expect(folders()).toEqual(ALL);
  });

  it('a lost session list: plan claims stay at this start, and the file is there for the next', async () => {
    const globalConfigDir = join(appData, 'global');
    mkdirSync(globalConfigDir);
    writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
    mkdirSync(configDirOf('1'), { recursive: true });
    writeFileSync(fileOf('1', 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    const load = () => createProfileRuntime({
      userProfileId: '1',
      configDir: configDirOf('1'),
      configLoader: new ConfigLoader({ userProfileId: '1', profileConfigDir: configDirOf('1'), globalConfigDir }),
      ptyManager: new PtyManager(),
    });
    const before = load();
    const plan = before.planManager.create(appData, 'Plan', 'text');
    expect(before.planManager.claimPlan(plan.id, 'live')).toBe(true);
    before.dispose();
    makeFolder('live');
    expect(existsSync(fileOf('1', 'sessions.yaml'))).toBe(false);

    const startup = prepareSessionTempStartup(() => ['1']);
    const runtime = load();
    try {
      runtime.sessionManager.restoreSessions();
      await makeCleanup([runtime], { startup }).sweep();
      expect(runtime.planManager.claimedItemFor('live')?.id).toBe(plan.id);
      expect(exists('live')).toBe(true);
    } finally {
      runtime.dispose();
    }
    expect(YAML.parse(readFileSync(fileOf('1', 'sessions.yaml'), 'utf8'))).toEqual({ sessions: [] });
  });

  it('Forget still deletes a folder on the keep list', async () => {
    lastRun();
    writeFileSync(fileOf('1', 'sessions.yaml'), 'broken: [');
    await startHelm();
    const profile = makeProfile('2');
    wire([profile]);
    profile.recycleBinManager.empty();
    await gone('binned');
  });

  it.each([
    ['unreadable', () => writeFileSync(join(getSessionTempRoot(), '.keep.json'), '{')],
    ['not a list', () => writeFileSync(join(getSessionTempRoot(), '.keep.json'), '{"folders":[1]}')],
    ['a folder', () => mkdirSync(join(getSessionTempRoot(), '.keep.json'))],
  ])('sweeps nothing when the keep list is %s', async (_what, damage) => {
    lastRun();
    damage();
    expect((await startHelm()).blocked).not.toBeNull();
    expect(folders()).toEqual(ALL);
  });

  it('sweeps nothing when a profile folder is not loaded, or a registered profile has no folder', async () => {
    lastRun();
    await startHelm(['1']);
    expect(folders()).toEqual(ALL);
    rmSync(dirname(configDirOf('2')), { recursive: true });
    expect((await startHelm()).blocked).toContain('profile 2: sessions missing');
    expect(folders()).toEqual(ALL);
  });
});

describe('two Helm processes', () => {
  const processFile = (pid: number | string) => join(getSessionTempRoot(), `.helm-${pid}`);

  it('deletes nothing while another one runs, and drops the file of one that is gone', async () => {
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    makeFolder('shell');
    const other = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      writeFileSync(processFile(other.pid!), '');
      const startup = prepareSessionTempStartup(() => ['1']);
      expect(startup.blocked).toBe('another Helm is running');
      const cleanup = makeCleanup([profile], { startup });
      await cleanup.sweep();
      await cleanup.remove('shell');
      expect(exists('shell')).toBe(true);
    } finally {
      const ended = new Promise(resolve => other.once('exit', resolve));
      other.kill();
      await ended;
    }
    const startup = prepareSessionTempStartup(() => ['1']);
    expect(startup.blocked).toBeNull();
    expect(existsSync(processFile(other.pid!))).toBe(false);
    expect(existsSync(processFile(process.pid))).toBe(true);
    await makeCleanup([profile], { startup }).sweep();
    expect(exists('shell')).toBe(false);
    forgetOwnHelmProcess();
    expect(existsSync(processFile(process.pid))).toBe(false);
  });

  it('stops when one starts after the check, and treats an unclear file as running', async () => {
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    makeFolder('shell');
    const startup = prepareSessionTempStartup(() => ['1']);
    writeFileSync(processFile('what'), '');
    await makeCleanup([profile], { startup }).sweep();
    expect(exists('shell')).toBe(true);
  });

  it('keeps an empty hard link under the name of a process that is gone, and counts it as running', () => {
    makeFolder('shell');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(outside, 'empty.txt'), '');
    linkSync(join(outside, 'empty.txt'), processFile(dead));
    expect(prepareSessionTempStartup(() => ['1']).blocked).toBe('another Helm is running');
    expect(existsSync(processFile(dead))).toBe(true);
  });

  it('takes over the file a crashed Helm with the same process id left', () => {
    makeFolder('shell');
    const profile = makeProfile('1');
    writeMissingSessionFiles(profile.configDir);
    writeFileSync(processFile(process.pid), '');
    expect(prepareSessionTempStartup(() => ['1']).blocked).toBeNull();
    forgetOwnHelmProcess();
    expect(existsSync(processFile(process.pid))).toBe(false);
  });

  it('counts a reused process id as running', () => {
    makeFolder('shell');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(processFile(dead), '');
    writeFileSync(processFile(process.ppid), '');
    expect(prepareSessionTempStartup(() => ['1']).blocked).toBe('another Helm is running');
  });
});
