/**
 * Moving the session temp folders to a place the user chose: real folders, files, bins and state file.
 * A restart is a new call of the start-up functions. Above all: no session loses a file.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';
import { RecycleBinManager } from '../src/session/recycle-bin-manager.js';
import { SessionTempCleanup } from '../src/session/session-temp-cleanup.js';
import { ensureSessionTempDir, findSessionTempDir, getSessionTempRoot, releaseSessionTempDir, selectSessionTempRoot, sessionTempRootProblem } from '../src/session/session-temp-dir.js';
import { cleanOldSessionTempRoots, startSessionTempRoot, type SessionTempStartOptions } from '../src/session/session-temp-move.js';
import { SessionTempSetting } from '../src/session/session-temp-setting.js';
import { forgetOwnHelmProcess, prepareSessionTempStartup, type SessionTempStartup } from '../src/session/session-temp-startup.js';
import { readSessionTempState, saveSessionTempState, sessionTempRoots } from '../src/session/session-temp-state.js';
import { TrashFolder } from '../src/session/trash-folder.js';
import { makeTempRootOutsideHelm } from './helpers/temp-root.js';

const APP_DATA_VARS = ['APPDATA', 'XDG_CONFIG_HOME', 'HOME'] as const;
const onWindows = it.runIf(process.platform === 'win32');

let base: string;
let helm: string;
let oldRoot: string;
let picked: string;
let outside: string;
let savedEnv: Array<string | undefined>;
let bins: RecycleBinManager[];
let setting: SessionTempSetting;
const started: string[] = [];

beforeEach(() => {
  savedEnv = APP_DATA_VARS.map(name => process.env[name]);
  base = makeTempRootOutsideHelm('helm-stmp-move-');
  for (const name of APP_DATA_VARS) process.env[name] = join(base, 'appdata');
  helm = join(base, 'appdata', 'Helm');
  oldRoot = join(helm, 'stmp');
  picked = join(base, 'big drive');
  outside = join(base, 'outside');
  for (const dir of [helm, picked, outside]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(outside, 'precious.txt'), 'precious');
  selectSessionTempRoot(null);
  bins = ['1', '2'].map(id => {
    mkdirSync(configDir(id), { recursive: true });
    return new RecycleBinManager(Date.now, join(configDir(id), 'recycle-bin.yaml'));
  });
  sessionLists(['open', 'binned']);
  setting = new SessionTempSetting({ bins: () => bins, protectedDirs: () => [helm, join(base, 'project')] });
});

afterEach(() => {
  started.splice(0).forEach(releaseSessionTempDir);
  selectSessionTempRoot(null);
  APP_DATA_VARS.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[i];
  });
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const configDir = (id: string) => join(helm, 'profiles', id, 'config');
function sessionLists(ids: string[]): void {
  writeFileSync(join(configDir('1'), 'sessions.yaml'), YAML.stringify({ sessions: ids.map(id => ({ id, name: id, cliType: 'c', processId: 1, workingDir: base })) }));
  writeFileSync(join(configDir('2'), 'sessions.yaml'), YAML.stringify({ sessions: [] }));
  for (const id of ['1', '2']) {
    const file = join(configDir(id), 'recycle-bin.yaml');
    if (!existsSync(file)) writeFileSync(file, YAML.stringify({ entries: [], pendingPurges: [] }));
  }
}
const binEntry = (sessionId: string) => ({ sessionId, name: sessionId, cliType: 'c', workingDir: base, cliSessionName: 'r', closedAt: Date.now() });

/** A session with a file, an empty folder and a link out. */
function session(id: string): string {
  const dir = ensureSessionTempDir(id)!;
  started.push(id);
  mkdirSync(join(dir, 'sub', 'empty'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'work.txt'), `work of ${id}`);
  symlinkSync(outside, join(dir, 'out'), 'junction');
  return dir;
}

async function restart(options: Partial<SessionTempStartOptions> = {}): Promise<SessionTempStartup> {
  started.splice(0).forEach(releaseSessionTempDir);
  forgetOwnHelmProcess();
  await startSessionTempRoot({ profileIds: () => ['1', '2'], ...options });
  return prepareSessionTempStartup(() => ['1', '2']);
}
const work = (root: string, id: string) => readFileSync(join(root, id, 'sub', 'work.txt'), 'utf8');
const oldFolders = () => readdirSync(oldRoot).filter(name => !name.startsWith('.'));

