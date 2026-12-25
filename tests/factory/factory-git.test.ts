/** Real git, real temp repositories: nothing here is mocked. */
// Real git repositories: slow under a loaded full-suite run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { holdDir } from './hold-dir.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  git, branchExists, createWorktree, currentBranch, deleteMergedBranch, hasTrackedChanges, isAncestor, untrackedPaths, mergeBranch,
  pushTargetBranch, pushTargetUrl, quarantineRoot, reconcileWorktreeDirs, removeWorktree, removeWorktreeWhenFree, worktreePathFor, worktreeRegistered,
} from '../../src/session/factory-git.js';

vi.setConfig({ testTimeout: 60_000 });

let root: string;
let repo: string;

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function commitFile(dir: string, file: string, content: string, message = `edit ${file}`) {
  writeFileSync(join(dir, file), content);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', message);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-factory-git-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'helm@test');
  sh(repo, 'config', 'user.name', 'Helm Test');
  sh(repo, 'config', 'core.autocrlf', 'false');
  commitFile(repo, 'a.txt', 'one\n', 'init');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('worktrees', () => {
  it('refuses a name another factory already owns, whether branch or path', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path });
    await expect(createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path: worktreePathFor(repo, 'other') })).rejects.toThrow(/Branch .* already exists/);
    sh(repo, 'branch', 'free-branch');
    await expect(createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0002-new', path })).rejects.toThrow(/Worktree .* already exists/);
    expect(await branchExists(repo, 'P-0002-new')).toBe(false);
  });

  it('reuses a kept branch: as is when checked out at the path, re-checked-out when its worktree is gone', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await expect(createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path })).resolves.toEqual({ reused: false });
    commitFile(path, 'work.txt', 'kept\n');
    await expect(createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path })).resolves.toEqual({ reused: true });
    await removeWorktreeWhenFree(repo, path, { tries: 1 });
    await expect(createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path })).resolves.toEqual({ reused: true });
    expect(readFileSync(join(path, 'work.txt'), 'utf8')).toBe('kept\n');
    expect(await currentBranch(path)).toBe('P-0001-thing');
  });

  // git reports real paths; macOS reaches its temp folder (/var) through a link, and so can any project.
  it.runIf(process.platform !== 'win32')('knows a worktree of a project reached through a symlink, also once its directory is gone', async () => {
    const linked = join(root, 'linked');
    symlinkSync(root, linked);
    const linkedRepo = join(linked, 'repo');
    const path = worktreePathFor(linkedRepo, 'P-0001-thing');
    const options = { repoDir: linkedRepo, baseBranch: 'main', branch: 'P-0001-thing', path };
    await createWorktree(options);
    expect(await worktreeRegistered(linkedRepo, path)).toBe(true);
    await expect(createWorktree(options)).resolves.toEqual({ reused: true });
    rmSync(path, { recursive: true });
    expect(await worktreeRegistered(linkedRepo, path)).toBe(true);
  });

  it('counts only tracked changes as uncommitted; untracked and ignored files are listed apart', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path });
    commitFile(path, '.gitignore', '__pycache__/\n');
    mkdirSync(join(path, '__pycache__'));
    writeFileSync(join(path, '__pycache__', 'x.pyc'), 'x');
    writeFileSync(join(path, 'new.txt'), 'x');
    expect(await hasTrackedChanges(path)).toBe(false);
    expect(await untrackedPaths(path)).toEqual(['new.txt']);
    expect((await untrackedPaths(path, { ignored: true })).sort()).toEqual(['__pycache__/', 'new.txt']);
    writeFileSync(join(path, 'a.txt'), 'changed');
    expect(await hasTrackedChanges(path)).toBe(true);
  });

  it('force-removes a worktree holding untracked files, which a plain remove refuses', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path });
    mkdirSync(join(path, '__pycache__'));
    writeFileSync(join(path, '__pycache__', 'x.pyc'), 'x');
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).rejects.toThrow();
    expect(await removeWorktreeWhenFree(repo, path, { force: true, tries: 1 })).toBe('removed');
    expect(existsSync(path)).toBe(false);
  });
});

