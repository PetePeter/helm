/** Real git, real temp repositories: nothing here is mocked. */
// Real git repositories: slow under a loaded full-suite run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { holdDir } from './hold-dir.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  git, branchExists, createWorktree, currentBranch, deleteMergedBranch, hasRemote, hasTrackedChanges, isAncestor, untrackedPaths, describePaths, mergeBranch,
  pushTargetBranch, pushTargetUrl, quarantineRoot, reconcileWorktreeDirs, removeWorktree, removeWorktreeWhenFree, worktreeMainCheckout, worktreePathFor, worktreeRegistered,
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

describe('hasRemote', () => {
  it('is false for a repository with no remote, true once one is added, and false outside a repository', async () => {
    expect(await hasRemote(repo)).toBe(false);
    sh(repo, 'remote', 'add', 'origin', join(root, 'nowhere.git'));
    expect(await hasRemote(repo)).toBe(true);
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(await hasRemote(plain)).toBe(false);
  });
});

describe('worktrees', () => {
  it('cuts a branch from the target into a worktree beside the repository', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path });
    expect(existsSync(join(path, 'a.txt'))).toBe(true);
    expect(await currentBranch(path)).toBe('P-0001-thing');
    expect(await worktreeRegistered(repo, path)).toBe(true);
    expect(path.startsWith(join(root, 'repo.helm-worktrees'))).toBe(true);
  });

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

  it('refuses a target branch that does not exist', async () => {
    await expect(createWorktree({ repoDir: repo, baseBranch: 'nope', branch: 'P-1-x', path: worktreePathFor(repo, 'P-1-x') })).rejects.toThrow(/Base branch "nope"/);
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

  it('caps a listed path set', () => {
    const paths = Array.from({ length: 25 }, (_, i) => `f${i}`);
    expect(describePaths(paths)).toMatch(/^f0, .*f19 and 5 more$/);
    expect(describePaths(['a', 'b'])).toBe('a, b');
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

  it('treats a branch that is already gone as done, so a retry is harmless', async () => {
    await expect(deleteMergedBranch(repo, 'never-existed', 'main')).resolves.toBeNull();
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

describe('worktreeMainCheckout', () => {
  it('finds the checkout a linked worktree belongs to, and nothing for an ordinary directory', async () => {
    const path = worktreePathFor(repo, 'P-0005-w');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0005-w', path });
    expect(worktreeMainCheckout(path)?.toLowerCase()).toBe(repo.toLowerCase());
    expect(worktreeMainCheckout(repo)).toBeNull();
    expect(worktreeMainCheckout(root)).toBeNull();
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

describe('pushTargetBranch', () => {
  it('pushes the target branch to its upstream and nothing else', async () => {
    const remote = join(root, 'remote.git');
    mkdirSync(remote);
    sh(remote, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', remote);
    sh(repo, 'push', '-q', '-u', 'origin', 'main');
    sh(repo, 'branch', 'unrelated');
    commitFile(repo, 'c.txt', 'c\n');

    expect(await pushTargetBranch(repo, 'main')).toEqual({ pushed: true, remote: 'origin', ref: 'refs/heads/main', url: remote });
    expect(sh(remote, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', 'main'));
    expect(sh(remote, 'branch', '--list')).not.toContain('unrelated');
  });

  it('reports a branch with no upstream as skipped rather than failing', async () => {
    expect(await pushTargetBranch(repo, 'main')).toMatchObject({ pushed: false, reason: expect.stringContaining('no upstream') });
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
    commitFile(repo, 'c.txt', 'c\n');

    sh(repo, 'remote', 'set-url', 'origin', evil);
    const outcome = await pushTargetBranch(repo, 'main', recorded);
    expect(outcome).toMatchObject({ pushed: false, reason: expect.stringContaining('now points at') });
    expect(sh(evil, 'branch', '--list')).toBe('');

    sh(repo, 'remote', 'set-url', 'origin', 'ext::sh -c "echo x"');
    await expect(pushTargetBranch(repo, 'main')).resolves.toMatchObject({ pushed: false, reason: expect.stringContaining('command transport') });
    sh(repo, 'remote', 'set-url', 'origin', good);
    await expect(pushTargetBranch(repo, 'main', recorded)).resolves.toMatchObject({ pushed: true, url: recorded });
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

  it('is a no-op when the project has no worktree root', async () => {
    expect(await reconcileWorktreeDirs(repo)).toEqual(clean);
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
