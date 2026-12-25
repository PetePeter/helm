/**
 * The git operations a Factory performs on a project's repository.
 *
 * Helm, not the models, owns worktrees, branches, merges and pushes: the hook
 * policy denies the raw commands to every factory role, so everything goes
 * through here. Arguments are always an argv array (never a shell string), and
 * names reach git only after the caller validated them.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveThroughLinks } from '../utils/sandbox-path-guard.mjs';
import { logger } from '../utils/logger.js';
import { lockingProcesses } from './file-locks.js';
import { cutLinks, messageOf, removeTree, withoutLinks } from './folder-tools.js';

const GIT_TIMEOUT_MS = 60_000;

export class GitError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
  }
}

/** The checkout a merge must land in is not in a state Helm may merge into (wrong branch, or tracked changes). */
export class CheckoutNotReadyError extends Error {
  constructor(message: string, readonly fix: string) {
    super(message);
  }
}

/**
 * Every git call Helm makes runs with these, so nothing the repository itself configures runs inside
 * Helm's process: a hook (core.hooksPath at the null device disables them; checked with git 2.51 for
 * Windows with both `NUL` and `/dev/null`), an fsmonitor command (git status runs it), or the ext::
 * transport (a "remote" that is a command). Only Helm's calls: a worker's own git is the hook policy's.
 */
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
export const HARDENED_GIT_CONFIG = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${NULL_DEVICE}`, '-c', 'protocol.ext.allow=never'];

export async function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile('git', [...HARDENED_GIT_CONFIG, ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      // A push that wants credentials must fail, not hang the main process.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error) reject(new GitError(`git ${args[0]} failed: ${(stderr || error.message).trim()}`, stderr));
      else resolvePromise(stdout);
    });
  });
}

export async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  try {
    await git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function currentBranch(dir: string): Promise<string | null> {
  const name = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  return name === 'HEAD' ? null : name;
}

/** True when the checkout has any git remote; false with none, or outside a repository (the New factory push default). */
export async function hasRemote(dir: string): Promise<boolean> {
  try {
    return (await git(dir, ['remote'])).trim() !== '';
  } catch {
    return false;
  }
}

/** Uncommitted changes to tracked files: what a merge of the branch would leave behind. Untracked files are not work. */
export async function hasTrackedChanges(dir: string): Promise<boolean> {
  return (await git(dir, ['status', '--porcelain', '--untracked-files=no'])).trim().length > 0;
}

/** Paths in `dir` that git does not track: untracked, and with `ignored` also ignored ones (directories collapsed). */
export async function untrackedPaths(dir: string, options: { ignored?: boolean } = {}): Promise<string[]> {
  const args = ['status', '--porcelain', '--untracked-files=normal', ...(options.ignored ? ['--ignored'] : [])];
  return (await git(dir, args)).split('\n')
    .filter(line => line.startsWith('?? ') || line.startsWith('!! '))
    .map(line => line.slice(3).trim());
}

/** A capped, human list of paths for a step detail: a node_modules-sized dir must not flood the event. */
export function describePaths(paths: string[], cap = 20): string {
  const shown = paths.slice(0, cap).join(', ');
  return paths.length > cap ? `${shown} and ${paths.length - cap} more` : shown;
}

/** Where a project's worktrees live: beside the repository, so the working tree itself is never touched. */
export function worktreeRoot(repoDir: string): string {
  const repo = resolve(repoDir);
  return join(dirname(repo), `${basename(repo)}.helm-worktrees`);
}

/** One name per repository, whatever the spelling of its path: what the repository lock and the sweep timers are keyed by. */
export function repoKey(repoDir: string): string {
  return normalize(worktreeRoot(repoDir));
}

/** A worktree Helm cut for this project: an existing directory directly under its worktree root. */
export function isProjectWorktree(dir: string, repoDir: string): boolean {
  return existsSync(dir) && samePath(dirname(dir), worktreeRoot(repoDir));
}

export function worktreePathFor(repoDir: string, name: string): string {
  return join(worktreeRoot(repoDir), name);
}

export async function registeredWorktrees(repoDir: string): Promise<string[]> {
  const listing = await git(repoDir, ['worktree', 'list', '--porcelain']);
  return listing.split('\n').filter(line => line.startsWith('worktree ')).map(line => normalize(line.slice('worktree '.length).trim()));
}

/** Off Windows, links are followed: git reports real paths, and macOS reaches even its temp folder through a link. */
function normalize(path: string): string {
  return process.platform === 'win32' ? resolve(path).toLowerCase() : resolveThroughLinks(path);
}

/** Registered worktrees as git reports them: path, branch (absent when detached) and whether `git worktree lock` holds it. */
export async function listWorktrees(repoDir: string): Promise<Array<{ path: string; branch?: string; locked?: true }>> {
  const listing = await git(repoDir, ['worktree', 'list', '--porcelain']);
  return listing.split(/\r?\n\r?\n/).map(block => {
    const lines = block.split(/\r?\n/);
    const path = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length).trim();
    const ref = lines.find(line => line.startsWith('branch '))?.slice('branch '.length).trim();
    const locked = lines.some(line => /^locked( |$)/.test(line));
    return path ? { path, ...(ref ? { branch: ref.replace(/^refs\/heads\//, '') } : {}), ...(locked ? { locked: true as const } : {}) } : null;
  }).filter((entry): entry is { path: string; branch?: string; locked?: true } => entry !== null);
}

/** Every local branch name. */
export async function localBranches(repoDir: string): Promise<string[]> {
  return (await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])).split(/\r?\n/).map(b => b.trim()).filter(Boolean);
}

/** The prefix the New factory form's "New branch" option fixes; the user types only the rest. */
export const NEW_FACTORY_BRANCH_PREFIX = 'feature/';

/**
 * Create `feature/<name>` at the checkout's HEAD for a new factory to target: local only, never
 * checked out and never pushed. Refuses an invalid name or one that already exists.
 */
export async function createFeatureBranch(repoDir: string, name: string): Promise<string> {
  const rest = name.trim().replace(/^feature\//, '');
  if (!rest) throw new Error('Enter a branch name');
  const branch = `${NEW_FACTORY_BRANCH_PREFIX}${rest}`;
  try {
    await git(repoDir, ['check-ref-format', '--branch', branch]);
  } catch {
    throw new Error(`"${branch}" is not a valid branch name`);
  }
  if (await branchExists(repoDir, branch)) throw new Error(`Branch ${branch} already exists`);
  await git(repoDir, ['branch', '--no-track', branch, 'HEAD']);
  return branch;
}

export async function worktreeRegistered(repoDir: string, path: string): Promise<boolean> {
  return (await registeredWorktrees(repoDir)).includes(normalize(path));
}

/**
 * Cut `branch` from `baseBranch` (the parent's branch) into a new worktree at `path`, or pick up
 * the work a force-closed factory kept: the branch already checked out at `path` is reused as is,
 * and a branch with no worktree is checked out at `path` again. `reused` says which happened.
 * Refuses a branch checked out anywhere else, or a path that holds another branch or stray files:
 * those mean a live owner.
 */
export async function createWorktree(options: { repoDir: string; baseBranch: string; branch: string; path: string }): Promise<{ reused: boolean }> {
  const { repoDir, baseBranch, branch, path } = options;
  if (!(await branchExists(repoDir, baseBranch))) throw new Error(`Base branch "${baseBranch}" does not exist in ${repoDir}`);
  if (await branchExists(repoDir, branch)) {
    await pruneWorktrees(repoDir);
    const holder = (await listWorktrees(repoDir)).find(w => w.branch === branch);
    if (holder) {
      if (normalize(holder.path) === normalize(path)) return { reused: true };
      throw new Error(`Branch "${branch}" already exists: it is checked out at ${holder.path}`);
    }
    if (existsSync(path) || await worktreeRegistered(repoDir, path)) throw new Error(`Worktree "${path}" already exists: another factory or an earlier worker owns it`);
    mkdirSync(dirname(path), { recursive: true });
    await git(repoDir, ['worktree', 'add', path, branch]);
    return { reused: true };
  }
  if (existsSync(path) || await worktreeRegistered(repoDir, path)) throw new Error(`Worktree "${path}" already exists: another factory or an earlier worker owns it`);
  mkdirSync(dirname(path), { recursive: true });
  await git(repoDir, ['worktree', 'add', '-b', branch, path, `refs/heads/${baseBranch}`]);
  return { reused: false };
}

/**
 * `git worktree remove`, with the links in the worktree cut first: git deletes through a junction and
 * empties what it points to, such as the main checkout's node_modules (P-3397). A worktree git refuses
 * to remove keeps its links.
 */
export async function removeWorktree(repoDir: string, path: string, options: { force?: boolean } = {}): Promise<void> {
  const remove = async () => { await git(repoDir, ['worktree', 'remove', ...(options.force ? ['--force'] : []), path]); };
  if (!existsSync(path)) return remove();
  if ((await listWorktrees(repoDir)).some(w => w.locked && normalize(w.path) === normalize(path))) throw new Error(`"${path}" is locked (git worktree lock)`);
  const refusal = options.force ? null : await plainRemovalRefusal(path);
  if (refusal) throw new Error(`"${path}" ${refusal}`);
  // Git deregisters a worktree once it has begun to delete it: what is left then is no place for links.
  const refused = () => worktreeRegistered(repoDir, path).catch(() => true);
  await withoutLinks(path, links => (options.force ? remove() : withCutLinksMarked(path, links, remove, refused)), refused);
}

/** Why git would refuse to remove this worktree without --force, or null. */
async function plainRemovalRefusal(dir: string): Promise<string | null> {
  if ((await git(dir, ['status', '--porcelain', '--untracked-files=normal'])).trim()) return 'contains modified or untracked files';
  return (await trackedPaths(dir, '160000')).some(rel => existsSync(join(dir, rel, '.git'))) ? 'contains submodules' : null;
}

/**
 * To git a committed link that was cut is a deleted file, over which it refuses a plain removal. Mark
 * exactly those as not checked out (skip-worktree), so that git still judges everything else itself.
 */
async function withCutLinksMarked(dir: string, cut: string[], remove: () => Promise<void>, refused: () => Promise<boolean>): Promise<void> {
  const committed = cut.length ? new Set(await trackedPaths(dir, '120000')) : new Set<string>();
  const marked = cut.map(link => relative(dir, link).replace(/\\/g, '/')).filter(rel => committed.has(rel));
  if (marked.length) await git(dir, ['update-index', '--skip-worktree', '--', ...marked]);
  try {
    await remove();
  } catch (error) {
    if (marked.length && await refused()) {
      await git(dir, ['update-index', '--no-skip-worktree', '--', ...marked])
        .catch(failure => logger.warn(`[Factory] ${dir}: could not take back the skip-worktree mark of ${describePaths(marked)}: ${messageOf(failure)}`));
    }
    throw error;
  }
}

/** Paths in the index with this file mode: 120000 for a link, 160000 for a submodule. */
async function trackedPaths(dir: string, mode: string): Promise<string[]> {
  return (await git(dir, ['ls-files', '-s', '-z'])).split('\0').filter(line => line.startsWith(`${mode} `)).map(line => line.slice(line.indexOf('\t') + 1));
}

/**
 * Remove a worktree and report what was there. Idempotent: a worktree that is not registered and
 * whose directory is gone is already removed. Windows keeps files locked for a moment after their
 * process dies, so a failure is retried with a growing delay (~9s with the defaults) before it is believed.
 *
 * `force` also drops untracked and ignored files, and finishes a removal git stopped halfway: git
 * deregisters the worktree before deleting it, so a lock part-way through strands a directory git no
 * longer knows, which only a direct delete can finish. The caller must have proved the branch landed
 * and the worktree free of tracked changes. The final error names the path that would not go and,
 * on Windows, the processes found holding it.
 */
export async function removeWorktreeWhenFree(repoDir: string, path: string, options: { tries?: number; delayMs?: number; force?: boolean } = {}): Promise<'removed' | 'absent'> {
  const tries = options.tries ?? 8;
  const delayMs = options.delayMs ?? 250;
  for (let attempt = 1; ; attempt++) {
    const registered = await worktreeRegistered(repoDir, path);
    if (!registered && !existsSync(path)) return 'absent';
    try {
      try {
        if (registered) await removeWorktree(repoDir, path, { force: options.force });
        else await pruneWorktrees(repoDir);
      } catch (error) {
        // Deregistered but not deleted: what is left is the forced removal's to finish.
        if (!options.force || await worktreeRegistered(repoDir, path)) throw error;
      }
      if (options.force && existsSync(path)) {
        await cutLinks(path);
        await removeTree(path); // not rmSync: in Electron that deletes through a junction
      }
      // git leaves the directory behind when a process held it, and prune never deletes one: an
      // EMPTY leftover goes here (rmdir refuses anything with content), so its name is reusable (UAT U25).
      if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path);
      if (!existsSync(path)) return 'removed';
      throw new Error(`"${path}" is still on disk after git removed it`);
    } catch (error) {
      if (attempt >= tries) throw await explainHeld(path, error);
      await new Promise(resolvePromise => setTimeout(resolvePromise, delayMs * attempt));
    }
  }
}

/** The removal error with the path that would not go and who holds it, when that can be found. */
async function explainHeld(dir: string, error: unknown): Promise<Error> {
  const base = error instanceof Error ? error : new Error(String(error));
  const code = (base as NodeJS.ErrnoException).code;
  const failed = (base as NodeJS.ErrnoException).path;
  if (!existsSync(dir)) return base;
  const file = failed && failed !== dir && existsSync(failed) && !statSync(failed).isDirectory() ? failed : undefined;
  const holders = await lockingProcesses({ file, dir });
  const where = failed && failed !== dir ? `; blocked at ${failed}${code ? ` (${code})` : ''}` : '';
  const who = holders.length ? `; held by ${holders.join(', ')}` : '; no holding process found (an editor, indexer or antivirus may have it open)';
  return new Error(`Could not remove ${dir}: ${base.message}${where}${who}`);
}

/** Is every commit of `ancestor` already in `descendant`? (`git merge-base --is-ancestor`: exit 1 is a plain no, anything else is an error.) */
export async function isAncestor(repoDir: string, ancestor: string, descendant: string): Promise<boolean> {
  return revIsAncestor(repoDir, `refs/heads/${ancestor}`, `refs/heads/${descendant}`);
}

async function revIsAncestor(repoDir: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(repoDir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    if (error instanceof GitError && !error.stderr.trim()) return false;
    throw error;
  }
}

export async function branchTip(repoDir: string, branch: string): Promise<string> {
  return (await git(repoDir, ['rev-parse', '--verify', `refs/heads/${branch}`])).trim();
}

/** On every squash landing: each branch that landed with it and the tip it had then, since a squash leaves no ancestry to prove it by. */
const LANDED_TRAILER = 'Helm-Landed';

/**
 * Is all of `branch` in `into`? Either its commits are, or `into` has the squash landing of exactly
 * its current tip. A branch that gained a commit after it landed is not landed. This is the one proof
 * on which anything is force-removed or deleted.
 */
export async function isLanded(repoDir: string, branch: string, into: string): Promise<boolean> {
  return await isAncestor(repoDir, branch, into) || await hasLandingTrailer(repoDir, branch, into);
}

/** Does `into` carry the squash landing of exactly the branch's current tip? Only Helm writes that trailer, so it also proves Helm made the branch. */
async function hasLandingTrailer(repoDir: string, branch: string, into: string): Promise<boolean> {
  const landing = `${branch} ${await branchTip(repoDir, branch)}`;
  const trailers = await git(repoDir, ['log', '--fixed-strings', `--grep=${LANDED_TRAILER}: ${landing}`, `--format=%(trailers:key=${LANDED_TRAILER},valueonly)`, `refs/heads/${into}`, '--']);
  return trailers.split('\n').some(line => line.trim() === landing);
}

/**
 * Delete a branch whose work has landed on `into`, and ONLY then; returns the tip it had, so it can be
 * restored. isLanded is the proof; without it nothing is deleted, so an unmerged branch can never be
 * thrown away by a retry or a stale record. A branch that is already gone is a success (null: retries
 * are idempotent). The delete names the tip that was read BEFORE the proof: a commit made in between
 * makes git refuse it. `git branch -d` cannot do that, and calls a squashed branch unmerged.
 */
export async function deleteMergedBranch(repoDir: string, branch: string, into: string): Promise<string | null> {
  if (!(await branchExists(repoDir, branch))) return null;
  const tip = await branchTip(repoDir, branch);
  if (!(await isLanded(repoDir, branch, into))) {
    throw new Error(`Branch "${branch}" is not merged into "${into}": it is kept, so no work is lost.`);
  }
  await deleteBranchAt(repoDir, branch, tip);
  return tip;
}

/** Delete a branch only while its tip is still `tip`. The caller has proved that nothing at that tip is lost. */
export async function deleteBranchAt(repoDir: string, branch: string, tip: string): Promise<void> {
  // update-ref, unlike `git branch`, would pull a branch out from under a checkout.
  const holder = (await listWorktrees(repoDir)).find(w => w.branch === branch);
  if (holder) throw new Error(`Branch "${branch}" is checked out at ${holder.path}: it is kept.`);
  await git(repoDir, ['update-ref', '-d', `refs/heads/${branch}`, tip]);
}

/** Does `dir` hold anything? A missing directory does not. */
export function hasContent(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).length > 0;
}

export interface BranchSweep {
  /** Deleted, with the tip each had: `git branch <branch> <tip>` brings one back. */
  deleted: { branch: string; tip: string }[];
  /** Plan branches left alone, and why. `failed`: git or the disk refused, so trying again later can help. */
  kept: { branch: string; reason: string; failed?: true }[];
}

/** The names Helm gives a plan's branch (`P-0012-title`). Any other branch is the user's: never looked at. */
const PLAN_BRANCH = /^P-\d+-/;

/**
 * Did Helm make this branch? Answered from git alone, since the session and its recycle bin entry may be
 * long gone: a squash landing of it, or a creation Helm recorded in the reflog. Helm cuts from the full
 * ref name (createWorktree); a branch made by hand (`git branch x main`) records the short one.
 */
async function madeByHelm(repoDir: string, branch: string, target: string): Promise<boolean> {
  if (await hasLandingTrailer(repoDir, branch, target)) return true;
  const entries = (await git(repoDir, ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`, '--'])).trim().split(/\r?\n/);
  return entries[entries.length - 1] === `branch: Created from refs/heads/${target}`;
}