describe('mergeBranch', () => {
  async function worker(name: string) {
    const path = worktreePathFor(repo, name);
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: name, path });
    return path;
  }

  it('merges onto the target in the main checkout, then the worktree and branch can go', async () => {
    const path = await worker('P-0001-thing');
    commitFile(path, 'b.txt', 'worker\n');
    const outcome = await mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0001-thing', message: 'Merge P-0001-thing' });
    expect(outcome).toMatchObject({ merged: true });
    expect(sh(repo, 'log', '-1', '--format=%s')).toBe('Merge P-0001-thing');
    expect(existsSync(join(repo, 'b.txt'))).toBe(true);
    const tip = sh(repo, 'rev-parse', 'P-0001-thing');
    await expect(deleteMergedBranch(repo, 'P-0001-thing', 'main')).rejects.toThrow(/is checked out at/);
    await removeWorktree(repo, path);
    await expect(deleteMergedBranch(repo, 'P-0001-thing', 'main')).resolves.toBe(tip);
    expect(existsSync(path)).toBe(false);
    expect(await branchExists(repo, 'P-0001-thing')).toBe(false);
  });

  it('returns a conflict, aborts the merge, and leaves worktree and branch in place', async () => {
    const path = await worker('P-0001-thing');
    commitFile(path, 'a.txt', 'worker version\n');
    commitFile(repo, 'a.txt', 'boss version\n');
    const outcome = await mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0001-thing', message: 'm' });
    expect(outcome).toEqual({ merged: false, conflicts: ['a.txt'] });
    expect(sh(repo, 'status', '--porcelain')).toBe('');
    expect(sh(repo, 'show', 'HEAD:a.txt')).toBe('boss version');
    expect(existsSync(path)).toBe(true);
    expect(await branchExists(repo, 'P-0001-thing')).toBe(true);
  });

  it('refuses when the main checkout is on another branch or has tracked changes', async () => {
    const path = await worker('P-0001-thing');
    commitFile(path, 'b.txt', 'w\n');
    sh(repo, 'checkout', '-q', '-b', 'side');
    await expect(mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0001-thing', message: 'm' })).rejects.toThrow(/is on "side"/);
    sh(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'a.txt'), 'dirty\n');
    await expect(mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0001-thing', message: 'm' })).rejects.toThrow(/uncommitted changes/);
  });
});

describe('deleting a merged branch', () => {
  async function worker(name: string) {
    const path = worktreePathFor(repo, name);
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: name, path });
    return path;
  }

  it('deletes a branch only once it is part of the branch it was merged into', async () => {
    const path = await worker('P-0001-thing');
    commitFile(path, 'b.txt', 'work\n');
    expect(await isAncestor(repo, 'P-0001-thing', 'main')).toBe(false);
    await expect(deleteMergedBranch(repo, 'P-0001-thing', 'main')).rejects.toThrow(/not merged into "main"/);
    expect(await branchExists(repo, 'P-0001-thing')).toBe(true);

    await mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0001-thing', message: 'm' });
    expect(await isAncestor(repo, 'P-0001-thing', 'main')).toBe(true);
    await removeWorktree(repo, path);
    await expect(deleteMergedBranch(repo, 'P-0001-thing', 'main')).resolves.toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('removeWorktreeWhenFree', () => {
  it('removes a worktree, and calls a second removal done instead of failing', async () => {
    const path = worktreePathFor(repo, 'P-0002-x');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0002-x', path });
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).resolves.toBe('removed');
    expect(existsSync(path)).toBe(false);
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).resolves.toBe('absent');
  });

  it('prunes the records of a worktree whose directory was deleted from under git', async () => {
    const path = worktreePathFor(repo, 'P-0003-y');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0003-y', path });
    rmSync(path, { recursive: true, force: true });
    expect(await worktreeRegistered(repo, path)).toBe(true);
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).resolves.toBe('removed');
    expect(await worktreeRegistered(repo, path)).toBe(false);
  });

  it('refuses a worktree with uncommitted work, keeping it', async () => {
    const path = worktreePathFor(repo, 'P-0004-z');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0004-z', path });
    writeFileSync(join(path, 'wip.txt'), 'x');
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1, delayMs: 1 })).rejects.toThrow();
    expect(existsSync(join(path, 'wip.txt'))).toBe(true);
  });
});