/** The old root is in use, whole, and nothing of the new one is left. */
function expectNotMoved(problem: RegExp): void {
  expect(getSessionTempRoot()).toBe(oldRoot);
  expect(work(oldRoot, 'open')).toBe('work of open');
  expect(readdirSync(picked)).toEqual([]);
  expect(setting.status()).toMatchObject({ problem: expect.stringMatching(problem), next: { path: picked } });
  expect(readSessionTempState().unfinished).toEqual([]);
}

describe('choosing', () => {
  it.each([[0, 'entry'], [1, 'entry'], [1, 'purge']] as const)('is refused while the bin of profile %i holds an %s', async (index, kind) => {
    const { id } = bins[index].append(binEntry('binned'));
    if (kind === 'purge') bins[index].forget(id);
    await expect(setting.choose(picked)).rejects.toThrow(kind === 'purge' ? /cleaning up/ : /recycle bin/);
    expect(setting.status().next).toBeUndefined();
  });

  it.each([
    ['a drive root', () => parse(base).root],
    ['a folder in a project', () => join(base, 'project', 'x')],
    ['Helm\'s own data', () => join(helm, 'x')],
    ['a link', () => { symlinkSync(outside, join(base, 'link'), 'junction'); return join(base, 'link'); }],
    ['a drive that is not there', () => (process.platform === 'win32' ? 'B:\\x' : 'x')],
  ])('refuses %s', async (_name, path) => {
    await expect(setting.choose(path())).rejects.toThrow();
    expect(setting.status().next).toBeUndefined();
  });

  describe.each(['at the choice', 'at the start'])('%s', when => {
    const refuses = async (folder: string, problem: RegExp) => {
      if (when === 'at the choice') await expect(setting.choose(folder)).rejects.toThrow(problem);
      else {
        saveSessionTempState({ ...readSessionTempState(), wanted: { folder } });
        await restart();
        expect(setting.status().problem).toMatch(problem);
      }
      expect(getSessionTempRoot()).toBe(oldRoot);
    };

    it('refuses a folder in the root of another Helm, also through a link, and makes nothing there', async () => {
      const root = join(picked, 'stmp');
      mkdirSync(join(root, 'open'), { recursive: true });
      writeFileSync(join(root, '.owner.json'), JSON.stringify({ owner: 'other', copy: 'x' }));
      symlinkSync(join(root, 'open'), join(base, 'link'), 'junction');
      for (const folder of [root, join(root, 'open', 'a', 'b'), join(base, 'link', 'a')]) await refuses(folder, /a Helm made/);
      expect(readdirSync(join(root, 'open'))).toEqual([]);
    });

    it('refuses a folder in the data of another Helm, whose root has no owner file', async () => {
      const other = join(base, 'sandbox', 'appdata', 'Helm');
      mkdirSync(join(other, 'profiles'), { recursive: true });
      await refuses(join(other, 'stmp', 'open'), /another Helm/);
      expect(readdirSync(other)).toEqual(['profiles']);
    });
  });

  it('takes a folder beside the root of another Helm, and one that is only called Helm', async () => {
    mkdirSync(join(picked, 'stmp'));
    writeFileSync(join(picked, 'stmp', '.owner.json'), JSON.stringify({ owner: 'other', copy: 'x' }));
    await setting.choose(picked);
    await setting.choose(join(base, 'Helm', 'files'));
    expect(setting.status().next?.path).toBe(join(base, 'Helm', 'files'));
  });

  onWindows('refuses a network drive, by address and by letter', async () => {
    await expect(setting.choose('\\\\server\\share\\x')).rejects.toThrow(/network/);
    const mapped = new SessionTempSetting({ bins: () => bins, protectedDirs: () => [], realpath: async path => path.replace(base, '\\\\server\\share') });
    await expect(mapped.choose(picked)).rejects.toThrow(/network/);
  });

  it('changes nothing before the restart, and can be cancelled', async () => {
    session('open');
    await setting.choose(picked);
    expect(getSessionTempRoot()).toBe(oldRoot);
    expect(setting.status()).toMatchObject({ path: oldRoot, isDefault: true, next: { path: picked } });
    setting.cancel();
    await restart();
    expect(getSessionTempRoot()).toBe(oldRoot);
    expect(readdirSync(picked)).toEqual([]);
  });

  it('keeps the trash folder and the session folders apart', async () => {
    await setting.choose(picked);
    const trash = new TrashFolder({ getPath: () => undefined, protectedDirs: () => sessionTempRoots() });
    await expect(trash.check(join(picked, 'stmp', 'trash'))).rejects.toThrow();
    await restart();
    await expect(trash.check(picked)).rejects.toThrow();
  });
});

