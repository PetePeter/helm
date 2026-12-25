/**
 * When a factory may be closed: one pure rule shared by factory_delete / factory:delete (which
 * refuse on any failing MUST check) and factory_close_check / factory:close-check (the desktop
 * dialog's checklist). The caller gathers the facts (sessions, plans, git); this only judges them,
 * so MCP and desktop can never disagree. A `scope` (one sequence) narrows what the caller gathers,
 * not the rule: P-2597 reuses it to remove a single sequence.
 */
import type { Factory } from '../types/factory.js';

export type CloseCheckId = 'liveMembers' | 'unmergedWork' | 'openAsks' | 'activePlans' | 'failedPushes';
export type CloseWarningId = 'queuedPlans' | 'notPaused';

export interface CloseCheck { id: CloseCheckId; ok: boolean; detail: string }
export interface CloseWarning { id: CloseWarningId; detail: string }

export interface CloseReadiness {
  factoryId: string;
  /** The sequence the check was narrowed to, when it was. */
  sequenceId?: string;
  /** Every MUST check passed: closing is allowed. Warnings never block. */
  ok: boolean;
  checks: CloseCheck[];
  warnings: CloseWarning[];
}

/** What the caller found. Names, not counts, so a refusal says exactly what to fix. */
export interface CloseFacts {
  sequenceId?: string;
  /** Live members other than the factory manager (sequence managers, workers, reviewers, attached sessions). */
  liveMembers: string[];
  /** Factory worktrees still registered with git. */
  worktrees: string[];
  /** Member branches with commits the target branch does not have. */
  unmergedBranches: string[];
  /** Set when git could not answer: the work check fails closed with this. */
  gitError?: string;
  /** Who still has a question open with the user. */
  openAsks: string[];
  /** Plans in coding or review, as "P-1234 (coding)". */
  activePlans: string[];
  /** Merges whose push failed and still await a retry. */
  failedPushes: number;
  /** Plans never started (planning, ready, blocked). */
  queuedPlans: string[];
}

const list = (items: string[]) => items.join(', ');

export function closeReadiness(factory: Pick<Factory, 'id' | 'targetBranch' | 'paused'>, facts: CloseFacts): CloseReadiness {
  const work = facts.gitError
    ? { ok: false, detail: `Could not check the factory's branches: ${facts.gitError}` }
    : facts.worktrees.length || facts.unmergedBranches.length
      ? { ok: false, detail: [
        facts.worktrees.length ? `worktree(s) still there: ${list(facts.worktrees)}` : '',
        facts.unmergedBranches.length ? `branch(es) with commits not on ${factory.targetBranch}: ${list(facts.unmergedBranches)}` : '',
      ].filter(Boolean).join('; ') }
      : { ok: true, detail: `No worktree left; every branch is on ${factory.targetBranch}` };
  const checks: CloseCheck[] = [
    { id: 'liveMembers', ...(facts.liveMembers.length
      ? { ok: false, detail: `Live member session(s): ${list(facts.liveMembers)}` }
      : { ok: true, detail: 'No live member besides the factory manager' }) },
    { id: 'unmergedWork', ...work },
    { id: 'openAsks', ...(facts.openAsks.length
      ? { ok: false, detail: `Open question(s) from: ${list(facts.openAsks)}` }
      : { ok: true, detail: 'No open question' }) },
    { id: 'activePlans', ...(facts.activePlans.length
      ? { ok: false, detail: `Plan(s) in progress: ${list(facts.activePlans)}` }
      : { ok: true, detail: 'No plan in coding or review' }) },
    { id: 'failedPushes', ...(facts.failedPushes
      ? { ok: false, detail: `${facts.failedPushes} merge(s) whose push failed await a retry` }
      : { ok: true, detail: 'No push pending a retry' }) },
  ];
  const warnings: CloseWarning[] = [];
  if (facts.queuedPlans.length) warnings.push({ id: 'queuedPlans', detail: `Plan(s) never started stay queued: ${list(facts.queuedPlans)}` });
  if (!factory.paused) warnings.push({ id: 'notPaused', detail: 'The factory is not paused' });
  return {
    factoryId: factory.id,
    ...(facts.sequenceId ? { sequenceId: facts.sequenceId } : {}),
    ok: checks.every(check => check.ok),
    checks,
    warnings,
  };
}

/**
 * What the user is asked before a sequence leaves the factory from its band's X (P-3396): who stops
 * and which plans change. Nothing is deleted. Whoever is not named here is never closed: the ids go back with the answer.
 */
export interface SequenceRemovalQuestion {
  factoryId: string;
  sequenceId: string;
  title: string;
  /** Sessions that stop, its managers first. */
  members: Array<{ sessionId: string; name: string; manager: boolean; locked: boolean }>;
  /** Plans in coding or review whose worker stops: they end in coding. */
  plans: string[];
  /** Attached sessions on its work: the user's own, so they keep running. */
  staying: string[];
}

/** What the user was told: the session ids that stop. */
export interface SequenceRemovalTold { sessionIds: string[] }

/** Not removed: someone the user was not told about would have stopped, so here is the question again. */
export type SequenceRemovalResult =
  | { removed: true; closedSessionIds: string[]; resetPlans: string[]; /** Sessions that could not be closed, with why. */ leftBehind: string[] }
  | { removed: false; question: SequenceRemovalQuestion };

/** The failing checks as one line, for a refusal and the log. */
export function closeRefusal(readiness: CloseReadiness): string {
  return readiness.checks.filter(check => !check.ok).map(check => `${check.id}: ${check.detail}`).join(' | ');
}
