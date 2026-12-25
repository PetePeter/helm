/**
 * Which worktrees reach the user's trash folder, over real git: only those Helm checked or the user
 * discarded. The user empties that folder without looking, so everything else stays in the quarantine.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { branchExists, quarantineRoot, worktreePathFor, worktreeRegistered } from '../../src/session/factory-git.js';
import { TrashFolder, type TrashFolderDeps } from '../../src/session/trash-folder.js';
import { logger } from '../../src/utils/logger.js';
import { sh, trunkTeam } from './factory-harness.js';
import { holdDir } from './hold-dir.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 }); // the real retries against a lock alone take 9 s

let root: string;
let trashDir: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-factory-trash-')));
  trashDir = join(root, 'trash');
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

/** What was moved in; not the file a check of the folder writes for a moment. */
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter(name => !name.startsWith('.helm-check-')) : []);

/** The first rename into the trash folder says "other drive"; the rest are real. */
const otherDrive: TrashFolderDeps['rename'] = async (from, to) => {
  if (to.startsWith(trashDir) && !from.startsWith(trashDir)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  await rename(from, to);
};

/** A worker whose branch has landed by hand, so factory_cleanup has only the worktree and branch left to do. */
async function landed(deps: Partial<TrashFolderDeps> | null = {}) {
  const t = await trunkTeam();
  if (deps) t.h.service.setTrashFolder(new TrashFolder({ getPath: () => trashDir, protectedDirs: () => [t.h.workDir], ...deps }));
  const { path: dir, branch } = t.worker.worktree!;
  sh(t.h.workDir, 'merge', '--no-ff', '-q', '-m', 'merged by hand', branch);
  mkdirSync(join(dir, 'held'));
  return { ...t, dir, branch, quarantine: quarantineRoot(t.h.workDir), cleanup: () => t.h.service.factoryCleanup(undefined, t.worker.sessionId) };
}

describe.skipIf(process.platform !== 'win32')('a landed worktree a process still holds', () => {
  it('goes to the trash folder once it is free, its branch with it, and a junction target stays', async () => {
    const t = await landed();
    const modules = join(root, 'modules');
    mkdirSync(modules);
    writeFileSync(join(modules, 'precious.txt'), 'precious');
    appendFileSync(join(t.h.workDir, '.git', 'info', 'exclude'), '\nnode_modules\n');
    symlinkSync(modules, join(t.dir, 'node_modules'), 'junction');
    const holder = holdDir(join(t.dir, 'held'));
    try {
      expect((await t.cleanup()).ok).toBe(false);
      expect(await worktreeRegistered(t.h.workDir, t.dir)).toBe(false);
      expect(existsSync(join(t.dir, 'held'))).toBe(true);
      expect(await branchExists(t.h.workDir, t.branch)).toBe(true);
      expect(list(trashDir)).toEqual([]);
    } finally {
      await holder.release();
    }
    await vi.waitFor(async () => {
      expect(existsSync(t.dir)).toBe(false);
      expect(await branchExists(t.h.workDir, t.branch)).toBe(false);
    }, { timeout: 20_000, interval: 200 });
    expect(list(trashDir)).toEqual([expect.stringMatching(new RegExp(`^repo ${t.branch}-`))]);
    expect(list(t.quarantine)).toEqual([]);
    expect(readFileSync(join(modules, 'precious.txt'), 'utf8')).toBe('precious');
  });

  it.each([
    ['held an untracked file', true],
    ['has no trash folder set', false],
  ])('goes to the quarantine as before when it %s', async (_name, on) => {
    const t = await landed(on ? {} : null);
    if (on) writeFileSync(join(t.dir, 'notes.txt'), 'never committed');
    const holder = holdDir(join(t.dir, 'held'));
    try {
      expect((await t.cleanup()).ok).toBe(false);
    } finally {
      await holder.release();
    }
    await vi.waitFor(() => expect(existsSync(t.dir)).toBe(false), { timeout: 20_000, interval: 200 });
    expect(list(t.quarantine)).toHaveLength(1);
    expect(list(trashDir)).toEqual([]);
  });

  it('goes to the quarantine when a file was saved in it after the check', async () => {
    const t = await landed();
    const holder = holdDir(join(t.dir, 'held'));
    try {
      expect((await t.cleanup()).ok).toBe(false);
      writeFileSync(join(t.dir, 'held', 'late.txt'), 'saved after the check');
    } finally {
      await holder.release();
    }
    await vi.waitFor(() => expect(existsSync(t.dir)).toBe(false), { timeout: 20_000, interval: 200 });
    const [kept] = list(t.quarantine);
    expect(readFileSync(join(t.quarantine, kept, 'held', 'late.txt'), 'utf8')).toBe('saved after the check');
    expect(list(trashDir)).toEqual([]);
  });

  it('stays in the quarantine when the copy to another drive fails, and the log says where and why', async () => {
    const t = await landed({ rename: otherDrive, freeBytes: async () => 0 });
    const holder = holdDir(join(t.dir, 'held'));
    try { await t.cleanup(); } finally { await holder.release(); }
    await vi.waitFor(() => {
      const [kept] = list(t.quarantine);
      expect(kept).toBeDefined();
      expect(vi.mocked(logger.warn).mock.calls.flat().some(line => String(line).includes(join('repo.helm-worktrees-quarantine', kept)) && /free space.*does not try again/.test(String(line)))).toBe(true);
    }, { timeout: 20_000, interval: 200 });
    expect(list(trashDir)).toEqual([]);
  });

  it('is freed at once when the trash folder is on another drive, and copied after that', async () => {
    const t = await landed({ rename: otherDrive });
    const holder = holdDir(join(t.dir, 'held'));
    try { await t.cleanup(); } finally { await holder.release(); }
    await vi.waitFor(() => {
      expect(existsSync(t.dir)).toBe(false);
      expect(list(trashDir).filter(name => !name.endsWith('.partial'))).toHaveLength(1);
      expect(list(t.quarantine)).toEqual([]);
    }, { timeout: 20_000, interval: 200 });
  });
});

describe('what Helm did not check', () => {
  it('stays in the quarantine: an unknown leftover, and a worktree git let go of behind its back', async () => {
    const t = await landed();
    const stray = worktreePathFor(t.h.workDir, 'P-9-crashed');
    mkdirSync(stray);
    writeFileSync(join(stray, 'evidence.txt'), 'keep me');
    writeFileSync(join(t.dir, 'cart.txt'), 'edited, never committed');
    rmSync(join(t.h.workDir, '.git', 'worktrees', t.branch), { recursive: true, force: true });

    await t.cleanup();
    expect(list(t.quarantine)).toHaveLength(2);
    expect(list(trashDir)).toEqual([]);
  });

  it('a worktree git refuses to remove is not moved', async () => {
    const t = await landed();
    sh(t.h.workDir, 'worktree', 'lock', t.dir); // git refuses even a forced removal
    expect((await t.cleanup()).ok).toBe(false);
    expect(await worktreeRegistered(t.h.workDir, t.dir)).toBe(true);
    expect(existsSync(join(t.dir, 'cart.txt'))).toBe(true);
    expect(list(trashDir)).toEqual([]);
  });
});
