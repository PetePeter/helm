/**
 * Change of lead (docs/software-factory.md, "When the lead goes"): the next worker takes over the lead's
 * branch under its own name, so the other helpers, the review and the landing notice nothing.
 */
import { existsSync } from 'node:fs';
import type { PlanItem } from '../types/plan.js';
import type { SessionInfo } from '../types/session.js';
import {
  branchExists, branchTip, currentBranch, deleteBranchAt, git, isAncestor, isProjectWorktree, listWorktrees, mergeInProgress, pruneWorktrees, samePath, worktreePathFor,
} from './factory-git.js';
import { planHuddle } from './plan-huddle.js';

/**
 * Who leads next: the first joined worker by claim, once no live session is on the lead's branch. Null
 * while the lead (or its replacement after a CLI switch) is there, and once the plan is done.
 */
export function nextLead(plan: PlanItem, leadBranch: string, sessions: readonly SessionInfo[]): SessionInfo | null {
  if (plan.status === 'done' || sessions.some(s => s.factoryBranch === leadBranch)) return null;
  return planHuddle(plan, id => sessions.find(s => s.id === id)).members.find(s => s.factoryLeadBranch === leadBranch) ?? null;
}

/** Told to the next lead when the old one goes, and again with its role until it has taken over. */
export function nextLeadText(leadBranch: string): string {
  return `The lead of your huddle is gone: you lead the plan now. Its branch ${leadBranch} and everything merged into it are kept. `
    + 'Commit your work with factory_commit, then call factory_sync: it brings that branch into yours and then makes it your branch. '
    + 'If there are conflicts, resolve them, conclude with factory_commit and call factory_sync once more.';
}

/** The worktree the old lead left: the one with its branch, or its own folder when a handover was cut off after letting go of it. */
export async function leftLeadWorktree(repoDir: string, leadBranch: string, newLeadDir: string): Promise<string | null> {
  const others = (await listWorktrees(repoDir)).filter(w => !samePath(w.path, newLeadDir) && isProjectWorktree(w.path, repoDir));
  const left = others.find(w => w.branch === leadBranch) ?? others.find(w => !w.branch && samePath(w.path, worktreePathFor(repoDir, leadBranch)));
  return left?.path ?? null;
}

/** What only exists in a worktree: changed and new files, and a merge nobody concluded. Ignored files are build output. */
export async function uncommittedIn(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const paths = (await git(dir, ['status', '--porcelain', '--untracked-files=normal'])).split('\n').filter(Boolean).map(line => line.slice(3));
  return !paths.length && await mergeInProgress(dir) ? ['a merge that was not concluded'] : paths;
}

/**
 * Give the lead's branch to the joined worker in `dir`. Its branch must hold all of the lead's, so the
 * lead's only moves forward, to the commit `dir` already stands on: no file changes in any worktree.
 * Every step checks whether it was done before, so a handover that was cut off is finished by the next call.
 */
export async function moveLeadBranch(options: { repoDir: string; leadBranch: string; joinedBranch: string; dir: string }): Promise<void> {
  const { repoDir, leadBranch, joinedBranch, dir } = options;
  if (await currentBranch(dir) === leadBranch) return;
  if (!(await isAncestor(repoDir, leadBranch, joinedBranch))) throw new Error(`${joinedBranch} does not hold all of ${leadBranch}: nothing was handed over.`);
  await pruneWorktrees(repoDir);
  const from = await branchTip(repoDir, leadBranch);
  const to = await branchTip(repoDir, joinedBranch);
  const holder = (await listWorktrees(repoDir)).find(w => w.branch === leadBranch);
  if (holder) {
    if (!isProjectWorktree(holder.path, repoDir)) throw new Error(`${leadBranch} is checked out at ${holder.path}, which is not a worktree of Helm: nothing was handed over. Check out another branch there first.`);
    // Only HEAD lets go of the branch. A checkout would touch the index, and refuse over an open merge.
    await git(holder.path, ['update-ref', '--no-deref', 'HEAD', from]);
  }
  if (from !== to) await git(repoDir, ['update-ref', `refs/heads/${leadBranch}`, to, from]);
  await git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${leadBranch}`]);
}

/** Drop the new lead's old branch, once the lead's holds all of it. */
export async function dropJoinedBranch(repoDir: string, joinedBranch: string, leadBranch: string): Promise<void> {
  if (!(await branchExists(repoDir, joinedBranch))) return;
  const tip = await branchTip(repoDir, joinedBranch);
  if (await isAncestor(repoDir, joinedBranch, leadBranch)) await deleteBranchAt(repoDir, joinedBranch, tip);
}