describe('Helm names branches by their full ref', () => {
  it('merges the branch, not a tag that someone named like it', async () => {
    const path = worktreePathFor(repo, 'P-0007-ambiguous');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0007-ambiguous', path });
    commitFile(path, 'real.txt', 'branch work\n');
    commitFile(repo, 'decoy.txt', 'decoy\n');
    sh(repo, 'tag', 'P-0007-ambiguous', 'HEAD'); // a tag with the branch's name, pointing at something else
    await mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0007-ambiguous', message: 'm' });
    expect(existsSync(join(repo, 'real.txt'))).toBe(true);
  });

  it('cuts a worktree from the base BRANCH even when a tag has its name', async () => {
    commitFile(repo, 'later.txt', 'later\n');
    sh(repo, 'tag', 'main', 'HEAD~1');
    const path = worktreePathFor(repo, 'P-0008-from-base');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0008-from-base', path });
    expect(existsSync(join(path, 'later.txt'))).toBe(true);
  });
});

describe('pushTargetBranch pushes only to the URL Helm recorded', () => {
  it('refuses a remote that was repointed, leaving the new target untouched, and never pushes to a command transport', async () => {
    const good = join(root, 'good.git');
    const evil = join(root, 'evil.git');
    for (const dir of [good, evil]) { mkdirSync(dir); sh(dir, 'init', '-q', '--bare', '-b', 'main'); }
    sh(repo, 'remote', 'add', 'origin', good);
    sh(repo, 'push', '-q', '-u', 'origin', 'main');
    const recorded = (await pushTargetUrl(repo, 'main'))!.url;
    sh(repo, 'branch', 'unrelated');
    commitFile(repo, 'c.txt', 'c\n');

    sh(repo, 'remote', 'set-url', 'origin', evil);
    const outcome = await pushTargetBranch(repo, 'main', recorded);
    expect(outcome).toMatchObject({ pushed: false, reason: expect.stringContaining('now points at') });
    expect(sh(evil, 'branch', '--list')).toBe('');

    sh(repo, 'remote', 'set-url', 'origin', 'ext::sh -c "echo x"');
    await expect(pushTargetBranch(repo, 'main')).resolves.toMatchObject({ pushed: false, reason: expect.stringContaining('command transport') });
    sh(repo, 'remote', 'set-url', 'origin', good);
    await expect(pushTargetBranch(repo, 'main', recorded)).resolves.toMatchObject({ pushed: true, url: recorded });
    expect(sh(good, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', 'main'));
    expect(sh(good, 'branch', '--list')).not.toContain('unrelated'); // the target branch and nothing else
  });

  it('follows a pushurl, and compares what it would really push to', async () => {
    const good = join(root, 'good.git');
    const mirror = join(root, 'mirror.git');
    for (const dir of [good, mirror]) { mkdirSync(dir); sh(dir, 'init', '-q', '--bare', '-b', 'main'); }
    sh(repo, 'remote', 'add', 'origin', good);
    sh(repo, 'push', '-q', '-u', 'origin', 'main');
    const recorded = (await pushTargetUrl(repo, 'main'))!.url;
    sh(repo, 'config', 'remote.origin.pushurl', mirror);
    await expect(pushTargetBranch(repo, 'main', recorded)).resolves.toMatchObject({ pushed: false });
  });
});

describe("Helm's own git calls run nothing the repository configures", () => {
  // A worker that gets a hook or a config key into the shared repository would otherwise have it run by Helm, outside any sandbox.
  function plant(): string {
    const marker = join(root, 'marker.txt').replace(/\\/g, '/');
    const script = (name: string) => {
      writeFileSync(name, `#!/bin/sh\necho ran >> "${marker}"\n`);
      return name;
    };
    for (const hook of ['post-commit', 'post-merge', 'pre-commit', 'pre-merge-commit', 'commit-msg', 'post-checkout', 'reference-transaction']) {
      script(join(repo, '.git', 'hooks', hook));
    }
    const fsmonitor = script(join(root, 'fsmonitor.sh')).replace(/\\/g, '/');
    sh(repo, 'config', 'core.fsmonitor', fsmonitor);
    return marker;
  }
  const ran = (marker: string) => existsSync(marker) ? readFileSync(marker, 'utf8') : '';

  it('does not run repository hooks or an fsmonitor command for status, worktree add or merge', async () => {
    const marker = plant();
    const path = worktreePathFor(repo, 'P-0009-hooked');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0009-hooked', path });
    // The work itself is committed by the worker with its own git; only Helm's calls are under test.
    writeFileSync(join(path, 'b.txt'), 'w\n');
    const quiet = (...args: string[]) => sh(path, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args);
    quiet('add', '-A');
    quiet('commit', '-q', '-m', 'work');
    await git(repo, ['status', '--porcelain']);
    expect(await hasTrackedChanges(path)).toBe(false);
    await mergeBranch({ repoDir: repo, targetBranch: 'main', branch: 'P-0009-hooked', message: 'm' });
    await removeWorktree(repo, path);
    expect(ran(marker)).toBe('');
  });

  it('refuses the ext:: transport, which runs a command as a "remote"', async () => {
    writeFileSync(join(root, 'ext-marker.txt'), '');
    await expect(git(repo, ['ls-remote', `ext::sh -c "echo ran > ${join(root, 'ext-ran.txt').replace(/\\/g, '/')}"`])).rejects.toThrow();
    expect(existsSync(join(root, 'ext-ran.txt'))).toBe(false);
  });
});

describe('reconcileWorktreeDirs (UAT U20, orphan quarantine)', () => {
  const clean = { removed: [], quarantined: [], held: [] };

  it('deletes empty orphans, quarantines orphans with content, leaves registered and in-use dirs alone', async () => {
    const live = worktreePathFor(repo, 'P-1-live');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-1-live', path: live });
    const empty = worktreePathFor(repo, 'S-done');
    mkdirSync(empty);
    const orphan = worktreePathFor(repo, 'P-2-crashed');
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'evidence.txt'), 'keep me');
    const inUse = worktreePathFor(repo, 'review-P-3');
    mkdirSync(inUse);
    writeFileSync(join(inUse, 'x.txt'), 'x');

    const result = await reconcileWorktreeDirs(repo, { inUse: dir => dir === inUse, now: () => new Date('2026-01-02T03:04:05.000Z') });

    const to = join(quarantineRoot(repo), 'P-2-crashed-2026-01-02T03-04-05-000Z');
    expect(result).toEqual({ removed: [empty], quarantined: [{ from: orphan, to, files: ['evidence.txt'] }], held: [] });
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(join(to, 'evidence.txt'), 'utf8')).toBe('keep me');
    expect(existsSync(live)).toBe(true);
    expect(existsSync(join(inUse, 'x.txt'))).toBe(true);
  });

  it('never moves a directory whose .git still points at a live admin dir, whatever git lists', async () => {
    const dir = worktreePathFor(repo, 'P-5-alias');
    mkdirSync(dir, { recursive: true });
    const admin = join(repo, '.git', 'worktrees', 'P-5-alias');
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(dir, '.git'), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, 'gitdir'), `${join(dir, '.git')}\n`); // so git worktree prune keeps it
    expect(await reconcileWorktreeDirs(repo)).toEqual(clean);
    expect(existsSync(join(dir, '.git'))).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('reports a directory a live process still holds, and removes it once the process is gone (UAT U25)', async () => {
    const stray = worktreePathFor(repo, 'review-P-1-x');
    mkdirSync(stray, { recursive: true });
    const holder = holdDir(stray);
    expect(await reconcileWorktreeDirs(repo)).toEqual({ ...clean, held: [stray] });
    await holder.release();
    expect(await reconcileWorktreeDirs(repo)).toEqual({ ...clean, removed: [stray] });
  });
});