describe('the start after a choice', () => {
  it('moves every session\'s files and links, also of one closed into the bin meanwhile, then deletes the old ones', async () => {
    session('open');
    const binned = session('binned');
    symlinkSync(join(binned, 'sub'), join(binned, 'inside'), 'junction');
    writeFileSync(join(picked, 'mine.txt'), 'mine');
    await setting.choose(picked);
    bins[1].append(binEntry('binned'));
    sessionLists(['open']);

    const startup = await restart();
    const root = join(picked, 'stmp');
    expect(getSessionTempRoot()).toBe(root);
    expect(startup).toMatchObject({ blocked: null, orphans: [] });
    for (const id of ['open', 'binned']) {
      expect(work(root, id)).toBe(`work of ${id}`);
      expect(existsSync(join(root, id, 'sub', 'empty'))).toBe(true);
      expect(readFileSync(join(root, id, 'out', 'precious.txt'), 'utf8')).toBe('precious');
    }
    expect(oldFolders().sort()).toEqual(['binned', 'open']);

    await cleanOldSessionTempRoots();
    expect(oldFolders()).toEqual([]);
    expect(setting.status()).toEqual({ path: root, isDefault: false, old: [] });
    expect(readFileSync(join(root, 'binned', 'inside', 'work.txt'), 'utf8')).toBe('work of binned');
    expect(readlinkSync(join(root, 'binned', 'inside'))).toContain(root);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('precious');
    expect(readFileSync(join(picked, 'mine.txt'), 'utf8')).toBe('mine');

    await restart();
    expect(findSessionTempDir('open')).toBe(join(root, 'open'));
    const cleanup = new SessionTempCleanup({ profiles: () => [], hasPty: () => false });
    await cleanup.remove('open');
    expect(existsSync(join(root, 'open'))).toBe(false);
    expect(existsSync(join(root, 'binned'))).toBe(true);
  });

  it('goes back to the app-data folder the same way, and leaves no root behind', async () => {
    session('open');
    await setting.choose(picked);
    await restart();
    await cleanOldSessionTempRoots();
    await setting.choose(null);
    await restart();
    await cleanOldSessionTempRoots();
    expect(work(getSessionTempRoot(), 'open')).toBe('work of open');
    expect(setting.status()).toMatchObject({ isDefault: true, old: [] });
    expect(readdirSync(picked)).toEqual([]);
  });

  it('takes another name when "stmp" is taken, and never touches what is in it', async () => {
    session('open');
    mkdirSync(join(picked, 'stmp', 'open'), { recursive: true });
    writeFileSync(join(picked, 'stmp', 'open', 'mine.txt'), 'mine');
    await setting.choose(picked);
    await restart();
    await cleanOldSessionTempRoots();
    expect(getSessionTempRoot()).toBe(join(picked, 'stmp-2'));
    expect(readdirSync(join(picked, 'stmp', 'open'))).toEqual(['mine.txt']);
  });

  it('carries the keep list over', async () => {
    session('unlisted');
    writeFileSync(join(oldRoot, '.keep.json'), JSON.stringify({ version: 1, folders: ['unlisted'] }));
    await setting.choose(picked);
    expect((await restart()).orphans).toEqual([]);
    expect(work(getSessionTempRoot(), 'unlisted')).toBe('work of unlisted');
  });

  it('leaves an empty folder at the old place alone, and is done with it', async () => {
    session('open');
    await setting.choose(picked);
    await restart();
    await cleanOldSessionTempRoots();
    await setting.choose(null);
    await restart();
    const old = join(picked, 'stmp');
    rmSync(old, { recursive: true });
    mkdirSync(old);
    await cleanOldSessionTempRoots();
    expect(readdirSync(picked)).toEqual(['stmp']);
    expect(setting.status().old).toEqual([]);
  });

  it('keeps an old folder that changed after the copy, and shows it', async () => {
    const dir = session('open');
    session('binned');
    await setting.choose(picked);
    await restart();
    writeFileSync(join(dir, 'late.txt'), 'late');
    await cleanOldSessionTempRoots();
    expect(readFileSync(join(dir, 'late.txt'), 'utf8')).toBe('late');
    expect(oldFolders()).toEqual(['open']);
    expect(setting.status().old).toEqual([oldRoot]);
    expect(setting.folderToOpen(oldRoot)).toBe(oldRoot);
    expect(() => setting.folderToOpen(outside)).toThrow();
  });
});