/**
 * Delete the plan branches a merge could not (its worktree directory was locked) or that a stopped plan
 * left without work. One goes only when Helm made it, its work is on one of `targets`, no worktree has
 * it checked out, its directory is gone or EMPTY, no session is recorded on it (`inUse`), and no factory
 * lands on it. In doubt it stays, with the reason. Every fact is checked again right
 * before the delete. Must run inside the repo lock, which also keeps a branch that is being cut out of reach.
 */
export async function sweepLandedBranches(repoDir: string, options: { targets: readonly string[]; inUse: (branch: string, dir: string) => boolean }): Promise<BranchSweep> {
  const result: BranchSweep = { deleted: [], kept: [] };
  const all = await localBranches(repoDir);
  const branches = all.filter(name => PLAN_BRANCH.test(name));
  if (!branches.length) return result;
  const targets = options.targets.filter(target => all.includes(target));
  // Listed once: a git call per live worker would hold up every merge. It only ever decides to KEEP; deleteMergedBranch lists again.
  const checkedOut = new Map((await listWorktrees(repoDir)).map(w => [w.branch, w.path]));
  for (const branch of branches) {
    const dir = worktreePathFor(repoDir, branch);
    const used = (): string | null => {
      if (options.targets.includes(branch)) return 'a factory lands on it';
      if (options.inUse(branch, dir)) return 'a session works on it';
      if (checkedOut.has(branch)) return `checked out at ${checkedOut.get(branch)}`;
      return hasContent(dir) ? `${dir} still has files` : null;
    };
    try {
      const proof = used() ? null : await landedByHelm(repoDir, branch, targets);
      // Asked again: the proof takes several git calls, and a session may have started on the branch meanwhile.
      const reason = used() ?? (proof && 'missing' in proof ? proof.missing : null);
      if (reason || !proof || 'missing' in proof) {
        result.kept.push({ branch, reason: reason ?? 'it was in use a moment ago' });
        continue;
      }
      const tip = await deleteMergedBranch(repoDir, branch, proof.target);
      if (tip) result.deleted.push({ branch, tip });
    } catch (error) {
      result.kept.push({ branch, reason: error instanceof Error ? error.message : String(error), failed: true });
    }
  }
  return result;
}