describe('removeWorktreeWhenFree on a leftover directory git no longer lists (UAT U25)', () => {
  it('removes an EMPTY leftover, so its name can be checked out again', async () => {
    const path = worktreePathFor(repo, 'review-P-1');
    mkdirSync(path, { recursive: true });
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).resolves.toBe('removed');
    expect(existsSync(path)).toBe(false);
  });

  it('never deletes a leftover with content in it', async () => {
    const path = worktreePathFor(repo, 'review-P-2');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'keep.txt'), 'x');
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).rejects.toThrow(/still on disk/);
    expect(existsSync(join(path, 'keep.txt'))).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('matches a registered worktree whatever the case of the path (Windows)', async () => {
    const path = worktreePathFor(repo, 'review-P-Case');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-Case', path });
    expect(await worktreeRegistered(repo, path.toLowerCase())).toBe(true);
    expect(await reconcileWorktreeDirs(repo)).toEqual({ removed: [], quarantined: [], held: [] });
    await expect(removeWorktreeWhenFree(repo, path.toLowerCase(), { tries: 1 })).resolves.toBe('removed');
    expect(existsSync(path)).toBe(false);
  });
});

/** A real directory symlink needs a privilege on Windows that a junction does not. */
const canSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-symlink-probe-'));
  try {
    symlinkSync(dir, join(dir, 'link'), 'dir');
    unlinkSync(join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** The path of the Electron binary, or null where it was not downloaded. */
const electronBinary = (() => {
  try {
    const path = createRequire(import.meta.url)('electron') as unknown;
    return typeof path === 'string' && existsSync(path) ? path : null;
  } catch {
    return null;
  }
})();

describe('links in a worktree (P-3397: a removal emptied the real node_modules)', () => {
  let target: string;
  let path: string;

  const targetIsWhole = () => expect(readdirSync(target, { recursive: true }).map(String).sort()).toEqual(['.bin', join('.bin', 'run'), 'pkg', join('pkg', 'index.js')]);
  /** At the root and nested, as a monorepo has them. */
  const linkIn = (dir: string) => {
    mkdirSync(join(dir, 'packages', 'one'), { recursive: true });
    for (const link of [join(dir, 'node_modules'), join(dir, 'packages', 'one', 'node_modules')]) symlinkSync(target, link, 'junction');
  };

  beforeEach(async () => {
    target = join(root, 'target');
    for (const file of [['pkg', 'index.js'], ['.bin', 'run']]) {
      mkdirSync(join(target, file[0]), { recursive: true });
      writeFileSync(join(target, ...file), 'real');
    }
    // No trailing slash: on POSIX the link is a file to git.
    commitFile(repo, '.gitignore', 'node_modules\n');
    path = worktreePathFor(repo, 'P-0009-linked');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0009-linked', path });
  });

  it.each([true, false])('removes the worktree and leaves what its links point to alone (force: %s)', async (force) => {
    linkIn(path);
    await expect(removeWorktreeWhenFree(repo, path, { force, tries: 1 })).resolves.toBe('removed');
    expect(existsSync(path)).toBe(false);
    targetIsWhole();
  });

  it.runIf(process.platform === 'win32')('leaves the target alone while a process holds the worktree, and on the retry that finishes it', async () => {
    linkIn(path);
    const holder = holdDir(join(path, 'packages'));
    try {
      await holder.held;
      await expect(removeWorktreeWhenFree(repo, path, { force: true, tries: 1 })).rejects.toThrow();
      targetIsWhole();
    } finally {
      await holder.release();
    }
    await expect(removeWorktreeWhenFree(repo, path, { force: true })).resolves.toBe('removed');
    targetIsWhole();
  });

  it('keeps the links of a worktree git would refuse to remove: with work in it, or locked', async () => {
    linkIn(path);
    writeFileSync(join(path, 'wip.txt'), 'x');
    await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).rejects.toThrow(/modified or untracked/);
    expect(existsSync(join(path, 'node_modules', 'pkg'))).toBe(true);

    sh(repo, 'worktree', 'lock', '--reason', 'busy', path);
    await expect(removeWorktreeWhenFree(repo, path, { force: true, tries: 1 })).rejects.toThrow(/locked/);
    expect(existsSync(join(path, 'node_modules', 'pkg'))).toBe(true);
    targetIsWhole();
  });

  it.runIf(process.platform === 'win32')('deletes nothing and names the link when one cannot be removed', async () => {
    linkIn(path);
    const parent = join(path, 'packages', 'one');
    const link = join(parent, 'node_modules');
    const icacls = (...args: string[]) => execFileSync('icacls', args, { stdio: 'ignore' });
    icacls(link, '/deny', '*S-1-1-0:(DE)', '/L');
    icacls(parent, '/deny', '*S-1-1-0:(DC)');
    try {
      const failure = await removeWorktreeWhenFree(repo, path, { force: true, tries: 1 }).then(() => null, (error: Error) => error);
      expect(failure?.message).toContain(link);
      expect(existsSync(join(path, 'node_modules', 'pkg'))).toBe(true); // cut before the one that failed: put back
      expect(existsSync(join(path, 'a.txt'))).toBe(true);
      expect(await worktreeRegistered(repo, path)).toBe(true);
      targetIsWhole();
    } finally {
      icacls(parent, '/remove:d', '*S-1-1-0');
      icacls(link, '/remove:d', '*S-1-1-0', '/L');
    }
  });

  it('leaves a file written after the check to git, which refuses a plain removal; the links come back', async () => {
    linkIn(path);
    const late = join(path, 'late.txt');
    const timer = setInterval(() => {
      if (existsSync(join(path, 'packages', 'one', 'node_modules'))) return;
      clearInterval(timer);
      if (existsSync(path)) writeFileSync(late, 'work');
    }, 1);
    try {
      await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).rejects.toThrow(/modified or untracked/);
    } finally {
      clearInterval(timer);
    }
    expect(readFileSync(late, 'utf8')).toBe('work');
    expect(existsSync(join(path, 'packages', 'one', 'node_modules', 'pkg'))).toBe(true);
    targetIsWhole();
  });

  it.runIf(process.platform === 'win32')('puts the links of an orphan back when it cannot be moved', async () => {
    const orphan = worktreePathFor(repo, 'P-0012-held');
    linkIn(orphan);
    const holder = holdDir(join(orphan, 'packages'));
    try {
      await holder.held;
      expect((await reconcileWorktreeDirs(repo)).held).toEqual([orphan]);
      expect(existsSync(join(orphan, 'node_modules', 'pkg'))).toBe(true);
    } finally {
      await holder.release();
    }
    targetIsWhole();
  });

  it('moves an orphan to the quarantine without its links', async () => {
    const orphan = worktreePathFor(repo, 'P-0010-orphan');
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'evidence.txt'), 'keep me');
    linkIn(orphan);
    const { quarantined } = await reconcileWorktreeDirs(repo);
    expect(quarantined.map(q => q.from)).toEqual([orphan]);
    expect(readdirSync(quarantined[0].to, { recursive: true }).map(String).sort()).toEqual(['evidence.txt', 'packages', join('packages', 'one')]);
    targetIsWhole();
  });

  describe('a link that is committed', () => {
    /** Committed by its mode alone, so it needs no privilege: git checks it out as a plain file where it may not make links. */
    const commitLink = () => { // not checked out by this: missing, as after a cut
      writeFileSync(join(root, 'link-text'), '../target');
      const blob = sh(path, 'hash-object', '-w', join(root, 'link-text'));
      sh(path, 'update-index', '--add', '--cacheinfo', `120000,${blob},linked`);
      sh(path, 'commit', '-q', '-m', 'a link');
    };

    it('and that the user deleted is work: a plain removal is refused', async () => {
      commitLink();
      linkIn(path);
      await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).rejects.toThrow(/modified or untracked/);
      expect(existsSync(join(path, 'node_modules', 'pkg'))).toBe(true);
      targetIsWhole();
    });

    it('and that Helm cut and marked does not stop a plain removal', async () => {
      commitLink();
      sh(path, 'update-index', '--skip-worktree', '--', 'linked');
      await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).resolves.toBe('removed');
    });

    it.runIf(canSymlink)('is cut, and the plain removal goes through', async () => {
      sh(repo, 'config', 'core.symlinks', 'true');
      commitLink();
      symlinkSync(target, join(path, 'elsewhere'), 'dir');
      sh(path, 'add', 'elsewhere');
      sh(path, 'commit', '-q', '-m', 'a real link');
      sh(path, 'checkout', '--', 'linked');
      await expect(removeWorktreeWhenFree(repo, path, { tries: 1 })).resolves.toBe('removed');
      targetIsWhole();
    });
  });

  // Helm runs in Electron, whose rmSync deletes through a junction where the Node of these tests does not.
  it.runIf(electronBinary)('leaves the target alone in Electron\'s own Node, also for a leftover git no longer lists', async () => {
    linkIn(path);
    const leftover = worktreePathFor(repo, 'P-0011-leftover');
    linkIn(leftover);
    const { build } = await import('esbuild');
    const bundle = join(root, 'factory-git.cjs');
    await build({
      stdin: {
        contents: `import { removeWorktreeWhenFree } from './src/session/factory-git.ts';
          const [repo, ...paths] = process.argv.slice(2);
          (async () => { for (const path of paths) console.log(await removeWorktreeWhenFree(repo, path, { force: true, tries: 1 })); })()
            .then(() => process.exit(0), error => { console.error(error); process.exit(1); });`,
        resolveDir: resolve(__dirname, '../..'), loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent',
      define: { 'import.meta.url': JSON.stringify('file:///C:/helm-test/factory-git.js') },
    });
    const out = execFileSync(electronBinary!, [bundle, repo, path, leftover], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VITEST: '1' } });
    expect(out.match(/^removed$/gm)).toHaveLength(2);
    expect([existsSync(path), existsSync(leftover)]).toEqual([false, false]);
    targetIsWhole();
  });
});
