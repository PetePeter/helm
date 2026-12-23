/**
 * A huddle: several workers on one plan (docs/software-factory.md, "Huddles"). Who is on a plan is its
 * list of claiming sessions, and the first of them leads; nothing else records it, so the plan card, the
 * factory and the plan's chat cannot disagree.
 */
import type { PlanItem } from '../types/plan.js';
import type { SessionInfo } from '../types/session.js';
import { branchExists, branchTip, describePaths, git, isAncestor, localBranches } from './factory-git.js';
import { normalizePlanClaims } from './plan-persistence.js';

/** The lead included. */
export const HUDDLE_MAX_WORKERS = 3;

export interface PlanHuddle {
  /** The first live claimant; null when nobody is on the plan. */
  lead: SessionInfo | null;
  /** Every live session on the plan, lead first, in the order they claimed it. */
  members: SessionInfo[];
}

/** Who is on a plan, and who leads: the one answer for every caller. */
export function planHuddle(plan: PlanItem, getSession: (sessionId: string) => SessionInfo | null | undefined): PlanHuddle {
  const members = (normalizePlanClaims(plan).sessionClaims ?? [])
    .map(claim => getSession(claim.sessionId))
    .filter((session): session is SessionInfo => !!session);
  return { lead: members[0] ?? null, members };
}

/**
 * The worker a new one joins, or a refusal. Without `join`, a plan with a live worker takes no second
 * one: that is accidental double work. `workers` are the plan's live factory workers, lead first.
 */
export function huddleLeadFor(planName: string, workers: readonly SessionInfo[], join: boolean, factoryId: string): (SessionInfo & { factoryBranch: string }) | null {
  if (!join) {
    if (!workers.length) return null;
    throw new Error(`Plan ${planName} already has a live worker: ${workers.map(w => `"${w.name}" (${w.id})`).join(', ')}. To put one more on it to investigate, call factory_spawn again with joinHuddle true.`);
  }
  if (!workers.length) throw new Error(`Plan ${planName} has no live worker to join: start its first worker without joinHuddle.`);
  // The lead's branch is what the others are cut from, so a joined worker cannot stand in for it.
  const lead = workers.find(w => w.factoryBranch && !w.factoryLeadBranch);
  if (!lead) throw new Error(`The lead of plan ${planName} is gone, so there is no lead branch to join from. Its branch is kept.`);
  if (lead.factoryId !== factoryId) throw new Error(`Plan ${planName} is worked on by another factory ("${lead.name}"): only that factory can add workers to it.`);
  if (workers.length >= HUDDLE_MAX_WORKERS) throw new Error(`Plan ${planName} already has ${workers.length} of ${HUDDLE_MAX_WORKERS} workers: close one first.`);
  return lead as SessionInfo & { factoryBranch: string };
}

/** Added to the brief of a worker that joins. */
export function huddleWorkerBrief(planName: string, lead: SessionInfo & { factoryBranch: string }): string {
  return `You join a huddle: "${lead.name}" leads plan ${planName}, and your branch is cut from its branch ${lead.factoryBranch}. `
    + 'You are here to investigate: record what you find in the plan\'s notebook, then report to your parent. Your notes are the result, so you may finish with no commits. '
    + 'Your commits cannot be landed yet, so leave the fix to the lead. Do not complete the plan: it completes when the lead\'s branch lands.';
}

/** Why factory_merge will not take a joined worker. */
export function joinedMergeRefusal(session: SessionInfo): string {
  return `"${session.name}" joined a huddle (its branch is cut from ${session.factoryLeadBranch}) and may not land commits: only the lead's branch lands. `
    + 'Nothing was changed. If it has no commits, close it with factory_cleanup: its notes are the result and the plan stays open. If it has commits, they stay safe on its branch.';
}

/**
 * Does a joined branch hold commits that would be lost with it? Not when its tip is still the commit it
 * was cut from, or is already in the lead's branch. The first test is the only one left once the lead has
 * landed: that is a squash, and the lead's branch is gone.
 */
export async function joinedBranchHasWork(repoDir: string, joined: { branch: string; leadBranch: string; baseSha?: string }): Promise<boolean> {
  if (!(await branchExists(repoDir, joined.branch))) return false;
  if (joined.baseSha && await branchTip(repoDir, joined.branch) === joined.baseSha) return false;
  return !(await branchExists(repoDir, joined.leadBranch) && await isAncestor(repoDir, joined.branch, joined.leadBranch));
}

/**
 * Why a joined worker's worktree may not be removed, or null. An untracked file counts as work here, unlike
 * after a landing: a helper's reproducer may exist nowhere else. Ignored files are build output.
 */
export async function joinedWorktreeRefusal(dir: string): Promise<string | null> {
  const paths = (await git(dir, ['status', '--porcelain', '--untracked-files=normal'])).split('\n').filter(Boolean).map(line => line.slice(3));
  if (!paths.length) return null;
  return `${dir} has uncommitted changes or new files: ${describePaths(paths)}. Commit what must be kept; undo or delete the rest.`;
}

/** Branches joined to `leadBranch` with commits it lacks. Found by name, so one whose worker crashed counts too. */
export async function joinedBranchesWithWork(repoDir: string, leadBranch: string): Promise<string[]> {
  const joined = (await localBranches(repoDir)).filter(b => b.startsWith(`${leadBranch}-h`) && /^\d+$/.test(b.slice(leadBranch.length + 2)));
  const withWork: string[] = [];
  for (const branch of joined) if (await joinedBranchHasWork(repoDir, { branch, leadBranch })) withWork.push(branch);
  return withWork;
}
