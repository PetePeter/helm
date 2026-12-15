/** Real git, real temp repositories: nothing here is mocked. */
// Real git repositories: slow under a loaded full-suite run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  worktreeWritableGitDirs, branchExists, createWorktree, currentBranch, deleteMergedBranch, hasUncommittedChanges, isAncestor, mergeBranch,
  pushTargetBranch, removeWorktree, removeWorktreeWhenFree, worktreeMainCheckout, worktreePathFor, worktreeRegistered,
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

  it('refuses a target branch that does not exist', async () => {
    await expect(createWorktree({ repoDir: repo, baseBranch: 'nope', branch: 'P-1-x', path: worktreePathFor(repo, 'P-1-x') })).rejects.toThrow(/Base branch "nope"/);
  });

  it('sees tracked edits and untracked files as uncommitted, and clean after a commit', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path });
    expect(await hasUncommittedChanges(path)).toBe(false);
    writeFileSync(join(path, 'new.txt'), 'x');
    expect(await hasUncommittedChanges(path)).toBe(true);
    sh(path, 'add', '-A'); sh(path, 'commit', '-q', '-m', 'add');
    expect(await hasUncommittedChanges(path)).toBe(false);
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
    await removeWorktree(repo, path);
    await expect(deleteMergedBranch(repo, 'P-0001-thing', 'main')).resolves.toBe('deleted');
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
    await expect(deleteMergedBranch(repo, 'P-0001-thing', 'main')).resolves.toBe('deleted');
  });

  it('treats a branch that is already gone as done, so a retry is harmless', async () => {
    await expect(deleteMergedBranch(repo, 'never-existed', 'main')).resolves.toBe('absent');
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

describe('pushTargetBranch', () => {
  it('pushes the target branch to its upstream and nothing else', async () => {
    const remote = join(root, 'remote.git');
    mkdirSync(remote);
    sh(remote, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', remote);
    sh(repo, 'push', '-q', '-u', 'origin', 'main');
    sh(repo, 'branch', 'unrelated');
    commitFile(repo, 'c.txt', 'c\n');

    expect(await pushTargetBranch(repo, 'main')).toEqual({ pushed: true, remote: 'origin', ref: 'refs/heads/main' });
    expect(sh(remote, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', 'main'));
    expect(sh(remote, 'branch', '--list')).not.toContain('unrelated');
  });

  it('reports a branch with no upstream as skipped rather than failing', async () => {
    expect(await pushTargetBranch(repo, 'main')).toMatchObject({ pushed: false, reason: expect.stringContaining('no upstream') });
  });
});

describe('worktreeWritableGitDirs', () => {
  it('names the admin dir and the shared objects, refs and logs of a linked worktree, but never hooks or config', async () => {
    const path = worktreePathFor(repo, 'P-0001-thing');
    await createWorktree({ repoDir: repo, baseBranch: 'main', branch: 'P-0001-thing', path });
    const dirs = worktreeWritableGitDirs(path).map(dir => dir.replace(/\\/g, '/').toLowerCase());
    const common = join(repo, '.git').replace(/\\/g, '/').toLowerCase();
    expect(dirs).toEqual([`${common}/worktrees/p-0001-thing`, `${common}/objects`, `${common}/refs`, `${common}/logs`]);
    expect(dirs.some(dir => /hooks|config/.test(dir))).toBe(false);
  });

  it('is empty for the main checkout and for a plain directory', () => {
    expect(worktreeWritableGitDirs(repo)).toEqual([]);
    expect(worktreeWritableGitDirs(root)).toEqual([]);
  });
});