describe('a move that fails', () => {
  beforeEach(async () => {
    session('open');
    await setting.choose(picked);
  });

  it.each<[string, () => Partial<SessionTempStartOptions>, RegExp]>([
    ['without enough space', () => ({ freeBytes: async () => 1024 }), /free space/],
    ['when a copied file is damaged', () => ({ afterCopy: async copy => writeFileSync(join(copy, 'sub', 'work.txt'), 'WORK OF open') }), /damaged/],
    ['when a file is missing from the copy', () => ({ afterCopy: async copy => rmSync(join(copy, 'sub', 'work.txt')) }), /not complete/],
    ['when the session\'s files change meanwhile', () => ({ afterCopy: async () => writeFileSync(join(oldRoot, 'open', 'new.txt'), 'new') }), /changed during/],
  ])('%s keeps the old root, drops the copy and says why; the next start succeeds', async (_name, options, problem) => {
    await restart(options());
    expectNotMoved(problem);
    await restart();
    expect(work(join(picked, 'stmp'), 'open')).toBe('work of open');
    expect(setting.status().problem).toBeUndefined();
  });

  it('waits while another Helm runs', async () => {
    const other = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    try {
      writeFileSync(join(oldRoot, `.helm-${other.pid}`), '');
      await restart();
      expectNotMoved(/another Helm/);
    } finally {
      other.kill();
    }
  });

  it('stops when another Helm starts during the copy', async () => {
    const other = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    try {
      await restart({ afterCopy: async () => writeFileSync(join(oldRoot, `.helm-${other.pid}`), '') });
      expectNotMoved(/another Helm/);
    } finally {
      other.kill();
    }
  });

  it('has said that it runs before it looks at where the folders are', async () => {
    await restart();
    await setting.choose(null);
    started.splice(0).forEach(releaseSessionTempDir);
    forgetOwnHelmProcess();
    const start = startSessionTempRoot({ profileIds: () => ['1', '2'] });
    // Still waiting for the drive of the present root.
    expect(readdirSync(oldRoot)).toContain(`.helm-${process.pid}`);
    await start;
  });

  it.each(['partial', 'complete'])('removes the %s copy of a run that crashed, but not a folder that only looks like one', async kind => {
    const state = readSessionTempState();
    const root = join(picked, 'stmp');
    const left = kind === 'partial' ? `${root}.partial-c1` : root;
    const foreign = join(picked, 'stmp.partial-c2');
    for (const [dir, owner] of [[left, state.owner], [foreign, 'someone else']] as const) {
      mkdirSync(join(dir, 'open'), { recursive: true });
      writeFileSync(join(dir, '.owner.json'), JSON.stringify({ owner, copy: dir === left ? 'c1' : 'c2' }));
      writeFileSync(join(dir, 'open', 'half.txt'), 'half');
    }
    saveSessionTempState({ ...state, unfinished: [{ root, copy: 'c1' }, { root, copy: 'c2' }] });
    await restart();
    expect(getSessionTempRoot()).toBe(root);
    expect(readdirSync(picked).sort()).toEqual(['stmp', 'stmp.partial-c2']);
    expect(existsSync(join(foreign, 'open', 'half.txt'))).toBe(true);
    expect(readdirSync(join(root, 'open')).sort()).toEqual(['out', 'sub']);
  });
});