/** The target that has all of the branch's work and proves Helm made it, or what is missing. */
async function landedByHelm(repoDir: string, branch: string, targets: readonly string[]): Promise<{ target: string } | { missing: string }> {
  let landed = false;
  for (const target of targets) {
    if (!(await isLanded(repoDir, branch, target))) continue;
    landed = true;
    if (await madeByHelm(repoDir, branch, target)) return { target };
  }
  return { missing: landed ? 'no proof that Helm made it' : `has work that is not on ${targets.join(' or ') || 'any factory target'}` };
}

/** Where orphaned worktree directories with content are moved: beside the worktree root, never deleted by Helm. */
export function quarantineRoot(repoDir: string): string {
  return `${worktreeRoot(repoDir)}-quarantine`;
}

/**
 * Move a leftover directory to the quarantine root, without its links: whoever deletes it later must not
 * delete through one. Throws while a process holds it or a link in it cannot be removed.
 */
export async function quarantineDir(repoDir: string, dir: string, now: Date = new Date()): Promise<string> {
  const to = join(quarantineRoot(repoDir), `${basename(dir)}-${now.toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(dirname(to), { recursive: true });
  await withoutLinks(dir, async links => {
    renameSync(dir, to);
    if (links.length) logger.info(`[Factory] Moved ${dir} to the quarantine without its links: ${describePaths(links)}`);
  });
  return to;
}

export interface WorktreeReconcile {
  /** Empty leftovers deleted. */
  removed: string[];
  /** Leftovers with content moved to the quarantine root (`files`: top-level entries kept). */
  quarantined: { from: string; to: string; files: string[] }[];
  /** Leftovers known to be safe to delete, moved by `moveDue`. Absent when there were none. */
  trashed?: { from: string; to: string }[];
  /** Leftovers a process still holds; the caller may retry shortly. */
  held: string[];
}

/**
 * Reconcile the project's worktree root with git: every directory under it that `git worktree list`
 * does not list, and that no live session works in (`inUse`), is an orphan (UAT U20, and the
 * non-empty leftovers a merge or crash strands). An EMPTY orphan is deleted; one with content is
 * MOVED to the quarantine root, never deleted, so retained evidence survives for the user to review.
 * `moveDue` is asked first: it moves a leftover that is known to be safe to delete to the user's trash
 * folder and returns where, returns null for any other, and throws while it cannot be moved.
 * Registered worktrees and in-use directories are never touched. Must run inside the repo lock.
 */
export async function reconcileWorktreeDirs(repoDir: string, options: { inUse?: (dir: string) => boolean; now?: () => Date; moveDue?: (dir: string) => Promise<string | null> } = {}): Promise<WorktreeReconcile> {
  const root = worktreeRoot(repoDir);
  const result: WorktreeReconcile = { removed: [], quarantined: [], held: [] };
  if (!existsSync(root)) return result;
  await pruneWorktrees(repoDir).catch(() => undefined); // registrations whose directory is gone
  const registered = new Set(await registeredWorktrees(repoDir));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const dir = join(root, entry.name);
    if (!entry.isDirectory() || registered.has(normalize(dir)) || options.inUse?.(dir)) continue;
    try {
      const files = readdirSync(dir);
      if (files.length === 0) {
        rmdirSync(dir); // fails on a non-empty directory: nothing with content is deleted
        result.removed.push(dir);
        continue;
      }
      if (linkedToLiveAdmin(dir)) continue; // git still knows it under another spelling of the path: never move it
      const trashed = await options.moveDue?.(dir);
      if (trashed) (result.trashed ??= []).push({ from: dir, to: trashed });
      else result.quarantined.push({ from: dir, to: await quarantineDir(repoDir, dir, options.now?.()), files });
    } catch (error) {
      if (!existsSync(dir)) continue;
      result.held.push(dir); // mostly a process that is still exiting
      logger.warn(`[Factory] Leftover ${dir} stays for now: ${messageOf(error)}`);
    }
  }
  return result;
}

/** A worktree's `.git` file points at its admin dir in the main repo; while that exists git still owns the worktree. */
function linkedToLiveAdmin(dir: string): boolean {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(dir, '.git'), 'utf8'));
    return !!match && existsSync(resolve(dir, match[1].trim()));
  } catch {
    return false; // no .git file (or a .git directory): not a linked worktree
  }
}

/** Drop the admin records of worktrees whose directory is gone. */
export async function pruneWorktrees(repoDir: string): Promise<void> {
  await git(repoDir, ['worktree', 'prune']);
}

export type MergeOutcome =
  | { merged: true; commit: string }
  | { merged: false; conflicts: string[] };

/**
 * Merge `branch` into `targetBranch` in the main checkout. That checkout must
 * already be on the target branch and clean: Helm never switches the user's
 * branch or merges over their uncommitted work. A conflict is returned, and the
 * merge is aborted so the checkout is exactly as it was.
 */
export async function mergeBranch(options: { repoDir: string; targetBranch: string; branch: string; message: string }): Promise<MergeOutcome> {
  // Fully qualified: a tag (or anything else) named like the branch must never be what `git merge <name>` picks.
  return mergeInto(options.repoDir, options.targetBranch, `refs/heads/${options.branch}`, options.message);
}

/** The checkout Helm lands in must be on the target branch with no tracked changes: Helm never switches it or lands over work in it. */
async function assertCheckoutReady(repoDir: string, targetBranch: string): Promise<void> {
  const onBranch = await currentBranch(repoDir);
  if (onBranch !== targetBranch) {
    throw new CheckoutNotReadyError(
      `The checkout at ${repoDir} is on "${onBranch ?? 'a detached HEAD'}", not the target branch "${targetBranch}".`,
      `switch ${repoDir} to "${targetBranch}" (git switch ${targetBranch})`,
    );
  }
  if ((await git(repoDir, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
    throw new CheckoutNotReadyError(
      `The checkout at ${repoDir} has uncommitted changes to tracked files.`,
      `commit or stash the uncommitted changes in ${repoDir} (git stash), so "${targetBranch}" can be merged into`,
    );
  }
}

/** Merge `rev` (a full ref or a commit) into the target branch, with mergeBranch's checks and its abort on a conflict. */
async function mergeInto(repoDir: string, targetBranch: string, rev: string, message: string): Promise<MergeOutcome> {
  await assertCheckoutReady(repoDir, targetBranch);
  try {
    await git(repoDir, ['merge', '--no-ff', '-m', message, rev]);
  } catch (error) {
    const conflicts = await unmergedPaths(repoDir).catch((): string[] => []);
    if (conflicts.length === 0) {
      await git(repoDir, ['merge', '--abort']).catch(() => undefined);
      throw error;
    }
    await git(repoDir, ['merge', '--abort']);
    return { merged: false, conflicts };
  }
  return { merged: true, commit: (await git(repoDir, ['rev-parse', 'HEAD'])).trim() };
}

/** Files git still holds as conflicted. */
async function unmergedPaths(dir: string): Promise<string[]> {
  return (await git(dir, ['diff', '-z', '--name-only', '--diff-filter=U'])).split('\0').filter(Boolean);
}

/**
 * Land `branch` on `targetBranch` in the main checkout as ONE commit. The branch must already contain
 * the target's tip (the caller checks it under the repository mutex), so the landed tree is the
 * branch's own tree and no merge, hence no conflict, can happen here. The commit is made first and the
 * checkout then fast-forwarded to it: a failure in between leaves the checkout as it was. Null when
 * the branch changes nothing, in which case nothing is committed. `merged` are branches merged into this
 * one earlier: those whose tip is in it are recorded as landed too.
 */
export async function landSquashed(options: { repoDir: string; targetBranch: string; branch: string; title: string; body: string; merged?: readonly string[] }): Promise<string | null> {
  const { repoDir, targetBranch, branch } = options;
  await assertCheckoutReady(repoDir, targetBranch);
  // One reading of the branch for both the tree and the trailer: a commit made in between would else be recorded as landed, and deleted with the branch.
  const tip = await branchTip(repoDir, branch);
  const treeOf = async (rev: string) => (await git(repoDir, ['rev-parse', '--verify', `${rev}^{tree}`])).trim();
  const tree = await treeOf(tip);
  if (tree === await treeOf(`refs/heads/${targetBranch}`)) return null;
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const landed = [`${LANDED_TRAILER}: ${branch} ${tip}`];
  for (const other of options.merged ?? []) {
    const otherTip = await branchTip(repoDir, other);
    if (await revIsAncestor(repoDir, otherTip, tip)) landed.push(`${LANDED_TRAILER}: ${other} ${otherTip}`);
  }
  const message = `${oneLine(options.title)}\n\n${oneLine(options.body)}\n\n${landed.join('\n')}`;
  const commit = (await git(repoDir, ['commit-tree', tree, '-p', `refs/heads/${targetBranch}`, '-m', message])).trim();
  await git(repoDir, ['merge', '--ff-only', commit]);
  return commit;
}

export type SyncOutcome = { outcome: 'up-to-date' | 'fast-forward' | 'merged'; sha: string } | { outcome: 'conflicts'; conflicts: string[] };

/**
 * Bring `from` into `branch`, which `dir` has checked out with no tracked changes: a fast-forward
 * when the branch has no commits of its own, else a merge commit, never a rebase. On a conflict the
 * merge stays in progress with `keepConflicts`; otherwise it is aborted and nothing changed.
 */
export async function syncBranch(options: { dir: string; branch: string; from: string; keepConflicts: boolean }): Promise<SyncOutcome> {
  const { dir, branch, from } = options;
  if (await isAncestor(dir, from, branch)) return { outcome: 'up-to-date', sha: await branchTip(dir, branch) };
  if (await isAncestor(dir, branch, from)) {
    await git(dir, ['merge', '--ff-only', `refs/heads/${from}`]);
    return { outcome: 'fast-forward', sha: await branchTip(dir, branch) };
  }
  try {
    await git(dir, ['merge', '--no-ff', '-m', `Merge ${from} into ${branch}`, `refs/heads/${from}`]);
  } catch (error) {
    const conflicts = await unmergedPaths(dir).catch((): string[] => []);
    if (conflicts.length && options.keepConflicts) return { outcome: 'conflicts', conflicts };
    const aborted = await git(dir, ['merge', '--abort']).then(() => true, () => false);
    if (!conflicts.length || !aborted) throw error;
    return { outcome: 'conflicts', conflicts };
  }
  return { outcome: 'merged', sha: await branchTip(dir, branch) };
}

/** Is a merge waiting to be concluded in this worktree? */
export async function mergeInProgress(dir: string): Promise<boolean> {
  return git(dir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).then(() => true, () => false);
}

/**
 * Files of the merge in progress that still hold conflict markers. Only files that conflicted are
 * read (resolve-undo remembers the ones already staged): a lookalike line elsewhere is content.
 */
export async function filesWithConflictMarkers(dir: string): Promise<string[]> {
  const staged = (await git(dir, ['ls-files', '-z', '--resolve-undo'])).split('\0').filter(Boolean).map(entry => entry.slice(entry.indexOf('\t') + 1));
  return [...new Set([...await unmergedPaths(dir), ...staged])].filter(path => {
    const file = join(dir, path);
    return existsSync(file) && statSync(file).isFile() && /^(?:<{7}|>{7})(?: |\r?$)/m.test(readFileSync(file, 'utf8'));
  });
}

export type PushOutcome = { pushed: true; remote: string; ref: string; url: string } | { pushed: false; reason: string };

/** The URL a push of `targetBranch` would go to (its tracked remote's push URL, rewrites applied), or null when it tracks none. */
export async function pushTargetUrl(repoDir: string, targetBranch: string): Promise<{ remote: string; mergeRef: string; url: string } | null> {
  const config = async (key: string) => (await git(repoDir, ['config', '--get', `branch.${targetBranch}.${key}`]).catch(() => '')).trim();
  const remote = await config('remote');
  const mergeRef = await config('merge');
  if (!remote || !mergeRef) return null;
  const url = (await git(repoDir, ['remote', 'get-url', '--push', remote]).catch(() => '')).trim();
  return url ? { remote, mergeRef, url } : null;
}

/** A "URL" that runs a command (ext::, fd::) or is not a plain remote location is never pushed to. */
const COMMAND_TRANSPORT = /^(?:ext|fd)::/i;

/** The remote `targetBranch` tracks, if Helm may talk to it: no upstream, a command transport or a repointed URL is a reason instead. */
async function trustedTarget(repoDir: string, targetBranch: string, expectedUrl?: string): Promise<{ remote: string; mergeRef: string; url: string } | { reason: string }> {
  const target = await pushTargetUrl(repoDir, targetBranch);
  if (!target) return { reason: `"${targetBranch}" has no upstream branch configured` };
  if (COMMAND_TRANSPORT.test(target.url)) return { reason: `remote "${target.remote}" is a command transport (${target.url.slice(0, 20)}...), which is never pushed to` };
  if (expectedUrl && target.url !== expectedUrl) {
    return { reason: `remote "${target.remote}" now points at ${target.url}, not the ${expectedUrl} Helm recorded for this factory: not pushing. Restore it, or save the factory again to accept the new URL.` };
  }
  return target;
}

/**
 * Push `targetBranch` to the branch it tracks. No upstream is a reported skip, not an error.
 * The push goes to the URL itself, and only if it is the URL Helm recorded (`expectedUrl`): a remote
 * whose URL was repointed since is not pushed to, whatever `branch.<x>.remote` now says.
 */
export async function pushTargetBranch(repoDir: string, targetBranch: string, expectedUrl?: string): Promise<PushOutcome> {
  const target = await trustedTarget(repoDir, targetBranch, expectedUrl);
  if ('reason' in target) return { pushed: false, reason: target.reason };
  await git(repoDir, ['push', target.url, `refs/heads/${targetBranch}:${target.mergeRef}`]);
  return { pushed: true, remote: target.remote, ref: target.mergeRef, url: target.url };
}

export type UpstreamOutcome = MergeOutcome | { merged: false; reason: string };

/**
 * Bring what the remote gained since into `targetBranch`, before a retried push: fetch the tracked
 * branch from the trusted URL and merge it (no-ff, never a rebase: landed merges are not rewritten).
 * Up to date is a merge with no commit. A conflict is aborted and returned, as with mergeBranch.
 */
export async function mergeUpstream(repoDir: string, targetBranch: string, expectedUrl?: string): Promise<UpstreamOutcome> {
  const target = await trustedTarget(repoDir, targetBranch, expectedUrl);
  if ('reason' in target) return { merged: false, reason: target.reason };
  await git(repoDir, ['fetch', '--no-tags', target.url, target.mergeRef]);
  const fetched = (await git(repoDir, ['rev-parse', 'FETCH_HEAD'])).trim();
  const missing = (await git(repoDir, ['rev-list', '--count', `refs/heads/${targetBranch}..${fetched}`])).trim();
  if (missing === '0') return { merged: true, commit: '' };
  return mergeInto(repoDir, targetBranch, fetched, `Merge ${target.remote} ${target.mergeRef} into ${targetBranch} before pushing`);
}

/** Same path, whatever its spelling: for comparing a session's workingDir with a worktree path. */
export function samePath(left: string, right: string): boolean {
  const canon = (path: string) => {
    try { return normalize(realpathSync.native(path)); } catch { return normalize(path); }
  };
  return canon(left) === canon(right);
}

/** The main checkout a linked worktree belongs to (the parent of the shared git dir), or null when `worktreeDir` is not a linked worktree. */
export function worktreeMainCheckout(worktreeDir: string): string | null {
  try {
    const dotGit = join(worktreeDir, '.git');
    if (!statSync(dotGit).isFile()) return null;
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    if (!pointer) return null;
    const adminDir = resolve(worktreeDir, pointer);
    const commonPointer = existsSync(join(adminDir, 'commondir')) ? readFileSync(join(adminDir, 'commondir'), 'utf8').trim() : '';
    const commonDir = commonPointer ? resolve(adminDir, commonPointer) : dirname(dirname(adminDir));
    return basename(commonDir) === '.git' ? dirname(commonDir) : null;
  } catch {
    return null;
  }
}
