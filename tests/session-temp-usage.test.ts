/** The size shown in the recycle bin window, over real folders and links. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureSessionTempDir, getSessionTempRoot, releaseSessionTempDir } from '../src/session/session-temp-dir.js';
import { measureSessionTempUsage } from '../src/session/session-temp-usage.js';

/** Mounting a volume needs admin rights. To Node it is a plain folder with another real path, so only that is faked. */
const mounts = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, realpath: async (path: string) => mounts.get(path) ?? real.realpath(path) };
});

const APP_DATA_VARS = ['APPDATA', 'XDG_CONFIG_HOME', 'HOME'] as const;
const TRASH = '.trash-01234567-89ab-cdef-0123-456789abcdef';
let appData: string;
let savedEnv: Array<string | undefined>;

beforeEach(() => {
  savedEnv = APP_DATA_VARS.map(name => process.env[name]);
  appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-stmp-size-')));
  for (const name of APP_DATA_VARS) process.env[name] = appData;
});

afterEach(() => {
  mounts.clear();
  APP_DATA_VARS.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[i];
  });
  rmSync(appData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function put(relative: string, bytes: number): string {
  const path = join(getSessionTempRoot(), relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes));
  return path;
}

describe('measureSessionTempUsage', () => {
  it('adds up nested files, and splits off the bin and what is being deleted', async () => {
    put('open/a.txt', 100);
    put('open/deep/er/b.txt', 20);
    put('Binned/sub/c.txt', 3_000);
    put('purging/d.txt', 400);
    put(`${TRASH}/e.txt`, 50_000);
    put('.keep.json', 7);
    expect(await measureSessionTempUsage({ binSessionIds: ['binned', 'no-folder'], purgingSessionIds: ['purging'] }))
      .toEqual({ totalBytes: 53_527, binBytes: 3_000, deletingBytes: 50_400 });
  });

  it('does not follow a link to a folder, inside a session folder or in place of one', async () => {
    const outside = join(appData, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'big.txt'), Buffer.alloc(9_000));
    put('one/a.txt', 10);
    symlinkSync(outside, join(getSessionTempRoot(), 'one', 'node_modules'), 'junction');
    symlinkSync(outside, join(getSessionTempRoot(), 'two'), 'junction');
    expect(await measureSessionTempUsage({ binSessionIds: ['one', 'two'] }))
      .toEqual({ totalBytes: 10, binBytes: 10, deletingBytes: 0 });
    expect(readFileSync(join(outside, 'big.txt'))).toHaveLength(9_000);
  });

  it('refuses a root that is a link', async () => {
    const outside = join(appData, 'outside');
    mkdirSync(outside);
    mkdirSync(dirname(getSessionTempRoot()), { recursive: true });
    symlinkSync(outside, getSessionTempRoot(), 'junction');
    await expect(measureSessionTempUsage({ binSessionIds: [] })).rejects.toThrow('not a real folder');
  });

  it('counts nothing of a mounted volume, in a session folder or in place of the root', async () => {
    const volume = join(appData, 'volume');
    mkdirSync(volume);
    writeFileSync(join(volume, 'big.txt'), Buffer.alloc(9_000));
    put('one/a.txt', 10);
    const inside = dirname(put('one/mounted/b.txt', 500));
    mounts.set(inside, volume);
    expect((await measureSessionTempUsage({ binSessionIds: [] })).totalBytes).toBe(10);
    mounts.set(getSessionTempRoot(), volume);
    await expect(measureSessionTempUsage({ binSessionIds: [] })).rejects.toThrow('leads somewhere else');
  });

  it('survives folders that vanish during the count', async () => {
    put('stays/a.txt', 5);
    for (let i = 0; i < 300; i++) put(`goes/dir${i}/f.txt`, 1);
    const counting = measureSessionTempUsage({ binSessionIds: ['goes'] });
    await new Promise(resolve => setImmediate(resolve));
    rmSync(join(getSessionTempRoot(), 'goes'), { recursive: true, force: true, maxRetries: 5 });
    const usage = await counting;
    expect(existsSync(join(getSessionTempRoot(), 'goes'))).toBe(false);
    expect(usage.binBytes).toBeLessThan(300);
    expect(usage.totalBytes).toBe(usage.binBytes + 5);
  });

  it('does not count a running session as part of the bin, though an older row of it is there', async () => {
    ensureSessionTempDir('restored');
    put('restored/a.txt', 30);
    try {
      expect(await measureSessionTempUsage({ binSessionIds: ['restored'] })).toMatchObject({ totalBytes: 30, binBytes: 0 });
    } finally {
      releaseSessionTempDir('restored');
    }
    expect(await measureSessionTempUsage({ binSessionIds: ['restored'] })).toMatchObject({ binBytes: 30 });
  });

  it('is zero when there is no root, and does not create one', async () => {
    expect(await measureSessionTempUsage({ binSessionIds: ['x'] })).toEqual({ totalBytes: 0, binBytes: 0, deletingBytes: 0 });
    expect(existsSync(getSessionTempRoot())).toBe(false);
  });

  it('leaves the event loop free while it counts', async () => {
    for (let i = 0; i < 400; i++) put(`many/d${i % 20}/f${i}`, 1);
    let turns = 0;
    const timer = setInterval(() => { turns += 1; }, 1);
    try {
      expect((await measureSessionTempUsage({ binSessionIds: [] })).totalBytes).toBe(400);
    } finally {
      clearInterval(timer);
    }
    expect(turns).toBeGreaterThan(0);
  });
});