describe('a chosen folder that is not there', () => {
  let root: string;
  const away = () => renameSync(picked, `${picked} away`);
  const back = () => renameSync(`${picked} away`, picked);
  beforeEach(async () => {
    session('open');
    await setting.choose(picked);
    await restart();
    await cleanOldSessionTempRoots();
    root = getSessionTempRoot();
  });

  it('starts without one, deletes and creates nothing, and finds the files when the drive is back', async () => {
    away();
    const startup = await restart();
    expect(startup).toMatchObject({ orphans: [], trash: [], otherHelm: false });
    expect(startup.blocked).toContain(root);
    expect(ensureSessionTempDir('open')).toBeNull();
    expect(existsSync(picked)).toBe(false);
    expect(oldFolders()).toEqual([]);
    expect(setting.status().unavailable).toContain(root);
    back();
    await restart();
    expect(work(root, 'open')).toBe('work of open');
  });

  it('keeps the old files too while the new place is away', async () => {
    await setting.choose(null);
    await restart();
    const now = getSessionTempRoot();
    renameSync(now, `${now} away`);
    await restart();
    await cleanOldSessionTempRoots();
    expect(work(root, 'open')).toBe('work of open');
  });

  it('is not taken for another disk with the same letter, at start or later', async () => {
    writeFileSync(join(root, '.owner.json'), JSON.stringify({ owner: 'other', copy: 'x' }));
    await new SessionTempCleanup({ profiles: () => [], hasPty: () => false }).remove('open');
    expect(ensureSessionTempDir('new')).toBeNull();
    await restart();
    expect(sessionTempRootProblem()).toContain('not made by this Helm');
    expect(readdirSync(root).sort()).toEqual(['.owner.json', 'open']);
  });

  it('keeps every folder when a session list was lost while the drive was away', async () => {
    away();
    rmSync(join(configDir('1'), 'sessions.yaml'));
    await restart();
    sessionLists([]); // Helm writes a whole list as soon as a session changes
    back();
    expect((await restart()).orphans).toEqual([]);
    expect((await restart()).orphans).toEqual([]);
  });

  it('does not move while the drive is away, unless told to go on without; then a waiting purge is no obstacle and stays', async () => {
    away();
    await restart();
    bins[0].forget(bins[0].append(binEntry('gone')).id);
    await setting.choose(null);
    await restart();
    expect(setting.status()).toMatchObject({ unavailable: expect.any(String), problem: expect.stringContaining(root) });

    setting.continueWithoutOld();
    expect(bins[0].pendingPurgeJobs()).toHaveLength(1);
    await restart();
    expect(sessionTempRootProblem()).toBeNull();
    expect(setting.status()).toMatchObject({ isDefault: true, old: [root] });
    expect(bins[0].pendingPurgeJobs()).toHaveLength(1);
    expect(ensureSessionTempDir('open')).not.toBeNull();
    started.push('open');

    back();
    await cleanOldSessionTempRoots();
    expect(work(root, 'open')).toBe('work of open');
    expect(setting.status().old).toEqual([root]);
  });

  it('refuses to go on without while the bin holds an entry, or the folder is there', async () => {
    expect(() => setting.continueWithoutOld()).toThrow(/is there/);
    away();
    await restart();
    bins[1].append(binEntry('open'));
    expect(() => setting.continueWithoutOld()).toThrow(/recycle bin/);
  });

  it('moves the files after all when the drive is back at that start', async () => {
    away();
    await restart();
    setting.continueWithoutOld();
    back();
    await restart();
    expect(work(getSessionTempRoot(), 'open')).toBe('work of open');
    expect(getSessionTempRoot()).not.toBe(root);
  });

  it('is unknown when the setting is damaged: nothing is deleted, and starting over keeps every folder', async () => {
    const file = join(helm, 'session-temp.json');
    writeFileSync(file, '{"owner":');
    session('unlisted');
    mkdirSync(join(oldRoot, 'unlisted'));
    expect(await restart()).toMatchObject({ orphans: [], blocked: expect.stringContaining('damaged') });
    await expect(setting.choose(null)).rejects.toThrow(/damaged/);
    setting.continueWithoutOld();
    expect(setting.status()).toMatchObject({ unavailable: expect.any(String), next: { isDefault: true } });
    expect((await restart()).orphans).toEqual([]);
    expect(getSessionTempRoot()).toBe(oldRoot);
    expect(work(root, 'open')).toBe('work of open');
    expect(readdirSync(helm).some(name => name.startsWith('session-temp.json.damaged-'))).toBe(true);
  });
});
