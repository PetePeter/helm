/**
 * A huddle: several workers on one plan (docs/software-factory.md, "Huddles"). Who is on a plan is its
 * list of claiming sessions, and the first of them leads; nothing else records it, so the plan card, the
 * factory and the plan's chat cannot disagree.
 */
import type { HuddleRecord } from '../types/factory.js';
import type { PlanItem } from '../types/plan.js';
import type { SessionInfo } from '../types/session.js';
import { branchExists, branchTip, describePaths, git, isAncestor, isLanded, localBranches } from './factory-git.js';
import { huddleWorkers } from './huddle-members.js';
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
 * Every huddle at work among `sessions`. Each has a joined worker, so those lead to the plans, and without
 * one this costs a single pass over the sessions.
 */
export function huddleRecords(sessions: readonly SessionInfo[], planOf: (sessionId: string) => PlanItem | null): HuddleRecord[] {
  const plans = new Set(sessions.filter(s => s.factoryLeadBranch).map(s => planOf(s.id)).filter((plan): plan is PlanItem => !!plan));
  return [...plans].flatMap((plan): HuddleRecord[] => {
    const workers = huddleWorkers(planHuddle(plan, id => sessions.find(s => s.id === id)).members);
    return workers.length ? [{ planId: plan.id, plan: plan.humanId ?? plan.id, title: plan.title, sessionIds: workers.map(w => w.id) }] : [];
  });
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
  if (!lead) throw new Error(`The lead of plan ${planName} is gone, and "${workers[0]!.name}" leads next but has not taken over its branch yet: it commits and calls factory_sync, then this worker can join.`);
  if (lead.factoryId !== factoryId) throw new Error(`Plan ${planName} is worked on by another factory ("${lead.name}"): only that factory can add workers to it.`);
  if (workers.length >= HUDDLE_MAX_WORKERS) throw new Error(`Plan ${planName} already has ${workers.length} of ${HUDDLE_MAX_WORKERS} workers: close one first.`);
  return lead as SessionInfo & { factoryBranch: string };
}

/** Added to the brief of a worker that joins. */
export function huddleWorkerBrief(planName: string, lead: SessionInfo & { factoryBranch: string }, part?: string): string {
  return `You join a huddle: "${lead.name}" leads plan ${planName}, and your branch is cut from its branch ${lead.factoryBranch}. `
    + (part
      ? `Your part is: ${part}. Change only what belongs to it: the others work on the rest. When it is done, commit it, call factory_sync to bring in the lead's branch, run only affected or missing checks and report to your parent, which merges your branch into the lead's. `
      : 'You are here to investigate: record what you find in the plan\'s notebook, then report to your parent. Your notes are the result, so you may finish with no commits. Leave the fix to the lead, unless your parent gives you a part of it. ')
    + 'Do not complete the plan: it completes when the lead\'s branch lands.';
}

/**
 * Does a joined branch hold commits that would be lost with it? Not when its tip is still the commit it
 * was cut from, or is already in the lead's branch. Once the lead has landed its branch is gone, and
 * `target` has the landing instead, which names every joined branch it brought along.
 */
export async function joinedBranchHasWork(repoDir: string, joined: { branch: string; leadBranch: string; baseSha?: string; target?: string }): Promise<boolean> {
  if (!(await branchExists(repoDir, joined.branch))) return false;
  if (joined.baseSha && await branchTip(repoDir, joined.branch) === joined.baseSha) return false;
  if (await branchExists(repoDir, joined.leadBranch) && await isAncestor(repoDir, joined.branch, joined.leadBranch)) return false;
  return !(joined.target && await isLanded(repoDir, joined.branch, joined.target));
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

/** Every branch joined to `leadBranch`. Found by name, so one whose worker crashed counts too. */
export async function joinedBranches(repoDir: string, leadBranch: string): Promise<string[]> {
  return (await localBranches(repoDir)).filter(b => b.startsWith(`${leadBranch}-h`) && /^\d+$/.test(b.slice(leadBranch.length + 2)));
}

/** The ones among them with commits the lead's branch lacks. */
export async function joinedBranchesWithWork(repoDir: string, leadBranch: string): Promise<string[]> {
  const withWork: string[] = [];
  for (const branch of await joinedBranches(repoDir, leadBranch)) if (await joinedBranchHasWork(repoDir, { branch, leadBranch })) withWork.push(branch);
  return withWork;
}
