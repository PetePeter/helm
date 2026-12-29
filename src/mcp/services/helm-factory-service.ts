/**
 * Software Factory operations over MCP: spawning team members (and the worktree
 * a worker needs), landing finished work, and reporting status. See
 * docs/software-factory.md.
 *
 * Helm owns the whole lifecycle of a worktree and its branch; the hook policy
 * denies the raw git commands to every factory role, so this is the only way
 * one comes or goes.
 */
import { memberName } from '../../session/member-name.js';
import { logger } from '../../utils/logger.js';
import type { PlanItem, PlanSequence } from '../../types/plan.js';
import type { Factory, FactoryParkedPlan, FactoryPoolRole, FactoryMergeLanded, MemberNode, FactoryStatus, FactorySummary, RoleDefinition } from '../../types/factory.js';
import { pickPoolTool } from '../../session/factory-tool-pools.js';
import { uatAfterLanding, uatDueNotice, uatEveryOf, uatRoundOf, uatSpawnRefusal, uatWorkerBrief } from '../../session/factory-uat.js';
import { allMembers, factorySequenceIds, factorySequencePlanCounts, factorySequenceProgress } from '../../session/factory-sequences.js';
import { closeReadiness, closeRefusal, type CloseFacts, type CloseReadiness, type SequenceRemovalQuestion, type SequenceRemovalResult, type SequenceRemovalTold } from '../../session/factory-close.js';
import { buildFactoryStatus } from '../../session/factory-status.js';
import type { SessionInfo, SessionRemovedEvent } from '../../types/session.js';
import type { FactoryManager } from '../../session/factory-manager.js';
import { cleanText, hasInvestigators, investigatorPrompt, Investigations, type InvestigateInput } from '../../session/factory-investigations.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID, INVESTIGATOR_ROLE_ID, REVIEWER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID, type RoleManager } from '../../session/role-manager.js';
import type { ProjectStore } from '../../session/project-store.js';
import type { SessionManager } from '../../session/manager.js';
import type { PlanManager } from '../../session/plan-manager.js';
import type { QuotaLedger } from '../../session/quota-ledger.js';
import * as factoryGit from '../../session/factory-git.js';
import { factoryRepoDir } from '../../session/factory-repos.js';
import { checkoutSnapshot } from '../../session/factory-helper-close.js';
import { huddleLeadFor, huddleWorkerBrief, joinedBranches, joinedBranchesWithWork, joinedBranchHasWork, joinedWorktreeRefusal, planHuddle } from '../../session/plan-huddle.js';
import { noteTakenPart, PART_TEXT_MAX, questionForPart, settlePart, type Notebook } from '../../session/plan-notes/part-note.js';
import { factoryRestoreRefusal } from '../../session/session-restart.js';
import { HuddleRequests } from '../../session/huddle-requests.js';
import { HuddleLeadWatch } from '../../session/huddle-lead-watch.js';
import { dropJoinedBranch, leftLeadWorktree, moveLeadBranch, nextLead, nextLeadText, uncommittedIn } from '../../session/huddle-handover.js';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { TrashApproval, TrashFolder } from '../../session/trash-folder.js';
import { KeyedMutex } from '../../session/keyed-mutex.js';
import { deriveRoleEnforcement, ownsWorktree, recordedEnforcement, roleEnforcementWarning } from '../../session/role-enforcement.js';
import type { HookProvider } from '../../session/hooks/hook-normaliser.js';
import type { RoleEnforcement, RoleEnforcementTable } from '../../types/factory.js';
import { isMobileSessionId } from '../../mobile/mobile-identity.js';
import type { HelmSessionService } from './helm-session-service.js';

import { factoryCapOf, QUOTA_UNKNOWN_MAX_WORKERS, quotaCapVerdict } from '../../session/quota-cap.js';

export interface FactorySpawnParams {
  stallReason?: string;
  /** Optional when the caller is itself in a factory; the new session joins that one. */
  factoryId?: string;
  /** Required for a role that writes in a worktree (a worker): its plan, e.g. P-1234. */
  planId?: string;
  /** Required for a role that can spawn (a sequence manager): the sequence it runs, by id or title. */
  sequence?: string;
  roleId: string;
  /** The engine; when the factory has a tool pool for the role, the pool decides (this is only a preference). */
  cliTypeId?: string;
  name?: string;
  /** Extra instruction after the role brief; a default naming the work is used when absent. */
  prompt?: string;
  /** Required for a reviewer: the worker (session id or name, one you spawned) whose branch it reviews. */
  reviewOf?: string;
  /** A worker only: this plan is its sequence's UAT round (session/factory-uat.ts). */
  uatRound?: boolean;
  /** A worker only: join the live worker(s) already on this plan (session/plan-huddle.ts). */
  joinHuddle?: boolean;
  /** With joinHuddle: the part of the plan that is this worker's to write. Without it the worker investigates. */
  part?: string;
  /** With part: the open question in the plan's notebook it answers, which the part's own note replaces. */
  partNoteId?: string;
}

export interface FactorySpawnResult {
  sessionId: string;
  factoryId: string;
  roleId: string;
  planId?: string;
  worktree?: { path: string; branch: string; baseBranch: string };
  /** Present when the tool enforces the role only partly or not at all; also posted to the caller's chat. */
  roleWarning?: string;
}

export interface FactoryMergeStep {
  step: 'merge' | 'fetch' | 'push' | 'close session' | 'remove worktree' | 'delete branch' | 'complete plan' | 'unfreeze' | 'untracked files' | 'reconcile' | 'huddle';
  ok: boolean;
  detail: string;
}

export interface FactoryMergeResult {
  handoverMissing?: true;
  /** False only when the merge itself did not land (a conflict); the cleanup steps report separately. */
  ok: boolean;
  merged: boolean;
  /** Conflicting files, when the merge stopped on a conflict. */
  conflicts?: string[];
  steps: FactoryMergeStep[];
}

export interface CancelInput {
  /** Everyone on this plan. */
  planId?: string;
  /** Or one worker: the same as its plan, except for one that joined a huddle, which goes alone. */
  sessionId?: string;
  reason: string;
  /** The branch name the first call gave. */
  confirm?: string;
}

export interface FactoryCancelResult {
  ok: boolean;
  /** False for the first call, which only lists what would go. */
  cancelled: boolean;
  plan: string;
  workers: string[];
  branches: string[];
  /** What only these branches and worktrees hold. */
  lost: string[];
  leftBehind?: string[];
  detail: string;
}

export interface FactorySyncResult {
  /** False only when the sync stopped on a conflict. */
  ok: boolean;
  outcome: factoryGit.SyncOutcome['outcome'];
  branch: string;
  /** The branch that was merged in: the one this member lands on. */
  from: string;
  /** The branch's tip afterwards; absent on a conflict. */
  sha?: string;
  conflicts?: string[];
  /** What happened and the next step. */
  detail: string;
}

export interface FactoryServiceDeps {
  sessionManager: SessionManager;
  sessionService: HelmSessionService;
  planManager: PlanManager;
  projectStore: ProjectStore | undefined;
  roles: () => RoleManager | null;
  factories: () => FactoryManager | null;
  resolveCliTypeId: (ref: string) => string | null;
  claimPlan: (sessionId: string, planId: string) => void;
  /** Write one open question into the notebook of the session's plan; returns the note's id. */
  addQuestion: (sessionId: string, question: string) => string;
  /** The plans' notebook, or null when this profile has none. */
  notebook: () => Notebook | null;
  /** Are the CLI type's hooks installed? Without them a role's path rules do not exist. */
  hooksInstalled: (cliTypeId: string) => Promise<boolean>;
  /** The hook provider a CLI type maps to, or null for a tool with no hooks Helm drives (a plain shell, an API tool). */
  providerFor: (cliTypeId: string) => HookProvider | null;
  /** The profile's quota ledger: readings are per ACCOUNT (a CLI type's config home), not per CLI type. Null when none is wired. */
  quotaLedger?: () => Pick<QuotaLedger, 'get' | 'scopeForCliType' | 'scopeForSession' | 'accounts'> | null;
  /** Every CLI type: id and display name, for the enforcement table. */
  listCliTypes: () => Array<{ id: string; name: string }>;
  /** Post into a session's Helm chat (the chat view and the phone): the existing chat_send path. */
  sendChat: (sessionId: string, text: string) => Promise<{ sent: boolean; reason?: string }>;
  /** Deliver a message into a session's CLI (PTY) on behalf of another session, e.g. a child's "I am idle". */
  messageSession: (toSessionId: string, from: { id: string; name: string } | null, text: string) => Promise<unknown>;
  /** Is only the shell left of this session's CLI? (PtyManager.isShellBare) */
  isShellBare: (sessionId: string) => Promise<boolean>;
  /** What the recycle bin kept of a closed session: the handle a retry needs once the session row is gone. */
  removedSession?: (sessionId: string) => RemovedSessionRecord | null;
  /** The user's folder for what cannot be deleted (docs/trash-folder.md); null when this process has none. */
  trash?: () => Pick<TrashFolder, 'approve' | 'move'> | null;
  now?: () => number;
}

/** The slice of a recycle-bin entry factory_cleanup needs. */
export interface RemovedSessionRecord {
  sessionId: string;
  name: string;
  workingDir: string;
  factoryId?: string;
  factoryBranch?: string;
  factoryLeadBranch?: string;
  factoryBaseSha?: string;
  createdBySessionId?: string;
}

/** Where a session's children are cut from and merged back into. */
interface BranchHome {
  /** Checkout the branch lives in: the main checkout for the factory's root, else a worktree. */
  dir: string;
  branch: string;
  /** The factory's target branch: landing here is what gets pushed. */
  isTarget: boolean;
}

/**
 * The trunk is the factory's target branch, in the main checkout. Managers work from it and have no
 * branch of their own; every worker gets its OWN branch in a Helm-managed worktree, cut from the trunk
 * and landed back on it by the session that spawned it (factory_merge). A reviewer has nothing to merge:
 * it stands in the worktree of the worker it reviews.
 *
 * A sequence manager started before the trunk model has a recorded S-<sequence> branch: it and its
 * workers keep working through that branch until the sequence lands (branchHome decides).
 */
export interface FactoryReconcileResult extends factoryGit.WorktreeReconcile {
  /** Project directory entries under the worktree root dropped because the folder is gone. */
  prunedDirEntries: string[];
  /** Leftover plan branches: deleted because their work landed, and kept with the reason. */
  branches: factoryGit.BranchSweep;
}

/** One line for a merge step: what the reconcile cleaned, quarantined or could not reach. */
function describeReconcile(r: FactoryReconcileResult): string {
  const parts = [
    r.removed.length && `removed ${r.removed.length} empty leftover(s)`,
    r.quarantined.length && `quarantined ${r.quarantined.map(q => `${q.from} -> ${q.to}`).join(', ')} (review, then delete)`,
    r.trashed?.length && `moved to the trash folder ${r.trashed.map(t => `${t.from} -> ${t.to}`).join(', ')}`,
    r.held.length && `still held, retrying: ${r.held.join(', ')}`,
    r.prunedDirEntries.length && `dropped ${r.prunedDirEntries.length} missing directory entr${r.prunedDirEntries.length === 1 ? 'y' : 'ies'}`,
    r.branches.deleted.length && `deleted leftover branch(es) ${r.branches.deleted.map(b => `${b.branch} (was ${b.tip.slice(0, 8)})`).join(', ')}`,
  ].filter(Boolean);
  return parts.length ? parts.join('; ') : 'disk and registry clean';
}

export class HelmFactoryService {
  /** Serialises per factory: the worker cap is check-then-act across awaits. */
  private readonly mutex = new KeyedMutex();
  /** Serialises per repository (git's own locks). Shared by every profile's service: two profiles can have a factory in one repository, and one's sweep must not meet the other's half-cut branch. */
  private static readonly repoMutex = new KeyedMutex();

  /** How long factory_merge waits for an active child to go idle. Short: the caller's tool call blocks meanwhile; the idle notice covers the rest. */
  mergeIdleWaitMs = 45_000;
  /** caller:child pairs already promised an idle notice, so a retry loop does not stack them. */
  private readonly idleNotices = new Set<string>();

  /** Workers asking for a huddle: factory_huddle_request and factory_huddle_decline. */
  readonly huddleRequests: HuddleRequests;
  /** Investigators helping a worker: factory_investigate and factory_investigate_answer. */
  readonly investigations: Investigations;
  /** Notices a lead whose CLI ended in a living shell. */
  readonly leadWatch = new HuddleLeadWatch({
    leads: () => this.deps.sessionManager.getAllSessions().filter(s => this.successorOf(s)).map(s => s.id),
    isShellBare: id => this.deps.isShellBare(id),
    onGone: id => this.reportDeadLead(id),
  });

  constructor(private readonly deps: FactoryServiceDeps) {
    this.huddleRequests = new HuddleRequests({
      factories: deps.factories, planManager: deps.planManager, addQuestion: deps.addQuestion, message: deps.messageSession, now: deps.now,
      getSession: id => deps.sessionManager.getSession(id), isWorker: session => this.isWorker(session),
    });
    this.investigations = new Investigations({
      sessions: () => deps.sessionManager.getAllSessions(), getSession: id => deps.sessionManager.getSession(id),
      notebook: deps.notebook, message: deps.messageSession, close: id => { deps.sessionService.hardCloseSession(id); },
    });
    const sweepHuddleRequests = () => this.huddleRequests.queueSweep();
    (deps.planManager as { on?: PlanManager['on'] }).on?.('plan:changed', sweepHuddleRequests);
    (deps.sessionManager as { on?: SessionManager['on'] }).on?.('sessions:restored', sweepHuddleRequests);
    // Every way a session goes (close, crash, merge, rollback) ends in this event.
    (deps.sessionManager as { on?: SessionManager['on'] }).on?.('session:removed', (event: SessionRemovedEvent) => {
      const session = event.session;
      if (session?.factoryId && !this.disposed) this.investigations.removed(session);
      // A member's process can hold its worktree directory past the removal: sweep again once it is gone.
      if (!session?.factoryId || !session.factoryBranch) return;
      if (event.reason !== 'restore-rollback') queueMicrotask(() => this.announceNextLead(session));
      const factory = this.deps.factories()?.get(session.factoryId);
      const dir = factory ? this.repoDir(factory) : undefined;
      if (factory && dir) this.sweeps = this.sweeps.then(() => this.sweepStrayWorktreeDirs(dir, factory.projectId));
    });
  }

  /** Branches whose landing is closing their session: that session going is no change of lead. */
  private readonly landing = new Set<string>();

  /** The joined worker that leads next on this branch, or null: see nextLead. `without` counts as gone. */
  private nextLeadOn(factoryId: string, leadBranch: string, without?: string): SessionInfo | null {
    const sessions = this.deps.sessionManager.getAllSessions().filter(s => s.factoryId === factoryId && s.id !== without);
    for (const joined of sessions) {
      const plan = joined.factoryLeadBranch === leadBranch ? this.deps.planManager.claimedPlanFor(joined.id) : null;
      if (plan) return nextLead(plan, leadBranch, sessions);
    }
    return null;
  }

  /** A member went: if that leaves its huddle without a lead, the next one and its manager hear it. Runs after the removal, so members closed together have all gone by now. */
  private announceNextLead(gone: SessionInfo): void {
    const leadBranch = gone.factoryLeadBranch ?? gone.factoryBranch;
    if (this.disposed || !gone.factoryId || !leadBranch || this.landing.has(leadBranch)) return;
    const next = this.nextLeadOn(gone.factoryId, leadBranch);
    if (!next) return;
    logger.info(`[Factory] ${gone.name} is gone: ${next.name} leads next on ${leadBranch}`);
    void this.tellMember(next.id, nextLeadText(leadBranch));
    void this.tellMember(next.createdBySessionId, `"${gone.name}" is gone, so "${next.name}" (${next.id}) leads its huddle now. It takes over the branch ${leadBranch} with factory_sync; until then nobody can join or land.`);
  }

  /** Who takes over from this live lead once it is closed, or null when it leads no huddle or is landing. */
  private successorOf(session: SessionInfo): SessionInfo | null {
    if (!session.factoryId || !session.factoryBranch || session.factoryLeadBranch || this.landing.has(session.factoryBranch)) return null;
    return this.nextLeadOn(session.factoryId, session.factoryBranch, session.id);
  }

  /** The step that hands a live lead's branch to the next one, only ever naming a close that Helm allows now. */
  private handoverStep(lead: SessionInfo, next: SessionInfo): string {
    const blocked = lead.locked ? `Session "${lead.name}" is locked: ask the user to unlock it first.` : this.closeBlock(lead);
    return `${blocked ? `${blocked} Then call` : 'Call'} session_close on "${lead.name}" (${lead.id}), then "${next.name}" (${next.id}) calls factory_sync to take over.`;
  }

  /** The user may still resume the CLI in that shell, so the manager decides and nobody takes over by itself. */
  private reportDeadLead(leadId: string): void {
    const lead = this.deps.sessionManager.getSession(leadId);
    const next = lead && this.successorOf(lead);
    if (this.disposed || !lead || !next) return;
    logger.info(`[Factory] The CLI of lead ${lead.name} has quit, its shell lives on: ${next.name} could take over`);
    void this.tellMember(lead.createdBySessionId, `The CLI of "${lead.name}", which leads a huddle, has quit; only its shell is left. If nobody resumes it there: ${this.handoverStep(lead, next)}`);
  }

  /** Members reported as wedged: the text that shows it can match again and again. */
  private readonly reportedWedged = new Set<string>();

  /** Helm cannot restart a wedged member, so its manager hears once that it is stuck and what can be done. */
  refuseRestart(member: SessionInfo): string | null {
    const refused = factoryRestoreRefusal(member);
    if (!refused || this.reportedWedged.has(member.id)) return refused;
    this.reportedWedged.add(member.id);
    const next = this.successorOf(member);
    void this.tellMember(member.createdBySessionId, `The CLI of "${member.name}" (${member.id}) is stuck and takes no input, and Helm cannot restart a factory session. Its files and branch are safe. Ask the user to switch its CLI, which goes on in the same worktree.${next ? ` Or hand over: ${this.handoverStep(member, next)}` : ''}`);
    return refused;
  }

  private async tellMember(sessionId: string | undefined, text: string): Promise<void> {
    if (!sessionId || !this.deps.sessionManager.hasSession(sessionId)) return;
    try {
      await this.deps.messageSession(sessionId, null, `[Helm] ${text}`);
    } catch (error) {
      logger.warn(`[Factory] Could not tell ${sessionId} about a change of lead: ${error}`);
    }
  }

  /** What closing this lead means for its huddle, for the reply of session_close; null when nobody takes over. */
  async changeOfLead(session: SessionInfo): Promise<{ nextLead: { sessionId: string; name: string }; branch: string; worktree?: string; uncommitted?: string[] } | null> {
    if (!session.factoryId || !session.factoryBranch || session.factoryLeadBranch) return null;
    const next = this.nextLeadOn(session.factoryId, session.factoryBranch, session.id);
    if (!next) return null;
    const uncommitted = session.workingDir ? await uncommittedIn(session.workingDir) : [];
    return { nextLead: { sessionId: next.id, name: next.name }, branch: session.factoryBranch, ...(uncommitted.length ? { worktree: session.workingDir, uncommitted } : {}) };
  }

  /** The repository a factory's git work happens in; undefined when its project is gone. */
  private repoDir(factory: Factory): string | undefined {
    const project = this.deps.projectStore?.getById(factory.projectId);
    return project ? factoryRepoDir(factory, project) : undefined;
  }

  /** Background cleanup (stray-dir sweeps) started by a member closing, chained so a caller can await them all. */
  private sweeps: Promise<void> = Promise.resolve();

  /** Settles once every background sweep has finished (tests remove their repositories after it). */
  async whenSwept(): Promise<void> {
    // A retry can add a sweep while this waits: only an unchanged chain is finished.
    for (let seen: Promise<void> | null = null; seen !== this.sweeps;) {
      seen = this.sweeps;
      await seen;
      await this.trashCopies;
    }
  }

  /**
   * Backoff for a leftover a closing session's process still holds (UAT U25): Windows keeps the
   * directory until the process has exited, which can outlast the close by seconds. An editor or a
   * terminal can hold it for hours: after these, one try every LATE_RETRY_MS while something is left.
   * The timers are only in memory; git and the directory itself are the record sweepAll starts from.
   */
  private static readonly STRAY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
  private static readonly LATE_RETRY_MS = 2 * 60 * 60_000;
  /** The one pending retry of each repository. */
  private readonly strayRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  /**
   * Worktrees whose removal began after a clean check and did not finish: git deregisters a worktree
   * before the last file is gone. Only these may be deleted unchecked by a retry. In memory: after a
   * restart nothing proves the check, so such a directory is quarantined instead.
   */
  private readonly startedRemovals = new Set<string>();

  /**
   * Worktrees Helm may delete and that hold nothing to keep: landed with no uncommitted or untracked file,
   * or discarded by the user. Only these ever go to the trash folder, which the user empties without
   * looking. Each with the files it held at that check: a leftover can be held for hours, and a file saved in
   * it since then was never checked. In memory, like startedRemovals: after a restart such a leftover goes
   * to the quarantine.
   */
  private readonly dueWorktrees = new Map<string, TrashApproval>();
  /** Copies to a trash folder on another drive, outside the repository lock: they can take minutes. */
  private trashCopies: Promise<void> = Promise.resolve();

  private static dueKey(dir: string): string {
    return process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
  }

  /** Without an approval (no trash folder, or its files could not be read) a leftover goes to the quarantine. */
  private markDue(dir: string, approved: TrashApproval | null | undefined): void {
    if (approved) this.dueWorktrees.set(HelmFactoryService.dueKey(dir), approved);
    else this.dueWorktrees.delete(HelmFactoryService.dueKey(dir));
  }

  /** Remove a worktree; one that is due and still cannot be deleted after all tries goes to the trash folder. */
  private async removeOrTrash(projectDir: string, dir: string, force: boolean): Promise<'removed' | 'absent' | { trashed: string }> {
    try {
      return await factoryGit.removeWorktreeWhenFree(projectDir, dir, { force });
    } catch (error) {
      // While git still lists it, git refused: that is no leftover.
      if (await factoryGit.worktreeRegistered(projectDir, dir)) this.dueWorktrees.delete(HelmFactoryService.dueKey(dir));
      if (!factoryGit.hasContent(dir)) throw error;
      const trashed = await this.moveDue(projectDir, dir).catch(() => null);
      if (!trashed) throw error;
      return { trashed };
    } finally {
      if (!existsSync(dir)) this.dueWorktrees.delete(HelmFactoryService.dueKey(dir));
    }
  }

  /** Move a due worktree to the trash folder and say where it is. Null: not due (any more), or no usable trash folder. Throws while it is held. */
  private async moveDue(projectDir: string, dir: string): Promise<string | null> {
    const trash = this.deps.trash?.();
    const approved = this.dueWorktrees.get(HelmFactoryService.dueKey(dir));
    if (!trash || !approved) return null;
    const label = `${basename(projectDir)} ${basename(dir)}`;
    const result = await trash.move(dir, label, { copy: false, approved });
    if ('to' in result) return result.to;
    if ('unusable' in result) return null;
    if ('changed' in result) {
      logger.warn(`[Factory] ${dir} is not moved to the trash folder: ${result.changed} is new or changed since Helm checked it`);
      this.dueWorktrees.delete(HelmFactoryService.dueKey(dir));
      this.startedRemovals.delete(dir); // nor may a later cleanup delete it unchecked
      return null;
    }
    if ('failed' in result) throw new Error(result.failed);
    // The rename proves that nothing holds it and frees its name; a copy that fails leaves it there.
    const waiting = await factoryGit.quarantineDir(projectDir, dir);
    this.trashCopies = this.trashCopies.then(async () => {
      const copied = this.disposed ? { failed: 'Helm is closing' } : await trash.move(waiting, label, { approved });
      if ('to' in copied) return;
      const why = 'unusable' in copied ? copied.unusable : 'changed' in copied ? `${copied.changed} is new or changed` : 'failed' in copied ? copied.failed : 'it was not copied';
      logger.warn(`[Factory] ${waiting} was not copied to the trash folder: ${why}. It stays there and Helm does not try again: delete it by hand`);
    });
    return `${waiting} (Helm now copies it to the trash folder on another drive; if that fails it stays here, and the log says why)`;
  }

  /** Stop pending leftover retries. */
  dispose(): void {
    this.disposed = true;
    for (const timer of this.strayRetryTimers.values()) clearTimeout(timer);
    this.strayRetryTimers.clear();
  }

  /**
   * Helm has started and its sessions are restored: sweep the repository of every factory once, one
   * after the other, so what a retry was still waiting for when Helm stopped is not forgotten. Not
   * before the restore: a dormant member's directory and branch would look abandoned.
   */
  sweepAll(): void {
    const repos = new Map<string, { dir: string; projectId: string }>();
    for (const factory of this.deps.factories()?.list() ?? []) {
      const dir = this.repoDir(factory);
      if (dir && existsSync(join(dir, '.git'))) repos.set(factoryGit.repoKey(dir), { dir, projectId: factory.projectId });
    }
    for (const { dir, projectId } of repos.values()) this.sweeps = this.sweeps.then(() => this.sweepStrayWorktreeDirs(dir, projectId));
  }

  /** Reconcile the project's worktree root in the background (UAT U20). Best effort. */
  private async sweepStrayWorktreeDirs(projectDir: string, projectId: string, retry = 0): Promise<void> {
    if (this.disposed) return;
    try {
      const result = await this.inRepo(projectDir, () => this.reconcileRepo(projectDir, projectId));
      this.retryLeftovers(projectDir, projectId, result, retry);
    } catch (error) {
      logger.warn(`[Factory] Could not sweep the leftover worktrees and branches of ${projectDir}: ${error}`);
      this.retryStraySweep(projectDir, projectId, retry);
    }
  }

  /**
   * The factory's disk and registry postcondition, run inside the repo lock: orphaned worktree
   * directories (not registered with git, no live session in them) are deleted when empty and
   * quarantined when not; the project's directory entries under the worktree root that no longer
   * exist on disk are dropped. Directory entries elsewhere (a drive that is offline) are never touched.
   * Then the plan branches those directories belonged to, once their work has landed (sweepLandedBranches).
   */
  private async reconcileRepo(projectDir: string, projectId: string): Promise<FactoryReconcileResult> {
    const sessions = this.deps.sessionManager.getAllSessions();
    const result = await factoryGit.reconcileWorktreeDirs(projectDir, {
      inUse: dir => sessions.some(s => !!s.workingDir && factoryGit.samePath(s.workingDir, dir)),
      moveDue: dir => this.moveDue(projectDir, dir),
    });
    // A name can be used again: a mark must not outlive its directory.
    for (const dir of this.dueWorktrees.keys()) if (!existsSync(dir)) this.dueWorktrees.delete(dir);
    const root = factoryGit.worktreeRoot(projectDir);
    const store = this.deps.projectStore;
    const stale = (store?.getById(projectId)?.alternatePaths ?? [])
      .filter(p => factoryGit.samePath(dirname(p), root) && !existsSync(p));
    for (const p of stale) store?.removeDirectory(projectId, p);
    if (stale.length) store?.save();
    if (result.removed.length) logger.info(`[Factory] Removed leftover empty worktree directories: ${result.removed.join(', ')}`);
    for (const q of result.quarantined) logger.warn(`[Factory] Quarantined orphaned worktree directory ${q.from} -> ${q.to}`);
    if (stale.length) logger.info(`[Factory] Dropped missing worktree directory entries: ${stale.join(', ')}`);
    const branches = await factoryGit.sweepLandedBranches(projectDir, {
      targets: this.targetsIn(projectDir),
      inUse: (branch, dir) => this.deps.sessionManager.getAllSessions()
        .some(s => s.factoryBranch === branch || (!!s.workingDir && factoryGit.samePath(s.workingDir, dir))),
    });
    for (const { branch, tip } of branches.deleted) logger.info(`[Factory] Deleted leftover branch ${branch}, which has landed (tip ${tip}) in ${projectDir}`);
    return { ...result, prunedDirEntries: stale, branches };
  }

  /** The target branches of every factory working in this repository. */
  private targetsIn(projectDir: string): string[] {
    const key = factoryGit.repoKey(projectDir);
    return [...new Set(this.factories().list()
      .filter(factory => { const dir = this.repoDir(factory); return !!dir && factoryGit.repoKey(dir) === key; })
      .map(factory => factory.targetBranch))];
  }

  /**
   * factory_reconcile: the same postcondition on demand, for the user or the factory's manager.
   * Reports what was cleaned and what remains (registered worktrees and the sessions in them).
   */
  async reconcile(callerSessionId: string | undefined, factoryId: string): Promise<FactoryReconcileResult & { worktrees: { dir: string; session?: string }[] }> {
    const factory = this.factories().mustGet(factoryId);
    const byUser = !callerSessionId || isMobileSessionId(callerSessionId);
    if (!byUser) {
      const caller = this.deps.sessionManager.getSession(callerSessionId);
      if (caller?.factoryId !== factory.id || caller.factoryRoleId !== FACTORY_MANAGER_ROLE_ID) {
        throw new Error('Only the user or this factory\'s manager can reconcile it.');
      }
    }
    const projectDir = this.repoDir(factory);
    if (!projectDir) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    return this.inRepo(projectDir, async () => {
      const result = await this.reconcileRepo(projectDir, factory.projectId);
      this.retryLeftovers(projectDir, factory.projectId, result);
      const root = factoryGit.worktreeRoot(projectDir);
      const sessions = this.deps.sessionManager.getAllSessions();
      const worktrees = (await factoryGit.registeredWorktrees(projectDir))
        .filter(dir => factoryGit.samePath(dirname(dir), root))
        .map(dir => ({ dir, session: sessions.find(s => !!s.workingDir && factoryGit.samePath(s.workingDir, dir))?.name }));
      return { ...result, worktrees };
    });
  }

  /** After a pass: try again later while something is left that time can free, else drop the pending retry. */
  private retryLeftovers(projectDir: string, projectId: string, result: FactoryReconcileResult, retry = 0): void {
    if (result.held.length || result.branches.kept.some(b => b.failed)) return this.retryStraySweep(projectDir, projectId, retry);
    const key = factoryGit.repoKey(projectDir);
    clearTimeout(this.strayRetryTimers.get(key));
    this.strayRetryTimers.delete(key);
  }

  /** Sweep again after the next backoff step, in place of any retry pending for the repository. whenSwept() does not wait for it: it joins `sweeps` only when it fires. */
  private retryStraySweep(projectDir: string, projectId: string, retry: number): void {
    if (this.disposed) return;
    const key = factoryGit.repoKey(projectDir);
    const short = HelmFactoryService.STRAY_RETRY_DELAYS_MS[retry];
    if (short === undefined) logger.warn(`[Factory] Leftovers in ${projectDir} are still held; trying again in 2 hours`);
    const delay = short ?? HelmFactoryService.LATE_RETRY_MS;
    clearTimeout(this.strayRetryTimers.get(key));
    const timer = setTimeout(() => {
      this.strayRetryTimers.delete(key);
      this.sweeps = this.sweeps.then(() => this.sweepStrayWorktreeDirs(projectDir, projectId, retry + 1));
    }, delay);
    timer.unref?.();
    this.strayRetryTimers.set(key, timer);
  }

  private isActive(sessionId: string): boolean {
    return this.deps.sessionManager.getSession(sessionId)?.activityLevel === 'active';
  }

  /** Resolves once the session is no longer active (or gone), or false after timeoutMs. Driven by session:updated, no polling. */
  private whenIdle(sessionId: string, timeoutMs?: number): Promise<boolean> {
    if (!this.isActive(sessionId)) return Promise.resolve(true);
    const manager = this.deps.sessionManager;
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (idle: boolean) => {
        manager.off('session:updated', onUpdate);
        manager.off('session:removed', onUpdate);
        if (timer) clearTimeout(timer);
        resolve(idle);
      };
      const onUpdate = () => { if (!this.isActive(sessionId)) finish(true); };
      manager.on('session:updated', onUpdate);
      manager.on('session:removed', onUpdate);
      if (timeoutMs !== undefined) timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  /** Message the caller once, the next time the child goes idle. */
  private noticeWhenIdle(caller: SessionInfo, child: SessionInfo, tool: IdleTool): void {
    const key = `${caller.id}:${child.id}:${tool}`;
    if (this.idleNotices.has(key)) return;
    this.idleNotices.add(key);
    void this.whenIdle(child.id).then(async () => {
      this.idleNotices.delete(key);
      if (!this.deps.sessionManager.hasSession(caller.id) || !this.deps.sessionManager.hasSession(child.id)) return;
      try {
        await this.deps.messageSession(caller.id, { id: child.id, name: child.name }, `[Helm] "${child.name}" is idle: call ${tool} again.`);
      } catch (error) {
        logger.warn(`[Factory] Could not send the idle notice for ${child.name} to ${caller.name}: ${error}`);
      }
    });
  }

  /** Wait a moment for an active child, outside the repo lock: a long wait must not hold up other work in the same repo. */
  private async waitForIdle(caller: SessionInfo, child: SessionInfo, tool: IdleTool): Promise<void> {
    if (await this.whenIdle(child.id, this.mergeIdleWaitMs)) return;
    this.noticeWhenIdle(caller, child, tool);
    throw new Error(`"${child.name}" is still working after ${Math.round(this.mergeIdleWaitMs / 1000)} s. Helm will message you when it goes idle: stop and wait for that message, then call ${tool} again. Do not message it again (that keeps it working).`);
  }

  /** The same rule inside the repo lock, where nothing waits. */
  private requireIdle(caller: SessionInfo, child: SessionInfo, tool: IdleTool): void {
    if (!this.isActive(child.id)) return;
    this.noticeWhenIdle(caller, child, tool);
    throw new Error(`"${child.name}" is still working. Helm will message you when it goes idle: stop and wait for that message, then call ${tool} again.`);
  }

  private inRepo<T>(projectDir: string, task: () => Promise<T>): Promise<T> {
    return HelmFactoryService.repoMutex.run(factoryGit.repoKey(projectDir), task);
  }

  async spawn(callerSessionId: string | undefined, params: FactorySpawnParams): Promise<FactorySpawnResult> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller) throw new Error('factory_spawn must be called from a session: the caller becomes the new session\'s superior');
    if (!caller.factoryRoleId || caller.factoryRoleId === ADHOC_ROLE_ID) {
      throw new Error('Only a factory manager or sequence manager spawns factory members; an ad hoc session attached to a factory cannot.');
    }
    const callerRole = this.roles().get(caller.factoryRoleId);
    if (!callerRole?.canSpawn) throw new Error(`Your role "${caller.factoryRoleId}" may not create sessions. Ask your superior.`);

    const factory = this.factoryFor(caller, params.factoryId);
    assertNotPaused(factory, 'spawned');
    // One spawn per factory at a time: the worker cap is read, then a worktree is made (async), then the
    // session exists. Two callers racing through that gap would both see room for the last worker.
    const result = await this.mutex.run(`factory:${factory.id}`, async () => {
      this.refuseSpawnOvertakenByRemoval(caller, factory, params);
      await this.recordPushUrl(factory);
      return this.spawnLocked(caller, factory, params);
    });
    const spawned = this.deps.sessionManager.getSession(result.sessionId)?.name ?? result.sessionId;
    this.factories().recordEvent(factory.id, {
      at: Date.now(), kind: 'spawn', text: `${caller.name} started ${spawned} (${result.roleId})${params.stallReason ? ': ' + params.stallReason.trim() : ''}`,
      sessionId: result.sessionId, ...(result.planId ? { planId: result.planId } : {}),
    });
    if (params.joinHuddle && result.planId) this.huddleRequests.joined(factory.id, result.planId);
    // A member working a sequence makes it the factory's: it stays counted after the member closes.
    const sequenceId = result.planId ? this.deps.planManager.getItem(result.planId)?.sequenceId : this.deps.sessionManager.getSession(result.sessionId)?.factorySequenceId;
    if (sequenceId && this.factories().addSequence(factory.id, sequenceId)) {
      logger.info(`[Factory] ${factory.name}: sequence ${sequenceId} added by factory_spawn of ${spawned}`);
    }
    if (result.roleId === SEQUENCE_MANAGER_ROLE_ID) await this.handOverDirectMembers(caller, result.sessionId);
    // The warning stays in the result only: posting it to the manager's chat reached the user's phone as unactionable noise.
    return result;
  }

  /** A spawn that waited for the factory's lock while a sequence was removed must not bring that sequence back. */
  private refuseSpawnOvertakenByRemoval(caller: SessionInfo, asked: Factory, params: FactorySpawnParams): void {
    if (!this.deps.sessionManager.hasSession(caller.id)) throw new Error(`"${caller.name}" was closed while this spawn was waiting: nothing was started`);
    const listed = this.factories().get(asked.id)?.sequenceIds ?? [];
    const removed = (asked.sequenceIds ?? []).filter(id => !listed.includes(id));
    if (!removed.length) return;
    const plan = params.planId ? this.deps.planManager.resolveItemRef(params.planId) : null;
    const wanted = params.sequence?.trim().toLowerCase();
    const titleOf = (id: string) => this.deps.planManager.getSequence(id)?.title ?? id;
    const hit = removed.find(id => (plan?.status === 'found' && plan.item.sequenceId === id)
      || (!!wanted && (id.toLowerCase() === wanted || titleOf(id).trim().toLowerCase() === wanted)));
    if (hit) throw new Error(`Sequence "${titleOf(hit)}" was removed from the factory while this spawn was waiting: nothing was started`);
  }

  /** Before any member can touch the repository: remember the URL the target branch pushes to. Best effort; push time compares. */
  private async recordPushUrl(factory: Factory): Promise<void> {
    if (!factory.pushToRemote || this.factories().get(factory.id)?.pushUrl) return;
    const dir = this.repoDir(factory);
    if (!dir) return;
    try {
      const target = await factoryGit.pushTargetUrl(dir, factory.targetBranch);
      if (target) this.factories().recordPushUrl(factory.id, target.url);
    } catch (error) {
      logger.warn(`[Factory] ${factory.name}: could not record the push URL: ${error}`);
    }
  }

  private async spawnLocked(caller: SessionInfo, factory: Factory, params: FactorySpawnParams): Promise<FactorySpawnResult> {
    // Existing custom roles named helper retain their usual restrictions without an explicit stall request.
    const helper = params.roleId === 'helper' && (params.stallReason !== undefined || !this.roles().get('helper'));
    if (helper) {
      if (caller.factoryRoleId !== FACTORY_MANAGER_ROLE_ID || caller.factoryId !== factory.id) {
        throw new Error('Only the factory manager of this factory can start a helper');
      }
      if (!params.stallReason?.trim() || !params.prompt?.trim()) throw new Error('A helper requires stallReason and prompt');
      if (params.planId || params.sequence || params.reviewOf || params.uatRound || params.joinHuddle) throw new Error('A helper cannot take a plan, sequence, review, UAT round or huddle');
    } else if (params.stallReason !== undefined) throw new Error('stallReason is only for a helper');
    const role = this.roles().resolve(helper ? 'worker' : params.roleId);
    if (role.id === ADHOC_ROLE_ID) throw new Error('factory_spawn creates factory roles; use session_create for an ad hoc session');
    if (role.id === FACTORY_MANAGER_ROLE_ID) throw new Error('A factory manager is the root of its factory: create it with session_create (roleId + factoryId), not factory_spawn');
    if (role.id === INVESTIGATOR_ROLE_ID) throw new Error('An investigator helps one worker: start it with factory_investigate (question, tried, worker), not factory_spawn');
    if (!helper) this.requireChainOfCommand(caller, factory, role);
    // The user's per-factory pool for this role decides the engine; the spawner's pick is only a preference.
    const chosen = this.poolTool(factory, role.id, params.cliTypeId) ?? params.cliTypeId;
    if (!chosen) throw new Error(`cliTypeId is required: factory "${factory.name}" has no tool pool for the ${role.id} role`);
    const cliTypeId = this.deps.resolveCliTypeId(chosen);
    if (!cliTypeId) throw new Error(`Unknown CLI type: ${chosen}`);
    const weak = helper ? undefined : await this.enforcementToRecord(cliTypeId, role, `${factory.name} (spawn by ${caller.name})`);
    const roleEnforcement = weak?.level;
    const project = this.deps.projectStore?.getById(factory.projectId);
    if (!project) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);

    if (helper) {
      this.checkWorkerCap(factory, role);
      this.checkQuota(cliTypeId, role);
      const checkout = factoryRepoDir(factory, project);
      const helperCheckout = await checkoutSnapshot(checkout);
      const created = this.deps.sessionService.spawnCli(cliTypeId, checkout, params.name?.trim() || 'Factory helper', {
        creatorSessionId: caller.id, expectsResponse: true,
        initialPrompt: `You are a factory helper with ad-hoc permissions. Resolve this blocker and report to ${caller.id} via session_send_text before going idle. If you need an answer, send it with expectsResponse true. Commit or undo your changes before you report. Once you have reported and are idle for 5 minutes, Helm closes this session.\nBlocker: ${params.stallReason}\n${params.prompt}`,
      });
      this.deps.sessionManager.updateSession(created.id, {
        helperForFactoryId: factory.id, ...(helperCheckout ? { helperCheckout } : {}), createdBySessionId: caller.id, reportsTo: caller.id, hidden: false,
      });
      return { sessionId: created.id, factoryId: factory.id, roleId: 'helper' };
    }

    const needsPlan = ownsWorktree(role);
    const plan = params.planId ? this.planFor(params.planId, factory) : null;
    if (needsPlan && !plan) throw new Error(`Role "${role.id}" works on a plan: pass planId`);
    const uatSequence = needsPlan ? plan!.sequenceId : undefined;
    if (params.joinHuddle && !needsPlan) throw new Error('joinHuddle is for a worker on a plan that already has one');
    const part = params.part?.trim();
    if (part && !params.joinHuddle) throw new Error('part is for a worker that joins a huddle: pass joinHuddle true, or put the task in prompt');
    if (part && part.length > PART_TEXT_MAX) throw new Error(`part is ${part.length} characters; at most ${PART_TEXT_MAX}. Name the part and its files; the details go in prompt.`);
    if (params.partNoteId && !part) throw new Error('partNoteId names the question a part answers: pass part too');
    const partQuestion = params.partNoteId ? questionForPart(this.deps.notebook(), plan!.id, params.partNoteId) : undefined;
    if (params.joinHuddle && params.uatRound) throw new Error('A UAT round is started by its first worker: pass uatRound or joinHuddle, not both');
    if (params.uatRound && !uatSequence) throw new Error('uatRound is for a worker on a plan in a sequence: the round belongs to that sequence');
    if (uatSequence) {
      const refusal = uatSpawnRefusal(this.settledUatRound(factory, uatSequence), uatSequence, plan!.id, params.uatRound === true);
      if (refusal) throw new Error(refusal);
    }
    const repo = factoryRepoDir(factory, project);
    // A parked plan goes on in the branch it was left on, also when its title has changed since.
    const parked = needsPlan ? this.factories().mustGet(factory.id).parked?.find(entry => entry.planId === plan!.id) : undefined;
    const planBranch = needsPlan ? parked?.branch ?? `${plan!.humanId}-${slugify(plan!.title)}` : null;
    const lead = planBranch ? huddleLeadFor(plan!.humanId!, this.planWorkers(plan!, planBranch, repo), params.joinHuddle === true, factory.id) : null;
    const seat = lead ? await this.freeHuddleSeat(repo, lead.factoryBranch) : null;
    const branch = seat?.branch ?? planBranch;
    const sequence = role.canSpawn ? this.sequenceToRun(role, factory, params.sequence) : null;

    this.checkWorkerCap(factory, role);
    this.checkQuota(cliTypeId, role);
    if (params.uatRound && uatSequence) {
      this.factories().setUatRound(factory.id, uatSequence, { ...uatRoundOf(this.factories().mustGet(factory.id), uatSequence), planId: plan!.id });
    }

    // A reviewer works in the worktree of the worker it reviews, on that worker's branch (P-2586).
    const reviewed = !branch && (role.id === REVIEWER_ROLE_ID || params.reviewOf !== undefined) ? this.reviewedWorker(caller, params.reviewOf) : null;
    if (reviewed) await this.requireReviewable(repo, reviewed);
    const basePrompt = params.prompt?.trim() || defaultPrompt(role, plan, sequence?.title, reviewed?.factoryBranch ?? null);
    const extraBrief = params.uatRound ? uatWorkerBrief(factory) : lead ? huddleWorkerBrief(plan!.humanId!, lead, part) : '';
    const prompt = [basePrompt, extraBrief, parked && !lead ? parkedBrief(parked) : ''].filter(Boolean).join('\n');
    const spawnOptions = { creatorSessionId: caller.id, roleId: role.id, factoryId: factory.id, initialPrompt: prompt, expectsResponse: true, ...(roleEnforcement ? { roleEnforcement } : {}) };
    const label = memberName(role, params.name, plan ? `${plan.humanId} ${plan.title}${seat ? ` (huddle ${seat.number})` : ''}` : sequence?.title ?? '');
    if (reviewed) {
      const target = this.planOfWorker(reviewed);
      if (!target || (plan && plan.id !== target.id) || !['coding', 'review'].includes(target.status)) {
        throw new Error('Review the active plan of the named worker.');
      }
      const current = target.factoryReview;
      if (current && !current.verdict && this.deps.sessionManager.hasSession(current.reviewerId)) {
        throw new Error('Close the current reviewer before starting another review.');
      }
      const created = this.deps.sessionService.spawnCli(cliTypeId, reviewed.workingDir, label, spawnOptions);
      this.deps.sessionManager.updateSession(created.id, { reportsTo: caller.id });
      this.deps.planManager.setState(target.id, 'review', 'Awaiting reviewer verdict', {
        workerId: reviewed.id, reviewerId: created.id,
      });
      logger.info(`[Factory] reviewer ${created.id} in ${reviewed.name}'s worktree on ${reviewed.factoryBranch} (${reviewed.workingDir})`);
      return { sessionId: created.id, factoryId: factory.id, roleId: role.id, planId: target.id, ...(weak ? { roleWarning: weak.warning } : {}) };
    }
    if (!branch) {
      // Nothing of its own to merge, so no branch: a manager works from the target branch, in the main checkout.
      const created = this.deps.sessionService.spawnCli(cliTypeId, repo, label, spawnOptions);
      this.deps.sessionManager.updateSession(created.id, { reportsTo: caller.id, ...(sequence ? { factorySequenceId: sequence.id } : {}) });
      return { sessionId: created.id, factoryId: factory.id, roleId: role.id, ...(plan ? { planId: plan.id } : {}), ...(weak ? { roleWarning: weak.warning } : {}) };
    }
    const home: BranchHome = lead ? { dir: lead.workingDir!, branch: lead.factoryBranch, isTarget: false } : this.branchHome(caller, factory, repo);
    const spawned = await this.spawnBranch({ caller, factory, role, cliTypeId, plan, branch, home, projectDir: repo, projectId: project.id, label, spawnOptions, ...(lead ? { leadBranch: lead.factoryBranch } : {}) });
    if (parked) this.unpark(factory.id, plan!.id);
    if (part) {
      try {
        const notebook = this.deps.notebook();
        if (notebook) noteTakenPart(notebook, spawned.sessionId, part, `"${caller.name}"`, partQuestion);
      } catch (error) {
        // The worker has its part in its brief: a note that failed is no reason to undo the spawn.
        logger.warn(`[Factory] ${factory.name}: could not note the part of ${spawned.sessionId} in the notebook: ${error}`);
      }
    }
    return weak ? { ...spawned, roleWarning: weak.warning } : spawned;
  }

  /**
   * The org is FM -> SM -> worker/reviewer. One exception: a factory with a single sequence and no
   * live sequence manager needs no middle layer, so its factory manager runs that sequence itself and
   * starts workers and reviewers directly (they branch off and land on the target branch).
   */
  private requireChainOfCommand(caller: SessionInfo, factory: Factory, role: RoleDefinition): void {
    if (caller.factoryRoleId === FACTORY_MANAGER_ROLE_ID && role.id !== SEQUENCE_MANAGER_ROLE_ID) {
      if (role.canSpawn) throw new Error(`The factory manager starts sequence managers, workers and reviewers, not "${role.id}".`);
      if (!this.fmRunsSequence(factory)) {
        throw new Error(`Factory "${factory.name}" has ${factory.sequenceIds?.length ?? 0} sequences or a live sequence manager, so the factory manager starts only sequence managers (roleId sequence-manager); "${role.id}" is started by a sequence manager.`);
      }
    }
    if (caller.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID && role.canSpawn) {
      throw new Error(`A sequence manager starts only workers and reviewers, not "${role.id}".`);
    }
  }

  /** True while the factory manager runs the factory's only sequence itself: at most one sequence, no live sequence manager. */
  private fmRunsSequence(factory: Factory): boolean {
    if ((factory.sequenceIds?.length ?? 0) > 1) return false;
    return !this.deps.sessionManager.getAllSessions().some(s => s.factoryId === factory.id && s.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID);
  }

  /**
   * The first sequence manager the factory manager starts takes over the workers and reviewers the
   * manager was running itself: they now report to, are reviewed and merged by, the new sequence manager.
   */
  private async handOverDirectMembers(caller: SessionInfo, smId: string): Promise<void> {
    if (caller.factoryRoleId !== FACTORY_MANAGER_ROLE_ID) return;
    const sm = this.deps.sessionManager.getSession(smId);
    if (!sm) return;
    const direct = this.deps.sessionManager.getAllSessions()
      .filter(s => s.id !== smId && s.factoryId === caller.factoryId && s.createdBySessionId === caller.id
        && !!s.factoryRoleId && s.factoryRoleId !== SEQUENCE_MANAGER_ROLE_ID && s.factoryRoleId !== ADHOC_ROLE_ID);
    for (const member of direct) {
      this.deps.sessionManager.updateSession(member.id, { createdBySessionId: smId, reportsTo: smId });
      logger.info(`[Factory] ${member.name} handed over from ${caller.name} to ${sm.name}`);
      try {
        await this.deps.messageSession(member.id, { id: caller.id, name: caller.name }, `[Helm] You now report to sequence manager "${sm.name}" (${smId}). Send it your status; it reviews and merges your work from here.`);
      } catch (error) {
        logger.warn(`[Factory] could not tell ${member.name} about its new parent: ${error}`);
      }
    }
    if (direct.length > 0) {
      try {
        await this.deps.messageSession(smId, { id: caller.id, name: caller.name }, `[Helm] You take over ${direct.length} member(s) the factory manager was running: ${direct.map(m => `"${m.name}" (${m.id})`).join(', ')}. They will report to you; review and merge them with factory_merge.`);
      } catch (error) {
        logger.warn(`[Factory] could not tell ${sm.name} about its handed-over members: ${error}`);
      }
    }
  }

  /**
   * How much of `role` this CLI type can enforce, from what it offers (hooks supported and installed,
   * spawn arguments that confine writes). A report, not a gate: a role on a CLI that cannot enforce it
   * still starts, the session records the level, and the UI warns.
   */
  async enforcementFor(cliTypeId: string, role: RoleDefinition): Promise<RoleEnforcement> {
    const provider = this.deps.providerFor(cliTypeId);
    return deriveRoleEnforcement(role, {
      hooksSupported: provider !== null,
      hooksInstalled: provider !== null && await this.deps.hooksInstalled(cliTypeId).catch(() => false),
    });
  }

  /**
   * What a session of `role` on `cliTypeId` should record and the warning to show (undefined = fully
   * enforced), logging when it is not. The session starts either way: a report, never a gate.
   */
  async enforcementToRecord(cliTypeId: string, role: RoleDefinition, who: string): Promise<{ level: 'partial' | 'none'; warning: string } | undefined> {
    if (role.id === ADHOC_ROLE_ID) return undefined;
    const enforcement = await this.enforcementFor(cliTypeId, role);
    const recorded = recordedEnforcement(enforcement);
    if (!recorded) return undefined;
    logger.warn(`[Factory] ${who}: role "${role.id}" is ${recorded === 'none' ? 'NOT enforced' : 'only partly enforced'} on CLI type ${cliTypeId}: ${enforcement.reason}`);
    const tool = this.deps.listCliTypes().find(cli => cli.id === cliTypeId)?.name ?? cliTypeId;
    return { level: recorded, warning: roleEnforcementWarning(tool, role.name, { level: recorded, reason: enforcement.reason }) };
  }

  /** Every CLI type x every restricted role: the table the UI reads (factory:enforcement). */
  async enforcementTable(): Promise<RoleEnforcementTable> {
    const roles = this.roles().list().filter(role => role.write !== 'any');
    const table: RoleEnforcementTable = {};
    for (const cli of this.deps.listCliTypes()) {
      const entries: Record<string, RoleEnforcement> = {};
      for (const role of roles) entries[role.id] = await this.enforcementFor(cli.id, role);
      table[cli.id] = { name: cli.name, roles: entries };
    }
    return table;
  }

  private async spawnBranch(input: {
    caller: SessionInfo; factory: Factory; role: RoleDefinition; cliTypeId: string; plan: PlanItem | null;
    branch: string; home: BranchHome; projectDir: string; projectId: string; label: string;
    spawnOptions: Parameters<HelmSessionService['spawnCli']>[3];
    /** Set for a worker that joins a huddle: the lead's branch it is cut from. */
    leadBranch?: string;
  }): Promise<FactorySpawnResult> {
    const { factory, plan, branch, home, projectDir, projectId } = input;
    // A lead that took over works in the folder it already had, so its branch may live under another name.
    const kept = (await factoryGit.listWorktrees(projectDir)).find(w => w.branch === branch && factoryGit.isProjectWorktree(w.path, projectDir));
    const usual = factoryGit.worktreePathFor(projectDir, branch);
    const path = kept && !factoryGit.samePath(kept.path, usual) ? kept.path : usual;
    const { reused } = await this.inRepo(projectDir, () => factoryGit.createWorktree({ repoDir: projectDir, baseBranch: home.branch, branch, path }));
    this.dueWorktrees.delete(HelmFactoryService.dueKey(path));
    this.startedRemovals.delete(path); // a new worktree under an old name has passed no check
    if (reused) logger.info(`[Factory] ${factory.name}: reusing kept branch ${branch} at ${path}`);
    let sessionId: string | undefined;
    try {
      // A worktree is one more directory of its project while it lives, so the usual
      // working-directory gate, project grouping and plan claim all accept it.
      const store = this.deps.projectStore!;
      store.addDirectory(projectId, path);
      store.save();
      if (plan && this.deps.planManager.getItem(plan.id)?.archivedAt) {
        throw new Error(`Plan ${plan.humanId ?? plan.id} is archived`);
      }
      const created = this.deps.sessionService.spawnCli(input.cliTypeId, path, input.label, input.spawnOptions);
      sessionId = created.id;
      // The commit the branch starts at: a tip that is still this is a branch with no work of its own.
      // A reused branch already has work, so its start is where it left the base.
      const baseSha = (await factoryGit.git(path, reused ? ['merge-base', `refs/heads/${home.branch}`, 'HEAD'] : ['rev-parse', 'HEAD'])).trim();
      this.deps.sessionManager.updateSession(sessionId, { reportsTo: input.caller.id, factoryBranch: branch, factoryBaseSha: baseSha, ...(input.leadBranch ? { factoryLeadBranch: input.leadBranch } : {}) });
      if (plan && ownsWorktree(input.role)) {
        // A worker on a blocked plan (parked or cancelled before) means it goes on.
        if (this.deps.planManager.getItem(plan.id)?.status === 'blocked') this.deps.planManager.setState(plan.id, 'coding');
        this.deps.claimPlan(sessionId, plan.id);
      }
    } catch (error) {
      await this.rollbackBranch(projectDir, projectId, path, branch, sessionId, reused);
      throw error;
    }
    logger.info(`[Factory] ${factory.name}: ${input.role.id} ${sessionId} on ${branch} from ${home.branch} (${path})`);
    return {
      sessionId, factoryId: factory.id, roleId: input.role.id, ...(plan ? { planId: plan.id } : {}),
      worktree: { path, branch, baseBranch: home.branch },
    };
  }

  /** The plan's live workers, lead first. One that put its claim down still counts while it sits in the plan's worktree or on its branch. */
  private planWorkers(plan: PlanItem, planBranch: string, repo: string): SessionInfo[] {
    const sessions = this.deps.sessionManager;
    const planWorktree = factoryGit.worktreePathFor(repo, planBranch);
    const claimed = planHuddle(plan, id => sessions.getSession(id)).members.filter(s => !!s.factoryBranch && this.isWorker(s));
    const seated = sessions.getAllSessions().filter(s => !claimed.includes(s) && this.isWorker(s)
      && !!s.factoryBranch && !!s.workingDir && (factoryGit.samePath(s.workingDir, planWorktree)
        || (s.factoryBranch === planBranch && factoryGit.isProjectWorktree(s.workingDir, repo))));
    return [...claimed, ...seated];
  }

  /** The first joined branch no live session sits in. One left by a closed worker is taken up again with its work, as a plan's own branch is. Named after the lead's recorded branch, not the plan's title: the title may have changed since, and the lead's merge finds joined branches by that name. */
  private async freeHuddleSeat(repo: string, leadBranch: string): Promise<{ branch: string; number: number }> {
    const sessions = this.deps.sessionManager.getAllSessions();
    const worktrees = await factoryGit.listWorktrees(repo);
    for (let number = 2; ; number++) {
      const branch = `${leadBranch}-h${number}`;
      const path = factoryGit.worktreePathFor(repo, branch);
      // A folder a former lead left with uncommitted work is not free either.
      const other = worktrees.some(w => factoryGit.samePath(w.path, path) && w.branch !== branch);
      if (!other && !sessions.some(s => !!s.workingDir && factoryGit.samePath(s.workingDir, path))) return { branch, number };
    }
  }

  /** Record the verdict before notifying the manager so a retry cannot score twice. */
  async review(callerId: string, verdict: string, details: string) {
    const reviewer = this.deps.sessionManager.getSession(callerId);
    const plan = this.deps.planManager.reviewFor(callerId);
    const review = plan?.factoryReview;
    const worker = review && this.deps.sessionManager.getSession(review.workerId);
    if (!reviewer?.factoryId || !reviewer.createdBySessionId || !worker || worker.factoryId !== reviewer.factoryId
      || worker.createdBySessionId !== reviewer.createdBySessionId || !plan || plan.status !== 'review'
      || this.planOfWorker(worker)?.id !== plan.id || !review || review.verdict) {
      throw new Error('Only the current reviewer can submit one verdict for this review.');
    }
    if (verdict !== 'pass' && verdict !== 'fail') throw new Error('Expected pass or fail.');
    details = details.trim();
    if (verdict === 'fail' && !details) throw new Error('Include the problems or fix instructions.');
    const failed = verdict === 'fail';
    const saved = this.deps.planManager.setState(plan.id, failed ? 'coding' : 'review',
      failed ? details : 'Review passed, awaiting landing', { ...review, verdict, details });
    if (!saved) throw new Error('Review is no longer active.');
    const message = `${plan.humanId} review ${verdict} for ${worker.name}: ${details}`;
    try {
      await this.deps.messageSession(reviewer.createdBySessionId, { id: reviewer.id, name: reviewer.name }, message);
    } catch {
      return { recorded: true, warning: 'Manager notification failed. Forward the verdict via session_send_text.' };
    }
    return { recorded: true };
  }

  /** The worker a reviewer reviews: a session the caller spawned, with a branch and worktree of its own. */
  private reviewedWorker(caller: SessionInfo, ref: string | undefined): SessionInfo & { factoryBranch: string; workingDir: string } {
    if (!ref?.trim()) throw new Error('A reviewer reviews one worker\'s branch: pass reviewOf (the worker\'s session id or name). Start a fresh reviewer for every review.');
    const target = this.findSession(ref.trim());
    if (!target || target.createdBySessionId !== caller.id || !target.factoryBranch || !target.workingDir) {
      throw new Error(`reviewOf "${ref}" is not a session you spawned with a branch of its own: name one of your workers.`);
    }
    return target as SessionInfo & { factoryBranch: string; workingDir: string };
  }

  /** A huddle gets one review: of the lead's branch, once every helper's work is in it. */
  private async requireReviewable(repo: string, worker: SessionInfo & { factoryBranch: string }): Promise<void> {
    if (worker.factoryLeadBranch) throw new Error(`"${worker.name}" joined a huddle: its work is reviewed on the lead's branch ${worker.factoryLeadBranch}, once factory_merge has brought it there.`);
    const waiting = await this.huddleWaiting(repo, worker.factoryBranch);
    if (waiting) throw new Error(`"${worker.name}" leads a huddle, and ${waiting} has commits that are not in ${worker.factoryBranch}: merge them into it with factory_merge first, so that one review covers everything.`);
  }

  /** The sequence a new manager runs: one of the factory's project, by id or title, that no live manager already runs. */
  private sequenceToRun(role: RoleDefinition, factory: Factory, ref: string | undefined): PlanSequence {
    const wanted = ref?.trim();
    if (!wanted) throw new Error(`Role "${role.id}" runs a sequence: pass sequence (its id or title, see sequence_list)`);
    const dir = this.deps.projectStore?.getById(factory.projectId)?.canonicalPath;
    const all = dir ? this.deps.planManager.getSequencesForDirectory(dir) : [];
    const archived = dir ? this.deps.planManager.getArchivedForDirectory(dir).sequences : [];
    let sequence: PlanSequence;
    const exactLive = all.find(s => s.id === wanted);
    if (exactLive) sequence = exactLive;
    else {
      const exactArchived = archived.find(s => s.id === wanted);
      if (exactArchived) throw new Error(`Sequence "${exactArchived.title}" is archived and cannot be started.`);
      const matches = all.filter(s => s.title.trim().toLowerCase() === wanted.toLowerCase());
      if (matches.length === 0) {
        const archivedTitle = archived.find(s => s.title.trim().toLowerCase() === wanted.toLowerCase());
        if (archivedTitle) throw new Error(`Sequence "${archivedTitle.title}" is archived and cannot be started.`);
        throw new Error(`Sequence "${wanted}" does not exist in this factory's project: pass the id or exact title of one (sequence_list), or make it with sequence_create first.`);
      }
      if (matches.length > 1) throw new Error(`${matches.length} sequences are titled "${wanted}": pass the id of the one you mean (${matches.map(s => s.id).join(', ')}).`);
      sequence = matches[0];
    }
    const running = this.deps.sessionManager.getAllSessions().find(s => s.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID
      && (s.factorySequenceId ? s.factorySequenceId === sequence.id : s.factoryBranch === sequenceBranchName(sequence) && this.factories().get(s.factoryId ?? '')?.projectId === factory.projectId));
    if (running) throw new Error(`Sequence "${sequence.title}" already has a sequence manager: "${running.name}" (${running.id}).`);
    return sequence;
  }

  /**
   * Where a session's children are cut from and merged back into, decided by ROLE and by what Helm
   * RECORDED, never by what the session has checked out: a manager works from the target branch in the
   * main checkout, unless it has a recorded branch of its own (an S-<sequence> from before the trunk
   * model), which then stays its home. Every other role needs its own Helm worktree.
   */
  private branchHome(session: SessionInfo, factory: Factory, projectDir: string): BranchHome {
    const manages = session.factoryRoleId === FACTORY_MANAGER_ROLE_ID || (!session.factoryBranch && this.isManager(session));
    if (manages) return { dir: projectDir, branch: factory.targetBranch, isTarget: true };
    const own = ownWorktree(session, projectDir);
    if (!own || !session.factoryBranch) {
      throw new Error(`"${session.name}" (role ${session.factoryRoleId ?? 'none'}) has no branch of its own to work from: only a manager works from the target branch, and every other role gets a worktree from factory_spawn.`);
    }
    return { dir: own, branch: session.factoryBranch, isTarget: false };
  }

  /** A factory role that starts members of its own: the factory manager and the sequence managers. */
  private isManager(session: SessionInfo): boolean {
    return !!session.factoryRoleId && session.factoryRoleId !== ADHOC_ROLE_ID && this.roles().get(session.factoryRoleId)?.canSpawn === true;
  }

  /** Undo a half-made spawn. Each step is tried on its own, with the same Windows lock retry as a merge, so one failure strands nothing the others could have removed. */
  private async rollbackBranch(projectDir: string, projectId: string, path: string, branch: string, sessionId?: string, keepWork = false): Promise<void> {
    const attemptRollback = async (what: string, run: () => void | Promise<unknown>) => {
      try { await run(); } catch (error) { logger.error(`[Factory] Rollback could not ${what} (${path}): ${error}`); }
    };
    if (sessionId) {
      await attemptRollback(`close ${sessionId}`, () => { if (this.deps.sessionManager.hasSession(sessionId)) this.deps.sessionService.hardCloseSession(sessionId); });
    }
    await attemptRollback('unregister the directory', () => {
      this.deps.projectStore?.removeDirectory(projectId, path);
      this.deps.projectStore?.save();
    });
    // A reused branch holds kept work: leave it and its worktree for the next spawn.
    if (keepWork) return;
    await this.inRepo(projectDir, async () => {
      await attemptRollback('remove the worktree', () => factoryGit.removeWorktreeWhenFree(projectDir, path));
      // A branch Helm just cut and nobody committed to: nothing to lose.
      await attemptRollback('delete the branch', async () => {
        if (await factoryGit.branchExists(projectDir, branch)) await factoryGit.git(projectDir, ['branch', '-D', branch]);
      });
    });
  }

  private factoryFor(caller: SessionInfo, requested: string | undefined): Factory {
    if (requested && caller.factoryId && requested !== caller.factoryId) {
      throw new Error(`You work in factory ${caller.factoryId}; you cannot spawn into ${requested}`);
    }
    const id = requested ?? caller.factoryId;
    if (!id) throw new Error('factoryId is required: you are not in a factory (see factory_list)');
    return this.factories().mustGet(id);
  }

  /** The plan must exist, belong to the factory's project, and have a human id (P-1234) to name the worktree. */
  private planFor(ref: string, factory: Factory): PlanItem {
    const resolution = this.deps.planManager.resolveItemRef(ref);
    if (resolution.status === 'ambiguous') throw new Error(`Plan reference is ambiguous: ${ref}`);
    if (resolution.status !== 'found') throw new Error(`Plan not found: ${ref}`);
    const plan = resolution.item;
    const projectId = plan.projectId ?? this.deps.projectStore?.findByPath(plan.dirPath)?.id;
    if (projectId !== factory.projectId) throw new Error(`Plan ${plan.humanId ?? ref} belongs to another project than factory "${factory.name}"`);
    if (plan.archivedAt) throw new Error(`Plan ${plan.humanId ?? ref} is archived`);
    if (!plan.humanId || !/^P-\d+$/.test(plan.humanId)) throw new Error(`Plan ${ref} has no P-number to name its worktree after`);
    if (plan.status === 'done') throw new Error(`Plan ${plan.humanId} is already done`);
    return plan;
  }

  /**
   * Land a child's branch on its parent's branch, or a joined worker's on its lead's (only the parent
   * may call it, and the plan of a joined worker stays open), then clean up:
   * the child's session, worktree and branch, and the plan of a worker. A conflict stops
   * everything and returns the files. NEVER pushes except for a merge that lands on the
   * factory's target branch with pushToRemote on: a push failure is reported, not undone.
   *
   * What is merged and deleted is the branch Helm RECORDED for the child (`factoryBranch`), never
   * whatever its worktree has checked out; a child on another branch is refused. The child is
   * frozen and must be idle, so nothing moves under the merge. Everything runs under the
   * repository's mutex, and every step after the merge is idempotent: a retry of a merge whose
   * cleanup failed finds the branch already merged and finishes the cleanup.
   */
  async merge(callerSessionId: string | undefined, sessionRef: string, handover?: string): Promise<FactoryMergeResult> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller) throw new Error('factory_merge must be called from a session: only the parent of the session being merged may call it');
    const child = this.findSession(sessionRef);
    if (!child?.factoryId) throw new Error(`Session is not a factory member: ${sessionRef}`);
    if (child.createdBySessionId !== caller.id) {
      const parent = child.createdBySessionId ? this.deps.sessionManager.getSession(child.createdBySessionId)?.name : undefined;
      throw new Error(`Session "${child.name}" can only be merged by the session that spawned it${parent ? ` ("${parent}")` : ''}.`);
    }
    const factory = this.factories().mustGet(child.factoryId);
    assertNotPaused(factory, 'merged');
    const project = this.deps.projectStore?.getById(factory.projectId);
    if (!project) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    const projectDir = factoryRepoDir(factory, project);
    const childDir = ownWorktree(child, projectDir);
    const recorded = child.factoryBranch;
    if (!recorded && this.isManager(child)) {
      throw new Error(`"${child.name}" works from the target branch "${factory.targetBranch}" and has no branch of its own: its workers' landings are already there, so there is nothing to merge. If its sequence is finished, remove it with factory_remove_sequence (this closes the sequence manager); otherwise close the session with session_close.`);
    }
    // No recorded branch, no worktree of its own: Helm never guesses from a checkout (a reviewer stands in its worker's).
    if (!childDir || !recorded) throw new Error(`Session "${child.name}" has no recorded branch of its own to merge, so Helm will not guess one from its checkout.`);
    const home = child.factoryLeadBranch ? await this.leadHome(child, child.factoryLeadBranch, projectDir) : this.branchHome(caller, factory, projectDir);
    await this.waitForIdle(caller, child, 'factory_merge');
    const lead = this.leadOf(child);
    if (lead) await this.waitForIdle(caller, lead, 'factory_merge');
    return this.inRepo(projectDir, () => this.mergeLocked({ caller, child, factory, projectId: project.id, projectDir, childDir, recorded, home, handover: handover?.trim() }));
  }

  private async mergeLocked(input: {
    handover?: string;
    caller: SessionInfo; child: SessionInfo; factory: Factory; projectId: string; projectDir: string; childDir: string; recorded: string; home: BranchHome;
  }): Promise<FactoryMergeResult> {
    const { caller, factory, projectId, projectDir, childDir, recorded, home } = input;
    // Re-read: the session may have changed while this call queued behind another merge.
    const child = this.deps.sessionManager.getSession(input.child.id) ?? input.child;
    const head = await factoryGit.currentBranch(childDir);
    if (head !== recorded) {
      throw new Error(`"${child.name}" is on ${head ? `"${head}"` : 'a detached HEAD'}, not its recorded branch "${recorded}": check out "${recorded}" and commit there first. Helm merges only the branch it gave the session.`);
    }
    this.requireIdle(caller, child, 'factory_merge');
    // The worker is done, so whatever it asked is moot; an investigator would hold its worktree.
    this.investigations.endFor(child.id);
    const live = this.deps.sessionManager.getAllSessions().filter(s => s.createdBySessionId === child.id).length;
    if (live > 0) throw new Error(`"${child.name}" still has ${live} live session(s) working from its branch: merge or close them first.`);

    const joined = !!child.factoryLeadBranch;
    const lead = this.leadOf(child);
    if (lead) this.requireIdle(caller, lead, 'factory_merge');

    // Frozen = no input reaches it, so nothing is committed under the merge. Thawed again on anything that stops it.
    const freeze = (session: SessionInfo | null) => {
      if (!session || session.frozen) return () => {};
      this.deps.sessionManager.setSessionFrozen(session.id, true);
      return () => { if (this.deps.sessionManager.hasSession(session.id)) this.deps.sessionManager.setSessionFrozen(session.id, false); };
    };
    const thaw = freeze(child);
    // The lead's worktree is what a joined worker merges into, and the lead goes on afterwards.
    const thawLead = freeze(lead);

    const steps: FactoryMergeStep[] = [];
    let commit = '';
    try {
      if (await factoryGit.hasTrackedChanges(childDir)) {
        throw new Error(`"${child.name}" has uncommitted changes to tracked files in ${childDir}: it must commit them before its branch can be merged.`);
      }
      const newFiles = joined ? await joinedWorktreeRefusal(childDir) : null;
      if (newFiles) throw new Error(`"${child.name}" joined a huddle and is not merged: ${newFiles}`);
      // For any other worker untracked files (a test run's __pycache__) are not work: a note, never a block.
      const untracked = await factoryGit.untrackedPaths(childDir);
      if (untracked.length) steps.push({ step: 'untracked files', ok: true, detail: `not merged, left in the worktree: ${factoryGit.describePaths(untracked)}` });
      if (await factoryGit.isLanded(projectDir, recorded, home.branch)) {
        // "Already part of the parent" is also what a branch with no commits looks like: it is only a merge that
        // landed if the branch has work of its own, or Helm recorded the merge it made. Otherwise nothing is
        // closed, removed or deleted: the worker has not done anything yet.
        const tip = await factoryGit.branchTip(projectDir, recorded);
        if (child.factoryBaseSha && tip === child.factoryBaseSha && !child.factoryMergedSha) {
          throw new Error(`"${child.name}" has no commits on ${recorded}: its tip is still the commit it was cut from, so there is nothing to merge. It must commit its work in ${childDir} first. (To discard an empty member, the parent can use factory_cleanup.)`);
        }
        steps.push({ step: 'merge', ok: true, detail: `${recorded} is already part of ${home.branch} (an earlier merge landed): finishing the cleanup` });
      } else {
        if (joined) await this.requireLeadReady(projectDir, child, recorded, home);
        else if (!this.isManager(child)) await this.requireHuddleIn(projectDir, child, recorded);
        // A branch of work lands on the trunk squashed; the S- branch of a manager from before the trunk model, and work landing on one, is merged.
        const landing = home.isTarget && !this.isManager(child)
          ? this.landOnTrunk(child, factory, projectDir, recorded)
          : factoryGit.mergeBranch({ repoDir: home.dir, targetBranch: home.branch, branch: recorded, message: `Merge ${recorded} into ${home.branch} (factory ${factory.name})${joined && input.handover ? `\n\n${input.handover}` : ''}` });
        const outcome = await landing.catch((error: unknown) => {
          if (!(error instanceof factoryGit.CheckoutNotReadyError) || !home.isTarget) throw error;
          // The target branch lives in the user's own checkout: Helm never switches or cleans it, so the user has to.
          throw new Error(
            `${error.message} Landing on the target branch happens in the user's own checkout, which Helm will not change. ` +
            `Nothing was merged and everything stays as it was. Ask the user with factory_ask, for example: "Please ${error.fix}, then tell me and I will land ${recorded}." ` +
            `When they have, call factory_merge again.`,
          );
        });
        if (!outcome.merged) {
          thaw();
          this.factories().recordMerge(factory.id, {
            state: 'conflict', from: recorded, into: home.branch, files: outcome.conflicts, at: Date.now(),
            ...(child.currentPlanId ? { planId: child.currentPlanId } : {}),
          });
          return {
            ok: false, merged: false, conflicts: outcome.conflicts,
            steps: [{ step: 'merge', ok: false, detail: `Conflicts in ${outcome.conflicts.join(', ')}. The merge was aborted; "${child.name}", its worktree and its branch are untouched. ${this.conflictFix(child, home.branch)}` }],
          };
        }
        commit = outcome.commit;
        // Proof for a retry: if cleanup stops after this, the next call knows the merge really happened.
        if (this.deps.sessionManager.hasSession(child.id)) this.deps.sessionManager.updateSession(child.id, { factoryMergedSha: commit });
        steps.push({ step: 'merge', ok: true, detail: `${recorded} -> ${home.branch} (${commit.slice(0, 8)})${joined ? `. The plan stays open: it completes when ${home.branch} lands. Tell the lead its files changed.` : ''}` });
      }
    } catch (error) {
      thaw();
      throw error;
    } finally {
      thawLead();
    }
    const pushed = await this.pushStep(factory, home);
    steps.push(pushed.step);
    // Recorded before the cleanup closes the worker: the floor learns of the merge even if a later step fails.
    this.factories().recordMerge(factory.id, {
      state: 'merged', from: recorded, into: home.branch, sha: commit, at: Date.now(), ...pushed.push,
      // A planId here means the plan has merged, which only the lead's landing does.
      ...(child.currentPlanId && !joined ? { planId: child.currentPlanId } : {}),
    });
    if (joined) this.settlePartOf(child);
    else this.countUatLanding(factory, child.currentPlanId, commit);
    const stillOpen = this.deps.sessionManager.getAllSessions().filter(s => s.factoryId === factory.id && s.factoryLeadBranch === recorded);
    if (stillOpen.length) steps.push({ step: 'huddle', ok: true, detail: `still open, close with factory_cleanup: ${stillOpen.map(s => `"${s.name}" (${s.id})`).join(', ')}` });
    this.landing.add(recorded);
    const cleaned = await this.finishCleanup({ projectId, projectDir, dir: childDir, branch: recorded, into: home.branch, session: child,
      ...(joined ? { empty: async () => !(await joinedBranchHasWork(projectDir, { branch: recorded, leadBranch: home.branch })) } : {}) }).finally(() => this.landing.delete(recorded));
    steps.push(...cleaned);
    if (child.currentPlanId && !joined) {
      const sha = commit || child.factoryMergedSha;
      const line = `Merged ${recorded} into ${home.branch} by factory_merge${sha ? ` (${sha.slice(0, 8)})` : ''}.`;
      steps.push(await this.finishPlan(child.currentPlanId, line, input.handover));
    }
    logger.info(`[Factory] ${factory.name}: merged ${recorded} into ${home.branch} (caller ${caller.name})`);
    return { ok: true, merged: true, steps, ...(!input.handover ? { handoverMissing: true as const } : {}) };
  }

  /** The lead lands for the whole huddle, so nothing a joined worker committed may be left behind. */
  private async requireHuddleIn(projectDir: string, lead: SessionInfo, branch: string): Promise<void> {
    const waiting = await this.huddleWaiting(projectDir, branch);
    if (waiting) throw new Error(`"${lead.name}" leads a huddle, and ${waiting} has commits that are not in ${branch}: nothing was merged. Landing now would complete the plan without them. Merge each into the lead's branch with factory_merge first (one whose worker is gone: factory_spawn with joinHuddle takes its branch up again).`);
  }

  /** Who in the lead's huddle has commits its branch lacks, by name; '' when nobody. */
  private async huddleWaiting(projectDir: string, leadBranch: string): Promise<string> {
    const sessions = this.deps.sessionManager.getAllSessions();
    return (await joinedBranchesWithWork(projectDir, leadBranch))
      .map(b => { const s = sessions.find(x => x.factoryBranch === b); return s ? `"${s.name}" (${b})` : `${b} (its worker is gone)`; }).join(', ');
  }

  /** The live session on a joined worker's lead branch, if it still runs. */
  private leadOf(joined: SessionInfo): SessionInfo | null {
    if (!joined.factoryLeadBranch) return null;
    return this.deps.sessionManager.getAllSessions().find(s => s.factoryBranch === joined.factoryLeadBranch && s.factoryId === joined.factoryId) ?? null;
  }

  /** Where a joined worker merges: the worktree that has the lead's branch checked out, whether or not the lead still runs. */
  private async leadHome(joined: SessionInfo, leadBranch: string, projectDir: string): Promise<BranchHome> {
    const worktree = (await factoryGit.listWorktrees(projectDir)).find(w => w.branch === leadBranch && factoryGit.isProjectWorktree(w.path, projectDir));
    if (!worktree) throw new Error(`The lead's branch ${leadBranch} is not checked out in a worktree (it landed, or its worktree is gone), so "${joined.name}" cannot be merged into it. Nothing was changed; its commits stay on ${joined.factoryBranch}.`);
    return { dir: worktree.path, branch: leadBranch, isTarget: false };
  }

  /**
   * May a joined worker merge into the lead's worktree now? The lead works there, so nothing it has not
   * committed may be touched and no test run changed underneath; and the joined branch must already hold the
   * lead's, which keeps every conflict in the joined worker's own worktree.
   */
  private async requireLeadReady(projectDir: string, joined: SessionInfo, branch: string, home: BranchHome): Promise<void> {
    const lead = this.leadOf(joined);
    const name = lead?.name ?? home.branch;
    const next = lead || !joined.factoryId ? null : this.nextLeadOn(joined.factoryId, home.branch);
    if (next && (await uncommittedIn(home.dir)).length) throw new Error(`The lead is gone and left uncommitted work in ${home.dir}, so nothing can be merged there. "${next.name}" leads next: tell it to call factory_sync, which takes the branch over and leaves those files alone. Nothing was changed.`);
    const reviewer = this.reviewerIn(home.dir);
    if (reviewer) throw new Error(`Reviewer "${reviewer.name}" is testing in the lead's worktree: merge after it has reported and been closed. Nothing was changed.`);
    if (await factoryGit.mergeInProgress(home.dir)) throw new Error(`The lead "${name}" has a sync waiting to be concluded: it resolves the conflicts and calls factory_commit, then call factory_merge again. Nothing was changed.`);
    if (await factoryGit.hasTrackedChanges(home.dir)) throw new Error(`The lead "${name}" has uncommitted changes in ${home.dir}: ask it to commit them with factory_commit and stop, then call factory_merge again. Nothing was changed.`);
    if (!(await factoryGit.isAncestor(projectDir, home.branch, branch))) {
      throw new Error(`${branch} is behind the lead's branch ${home.branch}: nothing was merged. Tell "${joined.name}" to call factory_sync, resolve any conflict in its own worktree, run only affected or missing checks and report back, then call factory_merge again.`);
    }
  }

  private reviewerIn(dir: string): SessionInfo | undefined {
    return this.deps.sessionManager.getAllSessions().find(s => s.factoryRoleId === REVIEWER_ROLE_ID && s.workingDir && factoryGit.samePath(s.workingDir, dir));
  }

  private settlePartOf(session: SessionInfo): void {
    try {
      const notebook = this.deps.notebook();
      if (notebook) settlePart(notebook, session.id);
    } catch (error) {
      logger.warn(`[Factory] Could not settle the part of ${session.name} in the notebook: ${error}`);
    }
  }

  private finishPlan(planId: string, line: string, handover = ''): Promise<FactoryMergeStep> {
    return attempt('complete plan', async () => {
      const plans = this.deps.planManager;
      const item = plans.getItem(planId);
      if (item?.status === 'done') {
        plans.appendCompletionNotes(planId, line, handover);
        return `${item.humanId ?? planId} was already done`;
      }
      const done = plans.completeItem(planId, handover ? `${line}\n\n${handover}` : line);
      if (!done) throw new Error('the plan is not in a state that can be completed');
      return done.humanId ?? planId;
    });
  }

  /** One commit on the target branch for the whole of a worker's branch, which must already contain the target: conflicts are met and resolved in the branch, never here. */
  private async landOnTrunk(child: SessionInfo, factory: Factory, projectDir: string, branch: string): Promise<factoryGit.MergeOutcome> {
    const trunk = factory.targetBranch;
    if (!(await factoryGit.isAncestor(projectDir, trunk, branch))) {
      throw new Error(`${branch} is behind ${trunk}, which has moved since: nothing was merged. Tell "${child.name}" to call factory_sync, run only affected or missing checks and report back, then call factory_merge again.`);
    }
    const plan = child.currentPlanId ? this.deps.planManager.getItem(child.currentPlanId) : null;
    const commit = await factoryGit.landSquashed({
      repoDir: projectDir, targetBranch: trunk, branch,
      title: plan ? `${plan.humanId ?? ''} ${plan.title}` : branch,
      body: `Landed by factory ${factory.name} from ${branch}.`,
      // A merged branch whose locked folder kept it alive could never be proved landed after the squash.
      merged: await joinedBranches(projectDir, branch),
    });
    if (!commit) {
      throw new Error(`${branch} has commits, but its files are the same as on ${trunk}: there is nothing to land, and nothing was changed. If work is missing, "${child.name}" must commit it. If the plan needs nothing more, ask the user with factory_ask to remove the branch and its worktree ${child.workingDir}; Helm does not delete commits that never landed.`);
    }
    return { merged: true, commit };
  }

  /**
   * Bring the branch a member lands on into the member's own branch (factory_sync), so a conflict is
   * met and resolved there and never on the trunk. By the member itself, or the session that spawned it.
   * Helm runs git, as a sandboxed CLI cannot write its worktree's git metadata. Only a worker syncing
   * itself is left with a conflict to resolve (factory_commit concludes it); for anyone else it is undone.
   */
  async sync(callerSessionId: string | undefined, sessionRef?: string): Promise<FactorySyncResult> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller) throw new Error('factory_sync must be called from a session: the member itself, or the session that spawned it');
    const member = sessionRef ? this.findSession(sessionRef) : caller;
    if (!member?.factoryId) throw new Error(`Session is not a factory member: ${sessionRef ?? caller.name}`);
    const self = member.id === caller.id;
    if (!self && member.createdBySessionId !== caller.id) throw new Error(`Only "${member.name}" itself, or the session that spawned it, may sync its branch.`);
    const factory = this.factories().mustGet(member.factoryId);
    const projectDir = this.repoDir(factory);
    if (!projectDir) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    const dir = ownWorktree(member, projectDir);
    const branch = member.factoryBranch;
    if (!dir || !branch) throw new Error(`"${member.name}" has no branch of its own to sync: only a member with its own worktree does.`);
    const from = member.factoryLeadBranch ?? this.landsOn(member.createdBySessionId, factory, projectDir);
    if (!self) await this.waitForIdle(caller, member, 'factory_sync');
    return this.inRepo(projectDir, async () => {
      if (!self) this.requireIdle(caller, member, 'factory_sync');
      if (member.factoryLeadBranch && !(await factoryGit.branchExists(projectDir, from))) throw new Error(`The lead's branch ${from} is gone (it landed, or was removed): there is nothing to sync "${member.name}" with.`);
      const head = await factoryGit.currentBranch(dir);
      const succeeds = !!member.factoryLeadBranch && this.nextLeadOn(factory.id, from)?.id === member.id;
      const cutOff = succeeds && head === from; // a handover that stopped after the branch had moved
      if (head !== branch && !cutOff) throw new Error(`"${member.name}" is on ${head ? `"${head}"` : 'a detached HEAD'}, not its recorded branch "${branch}": it must check out "${branch}" first.`);
      const reviewer = this.reviewerIn(dir);
      if (reviewer) throw new Error(`Reviewer "${reviewer.name}" is testing in this worktree: sync after it has reported and been closed.`);
      if (await factoryGit.mergeInProgress(dir)) throw new Error(`A sync of ${branch} is already waiting to be concluded: "${member.name}" resolves the conflicts in its files, then calls factory_commit.`);
      if (await factoryGit.hasTrackedChanges(dir)) throw new Error(`"${member.name}" has uncommitted changes to tracked files: commit them with factory_commit first, then sync.`);
      const oldDir = succeeds ? await leftLeadWorktree(projectDir, from, dir) : null;
      const oldReviewer = oldDir ? this.reviewerIn(oldDir) : undefined;
      if (oldReviewer) throw new Error(`Reviewer "${oldReviewer.name}" is still testing in the old lead's worktree: "${member.name}" takes the branch over after it has reported and been closed. Nothing was changed.`);
      if (cutOff) return this.takeOver({ factory, projectDir, member, branch, leadBranch: from, dir, oldDir });
      const memberRole = member.factoryRoleId ? this.roles().get(member.factoryRoleId) : undefined;
      const resolves = self && !!memberRole && ownsWorktree(memberRole);
      const result = await factoryGit.syncBranch({ dir, branch, from, keepConflicts: resolves });
      logger.info(`[Factory] ${factory.name}: sync of ${branch} with ${from}: ${result.outcome} (caller ${caller.name})`);
      if (result.outcome === 'conflicts') {
        const files = result.conflicts.join(', ');
        return { ok: false, outcome: result.outcome, branch, from, conflicts: result.conflicts, detail: resolves
          ? `Conflicts in ${files}. The merge is waiting in your worktree: edit those files to resolve it, then call factory_commit to conclude it, run checks affected by the resolution, and tell your parent the sync had conflicts.`
          : `Conflicts in ${files}. The merge was undone and nothing changed. ${this.conflictFix(member, from)}` };
      }
      if (succeeds) return this.takeOver({ factory, projectDir, member, branch, leadBranch: from, dir, oldDir });
      // The branch still has no work of its own: move its recorded start along, or factory_merge would take it for one that landed.
      if (result.outcome === 'fast-forward') this.deps.sessionManager.updateSession(member.id, { factoryBaseSha: result.sha });
      return { ok: true, outcome: result.outcome, branch, from, sha: result.sha, detail: result.outcome === 'up-to-date'
        ? `${branch} already has everything on ${from}. Reuse passing results if the tested revision, inputs and environment still match. Keep mandatory gates.`
        : `${from} is now in ${branch}: run affected checks before landing. Reuse unaffected results and keep mandatory gates.` };
    });
  }

  /** The next lead has everything of the old one: the lead's branch becomes its own (session/huddle-handover.ts). Inside the repository lock. */
  private async takeOver(input: { factory: Factory; projectDir: string; member: SessionInfo; branch: string; leadBranch: string; dir: string; oldDir: string | null }): Promise<FactorySyncResult> {
    const { factory, projectDir, member, branch, leadBranch, dir, oldDir } = input;
    await moveLeadBranch({ repoDir: projectDir, leadBranch, joinedBranch: branch, dir });
    const target = this.landsOn(member.createdBySessionId, factory, projectDir);
    const baseSha = (await factoryGit.git(projectDir, ['merge-base', `refs/heads/${target}`, `refs/heads/${leadBranch}`])).trim();
    this.deps.sessionManager.updateSession(member.id, { factoryBranch: leadBranch, factoryLeadBranch: undefined, factoryBaseSha: baseSha, factoryMergedSha: undefined });
    this.settlePartOf(member);
    // From here on everything is only tidying: what fails is reported, and the new lead goes on.
    const dropped = await attempt('delete branch', async () => { await dropJoinedBranch(projectDir, branch, leadBranch); return branch; });
    if (!dropped.ok) logger.warn(`[Factory] ${factory.name}: ${branch} stays for the sweep: ${dropped.detail}`);
    const left = oldDir ? await this.leaveOldWorktree(factory, projectDir, oldDir) : '';
    logger.info(`[Factory] ${factory.name}: ${member.name} took over ${leadBranch} (was on ${branch})${left ? `. ${left}` : ''}`);
    void this.tellMember(member.createdBySessionId, `"${member.name}" has taken over ${leadBranch} and leads the huddle: review and land that session.${left ? ` ${left}` : ''}`);
    return {
      ok: true, outcome: 'merged', branch: leadBranch, from: leadBranch, sha: await factoryGit.branchTip(projectDir, leadBranch),
      detail: `You lead the plan now: ${leadBranch} is your branch, in the worktree you are in, with the old lead's work and yours.${left ? ` ${left}` : ''} `
        + 'Run only affected or missing checks and finish the plan as its lead: commit with factory_commit, tell your parent when it is done, and call factory_sync when it asks you to.',
    };
  }

  /** Remove the old lead's worktree when nothing in it would be lost; else say where it is and what it holds. */
  private async leaveOldWorktree(factory: Factory, projectDir: string, dir: string): Promise<string> {
    const step = await attempt('remove worktree', async () => {
      if (this.deps.sessionManager.getAllSessions().some(s => !!s.workingDir && factoryGit.samePath(s.workingDir, dir))) return `The old lead's folder ${dir} is kept: another session works in it.`;
      const approved = await this.deps.trash?.()?.approve(dir);
      const uncommitted = await uncommittedIn(dir);
      if (uncommitted.length) return `The old lead left uncommitted work in ${dir}, which is kept and is not in the branch: ${factoryGit.describePaths(uncommitted)}. Look at it, and copy over what the plan needs.`;
      this.markDue(dir, approved);
      await this.removeOrTrash(projectDir, dir, true);
      this.deps.projectStore?.removeDirectory(factory.projectId, dir);
      this.deps.projectStore?.save();
      return '';
    });
    return step.ok ? step.detail ?? '' : `The old lead's folder ${dir} could not be removed yet: ${step.detail}`;
  }

  /** The branch a member's work lands on: its parent's home, or the target branch once the parent is gone. */
  private landsOn(parentId: string | undefined, factory: Factory, projectDir: string): string {
    const parent = parentId ? this.deps.sessionManager.getSession(parentId) : null;
    return parent ? this.branchHome(parent, factory, projectDir).branch : factory.targetBranch;
  }

  /**
   * The idempotent tail of a merge and the whole of factory_cleanup: stop the session, remove its
   * worktree, forget its directory, delete its branch ONLY if it is merged. A live process holds its
   * working directory on Windows, so the session is closed first; every step reports on its own and
   * a step that was already done is a success, which is what makes a retry safe.
   */
  private async finishCleanup(input: {
    projectId: string; projectDir: string; dir: string; branch: string; into: string; session: SessionInfo | null;
    /** For a joined worker: does its branch hold nothing the lead or the target lacks? That replaces the landing as the proof that nothing is lost. */
    empty?: () => Promise<boolean>;
  }): Promise<FactoryMergeStep[]> {
    const { projectId, projectDir, dir, branch, into, session, empty } = input;
    const steps: FactoryMergeStep[] = [];
    steps.push(await attempt('close session', async () => {
      if (!session || !this.deps.sessionManager.hasSession(session.id)) return 'already closed';
      this.deps.sessionService.hardCloseSession(session.id);
      return `closed "${session.name}"`;
    }));
    steps.push(await attempt('remove worktree', async () => {
      // Merged and no tracked changes: nothing of value is left, so untracked and ignored files go too
      // (git refuses a plain remove over them). Otherwise a plain remove, which git refuses over any work.
      const registered = await factoryGit.worktreeRegistered(projectDir, dir);
      if (!registered && factoryGit.hasContent(dir) && !this.startedRemovals.has(dir)) {
        // Git cannot say what is in it any more, and a landed branch says nothing about files never committed.
        const { quarantined } = await this.reconcileRepo(projectDir, projectId);
        const moved = quarantined.find(q => factoryGit.samePath(q.from, dir));
        if (!moved) throw new Error(`kept: git no longer lists ${dir}, so its files cannot be checked, and it could not be moved to the quarantine (in use, held by a process, or with a link in it that cannot be removed)`);
        return `git no longer lists ${dir}, so its files could not be checked: moved to ${moved.to} (review, then delete)`;
      }
      const approved = registered && existsSync(dir) ? await this.deps.trash?.()?.approve(dir) : null;
      const force = existsSync(dir) && await factoryGit.branchExists(projectDir, branch)
        && await (empty ? empty() : factoryGit.isLanded(projectDir, branch, into)) && (!registered || !(await factoryGit.hasTrackedChanges(dir)));
      const dropped = force && registered ? await factoryGit.untrackedPaths(dir, { ignored: true }) : [];
      // Asked again: the session was still alive, and could write files, when cleanup first looked.
      const refusal = empty && registered && existsSync(dir) ? await joinedWorktreeRefusal(dir) : null;
      if (refusal) throw new Error(`kept: ${refusal}`);
      if (force && registered) {
        this.startedRemovals.add(dir);
        // Files that were never committed are dropped by a delete, but never put where the user does not look.
        const due = existsSync(dir) && !(await factoryGit.untrackedPaths(dir)).length;
        this.markDue(dir, due ? approved : null);
      }
      let outcome: 'removed' | 'absent' | { trashed: string };
      try {
        outcome = await this.removeOrTrash(projectDir, dir, force);
      } finally {
        // Gone, or git never let go of it: the next removal checks again.
        if (!existsSync(dir) || await factoryGit.worktreeRegistered(projectDir, dir)) this.startedRemovals.delete(dir);
      }
      this.deps.projectStore?.removeDirectory(projectId, dir);
      this.deps.projectStore?.save();
      if (outcome === 'absent') return `${dir} was already removed`;
      if (typeof outcome === 'object') return `${dir} could not be deleted: moved to ${outcome.trashed}`;
      return dropped.length ? `${dir} (dropped untracked/ignored: ${factoryGit.describePaths(dropped)})` : dir;
    }));
    steps.push(await attempt('delete branch', async () => {
      // The landed branch is the only proof that lets a retry finish a stranded directory: keep it while files are left there. An empty one needs no proof.
      if (factoryGit.hasContent(dir)) throw new Error(`${branch} kept: ${dir} still has files; Helm tries again by itself, or run factory_cleanup once it is free`);
      if (empty && await factoryGit.branchExists(projectDir, branch)) {
        // The tip is read before the proof is asked again, so a commit made in between keeps the branch.
        const seen = await factoryGit.branchTip(projectDir, branch);
        if (!(await empty())) throw new Error(`${branch} kept: it has commits of its own`);
        await factoryGit.deleteBranchAt(projectDir, branch, seen);
        logger.info(`[Factory] Deleted joined branch ${branch} (tip ${seen}) in ${projectDir}`);
        return branch;
      }
      const tip = await factoryGit.deleteMergedBranch(projectDir, branch, into);
      if (!tip) return `${branch} was already deleted`;
      logger.info(`[Factory] Deleted branch ${branch}, landed on ${into} (tip ${tip}) in ${projectDir}`);
      return branch;
    }));
    // Already inside the repo lock. A leftover is not a failed merge: the step reports, it never fails.
    const reconciled = await attempt('reconcile', async () => {
      const r = await this.reconcileRepo(projectDir, projectId);
      this.retryLeftovers(projectDir, projectId, r);
      return describeReconcile(r);
    });
    if (!reconciled.ok) this.retryStraySweep(projectDir, projectId, 0);
    steps.push({ ...reconciled, ok: true });
    return steps;
  }

  /**
   * Finish a merge or a spawn that stopped halfway and left a session, worktree or branch behind
   * (the session may already be closed: the recycle bin remembers where it was). The user or the
   * session's parent only. It never discards work: the branch is deleted only once it is part of its
   * parent's branch, and a worktree with uncommitted changes is refused by git. Idempotent.
   */
  async cleanup(callerSessionId: string | undefined, sessionRef: string): Promise<FactoryMergeResult> {
    const byUser = !callerSessionId || isMobileSessionId(callerSessionId);
    const live = this.findSession(sessionRef);
    const removed = live ? null : this.deps.removedSession?.(sessionRef) ?? null;
    const handle = live
      ? { sessionId: live.id, name: live.name, workingDir: live.workingDir, factoryId: live.factoryId, branch: live.factoryBranch, leadBranch: live.factoryLeadBranch, baseSha: live.factoryBaseSha, parentId: live.createdBySessionId }
      : removed
        ? { sessionId: removed.sessionId, name: removed.name, workingDir: removed.workingDir, factoryId: removed.factoryId, branch: removed.factoryBranch, leadBranch: removed.factoryLeadBranch, baseSha: removed.factoryBaseSha, parentId: removed.createdBySessionId }
        : null;
    if (!handle) throw new Error(`Nothing is known about session "${sessionRef}": it is neither open nor in the recycle bin.`);
    if (!handle.factoryId) throw new Error(`"${handle.name}" was not a factory member.`);
    if (!byUser && handle.parentId !== callerSessionId) {
      throw new Error(`Only the user, or the session that spawned "${handle.name}", can clean up after it.`);
    }
    if (!handle.branch || !handle.workingDir) throw new Error(`"${handle.name}" had no worktree and branch of its own: there is nothing to clean up.`);
    const factory = this.factories().mustGet(handle.factoryId);
    const project = this.deps.projectStore?.getById(factory.projectId);
    if (!project) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    const projectDir = factoryRepoDir(factory, project);
    // A recycle-bin record is data: never remove a directory that is not one of Helm's worktrees of this project.
    if (!factoryGit.samePath(dirname(handle.workingDir), factoryGit.worktreeRoot(projectDir))) {
      throw new Error(`"${handle.workingDir}" is not one of Helm's worktrees for this project: it is left alone.`);
    }
    const into = this.landsOn(handle.parentId, factory, projectDir);
    const { branch, workingDir, leadBranch, baseSha } = handle;
    const empty = leadBranch ? async () => !(await joinedBranchHasWork(projectDir, { branch, leadBranch, baseSha, target: factory.targetBranch })) : undefined;
    return this.inRepo(projectDir, async () => {
      // A lead without commits counts as landed, but its huddle goes on with this branch, and its new files are only in its folder.
      const next = this.nextLeadOn(factory.id, branch, handle.sessionId);
      if (next) throw new Error(`"${handle.name}" is not cleaned up: "${next.name}" (${next.id}) leads next and needs ${branch}. ${live ? this.handoverStep(live, next) : 'It calls factory_sync to take over.'}`);
      const owner = this.deps.sessionManager.getAllSessions().find(s => s.id !== handle.sessionId && s.factoryId === factory.id && s.factoryBranch === branch);
      if (owner) throw new Error(`"${handle.name}" is not cleaned up: "${owner.name}" (${owner.id}) works on ${branch} now. Clean up once that has landed.`);
      if (empty) {
        // Checked before the session is closed: a refusal must leave the worker able to go on.
        if (!(await empty())) throw new Error(`"${handle.name}" joined a huddle and has commits on ${branch} that are not in ${leadBranch}: it is not closed, so they are not lost. Merge them into the lead's branch with factory_merge.`);
        const refusal = await factoryGit.worktreeRegistered(projectDir, workingDir) && existsSync(workingDir) ? await joinedWorktreeRefusal(workingDir) : null;
        if (refusal) throw new Error(`"${handle.name}" joined a huddle and is not cleaned up: ${refusal}`);
      }
      // Unmerged work is never discarded here: that is what factory_merge is for.
      if (!empty && await factoryGit.branchExists(projectDir, branch) && !(await factoryGit.isLanded(projectDir, branch, into))) {
        throw new Error(`Branch "${branch}" is not merged into "${into}": clean-up would lose its work. Land it with factory_merge first.`);
      }
      const steps = await this.finishCleanup({ projectId: project.id, projectDir, dir: workingDir, branch, into, session: live, ...(empty ? { empty } : {}) });
      const ok = steps.every(step => step.ok);
      logger.info(`[Factory] ${factory.name}: cleanup of ${handle.name} ${ok ? 'complete' : 'incomplete'}`);
      return { ok, merged: false, steps };
    });
  }

  /**
   * factory_investigate: a worker (or, for one of its workers, a manager) starts an investigator in the
   * worker's worktree. The user's investigator pool is the permission and the cap; it takes no worker slot.
   */
  async investigate(callerSessionId: string | undefined, input: InvestigateInput): Promise<{ sessionId: string; plan: string; detail: string; roleWarning?: string }> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller?.factoryId || !caller.factoryRoleId || caller.factoryRoleId === ADHOC_ROLE_ID) throw new Error('factory_investigate is for a factory worker, or for the manager of one.');
    const question = cleanText('question', input.question);
    const tried = cleanText('tried', input.tried);
    const factoryId = caller.factoryId;
    const result = await this.mutex.run(`factory:${factoryId}`, async () => {
      const factory = this.factories().mustGet(factoryId);
      assertNotPaused(factory, 'spawned');
      const worker = this.workerToHelp(caller, input.worker);
      const plan = this.planOfWorker(worker);
      if (!plan) throw new Error(`"${worker.name}" has no plan at work to investigate.`);
      const planName = plan.humanId ?? plan.id;
      const running = this.investigations.activeFor([worker.id, ...planHuddle(plan, id => this.deps.sessionManager.getSession(id)).members.map(s => s.id)]);
      if (running) throw new Error(`"${running.name}" (${running.id}) is already investigating ${planName}: one at a time per plan. Its answer arrives as a message.`);
      if (!hasInvestigators(factory)) throw new Error(`Factory "${factory.name}" has no investigator tools: only the user adds them (Settings, Investigators). Go on without one, or ask your manager.`);
      const role = this.roles().resolve(INVESTIGATOR_ROLE_ID);
      const chosen = this.poolTool(factory, role.id, undefined)!;
      const cliTypeId = this.deps.resolveCliTypeId(chosen);
      if (!cliTypeId) throw new Error(`Unknown CLI type: ${chosen}`);
      this.checkQuota(cliTypeId, role);
      const weak = await this.enforcementToRecord(cliTypeId, role, `${factory.name} (investigator for ${worker.name})`);
      if (!this.deps.sessionManager.hasSession(worker.id)) throw new Error(`"${worker.name}" was closed meanwhile: nothing was started`);
      const name = `${planName} investigation`;
      const created = this.deps.sessionService.spawnCli(cliTypeId, worker.workingDir, name, {
        creatorSessionId: worker.id, roleId: role.id, factoryId, expectsResponse: true,
        initialPrompt: investigatorPrompt(worker, plan, { question, tried, huddle: input.huddle === true }),
        ...(weak ? { roleEnforcement: weak.level } : {}),
      });
      this.deps.sessionManager.updateSession(created.id, { reportsTo: worker.id });
      // On the plan: its notebook and its conversation are open to it.
      if (input.huddle) {
        try {
          this.deps.claimPlan(created.id, plan.id);
        } catch (error) {
          this.investigations.endFor(worker.id);
          throw error;
        }
      }
      return { worker, planId: plan.id, plan: planName, sessionId: created.id, name, ...(weak ? { roleWarning: weak.warning } : {}) };
    });
    this.factories().recordEvent(factoryId, {
      at: Date.now(), kind: 'spawn', text: `${caller.name} started ${result.name} (${INVESTIGATOR_ROLE_ID}): ${question.split('\n')[0]!.slice(0, 120)}`,
      sessionId: result.sessionId, planId: result.planId,
    });
    const self = caller.id === result.worker.id;
    void this.tellMember(self ? result.worker.createdBySessionId : result.worker.id, self
      ? `"${result.worker.name}" called an investigator on ${result.plan}. Nothing to do for you.`
      : `"${caller.name}" started an investigator for you on ${result.plan}: ${question}\nIts answer arrives as a message. Keep on with what is not blocked.`);
    return {
      sessionId: result.sessionId, plan: result.plan, ...(result.roleWarning ? { roleWarning: result.roleWarning } : {}),
      detail: `The investigator works in ${self ? 'your' : 'the worker\'s'} worktree. Its answer arrives ${self ? 'as a message: keep on with what is not blocked' : 'at the worker'}.`,
    };
  }

  /** A worker's plan, also when it has already marked it blocked (which is no longer a plan at work). */
  private planOfWorker(worker: SessionInfo): PlanItem | null {
    return this.deps.planManager.claimedPlanFor(worker.id) ?? (worker.currentPlanId ? this.deps.planManager.getItem(worker.currentPlanId) : null);
  }

  /** The worker an investigator is for: the caller, or one the calling manager spawned. */
  private workerToHelp(caller: SessionInfo, ref: string | undefined): SessionInfo & { workingDir: string } {
    const self = this.isWorker(caller);
    if (self && ref && this.findSession(ref)?.id !== caller.id) throw new Error('A worker asks for itself: leave worker out.');
    if (!self && !this.isManager(caller)) throw new Error('factory_investigate is for a factory worker, or for the manager of one.');
    if (!self && !ref?.trim()) throw new Error('Pass worker: the session id or name of the worker to help.');
    const worker = self ? caller : this.findSession(ref!.trim());
    if (!worker || !worker.factoryBranch || !worker.workingDir || !this.isWorker(worker) || (!self && worker.createdBySessionId !== caller.id)) {
      throw new Error(self ? 'You have no worktree of your own to investigate in.' : `"${ref}" is not a worker you spawned.`);
    }
    return worker as SessionInfo & { workingDir: string };
  }

  /**
   * factory_park: close a blocked worker and keep everything it made. The plan is marked blocked with the
   * reason, its slot is free, and the next factory_spawn on the plan goes on in the same worktree.
   */
  async park(callerSessionId: string | undefined, sessionRef: string, reasonText: string): Promise<{ ok: true; plan: string; branch: string; worktree: string; detail: string }> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    const reason = cleanText('reason', reasonText);
    const found = this.findSession(sessionRef);
    if (!caller || !found?.factoryId || found.createdBySessionId !== caller.id) throw new Error('factory_park is for the manager that spawned the worker.');
    const factory = this.factories().mustGet(found.factoryId);
    const projectDir = this.repoDir(factory);
    if (!projectDir) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    if (!this.isWorker(found) || !ownWorktree(found, projectDir)) throw new Error(`"${found.name}" is no worker with a worktree of its own: close it with session_close.`);
    if (found.factoryLeadBranch) throw new Error(`"${found.name}" joined a huddle, and its plan goes on without it: bring its commits in with factory_merge, or close it with factory_cleanup.`);
    await this.waitForIdle(caller, found, 'factory_park');
    return this.inRepo(projectDir, async () => {
      const worker = this.deps.sessionManager.getSession(found.id);
      if (!worker) throw new Error(`"${found.name}" is already closed.`);
      this.requireIdle(caller, worker, 'factory_park');
      if (worker.locked) throw new Error(`Session "${worker.name}" is locked: ask the user to unlock it first.`);
      const branch = worker.factoryBranch!;
      const dir = worker.workingDir!;
      const next = this.nextLeadOn(factory.id, branch, worker.id);
      if (next) throw new Error(`"${worker.name}" leads a huddle and "${next.name}" is still on the plan: merge or clean up the others first, or hand over the lead.`);
      const reviewer = this.reviewerIn(dir);
      if (reviewer) throw new Error(`Reviewer "${reviewer.name}" is testing in this worktree: park it after the reviewer has reported and been closed.`);
      const plan = this.planOfWorker(worker);
      if (!plan) throw new Error(`"${worker.name}" has no plan to mark as blocked.`);
      if (!this.deps.planManager.setState(plan.id, 'blocked', reason)) throw new Error(`Plan ${plan.humanId ?? plan.id} cannot be marked blocked (it is ${plan.status}): nothing was closed.`);
      const planName = plan.humanId ?? plan.id;
      // Recorded before the close: a stop in between leaves a worktree somebody knows about.
      this.factories().setParked(factory.id, [
        ...(this.factories().mustGet(factory.id).parked ?? []).filter(entry => entry.planId !== plan.id),
        { planId: plan.id, plan: planName, branch, reason, at: Date.now() },
      ]);
      this.investigations.endFor(worker.id);
      this.deps.sessionService.hardCloseSession(worker.id);
      this.factories().recordEvent(factory.id, { at: Date.now(), kind: 'park', text: `${caller.name} parked ${planName}: ${reason.split('\n')[0]!.slice(0, 120)}`, planId: plan.id });
      logger.info(`[Factory] ${factory.name}: parked ${planName} on ${branch} (${dir})`);
      return {
        ok: true as const, plan: planName, branch, worktree: dir,
        detail: `"${worker.name}" is closed and its slot is free. ${dir} is kept as it was. As soon as the block clears, call factory_spawn (roleId worker, planId ${planName}): the new worker goes on there.`,
      };
    });
  }

  /**
   * factory_cancel: the work on a plan is not wanted. Closes everyone on it and deletes their worktrees and
   * branches, landed or not. Without `confirm` (the lead's branch name) it only says what would be lost.
   * The plan stays, blocked as cancelled, so nothing takes it up again by itself. Given a worker that joined a
   * huddle, only that one goes and its plan carries on.
   */
  async cancel(callerSessionId: string | undefined, input: CancelInput): Promise<FactoryCancelResult> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller?.factoryId || !this.isManager(caller)) throw new Error('factory_cancel is for a factory manager or sequence manager.');
    const reason = cleanText('reason', input.reason);
    const factory = this.factories().mustGet(caller.factoryId);
    const projectDir = this.repoDir(factory);
    if (!projectDir) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    if (!input.planId === !input.sessionId) throw new Error('Pass either sessionId (the worker) or planId (everyone on the plan).');
    const named = input.sessionId ? this.findSession(input.sessionId) : null;
    if (input.sessionId && (!named?.factoryBranch || named.factoryId !== factory.id || !this.isWorker(named))) throw new Error(`"${input.sessionId}" is not a worker of this factory. For one that is already closed pass planId.`);
    const planRef = input.planId ?? this.planOfWorker(named!)?.id;
    if (!planRef) throw new Error(`"${named!.name}" has no plan: pass planId.`);
    const plan = this.planFor(planRef, factory);
    const planName = plan.humanId!;
    const single = named?.factoryLeadBranch ? named : null;
    // The factory's lock too: no worker may be started on the plan while its branch goes.
    return this.mutex.run(`factory:${factory.id}`, () => this.inRepo(projectDir, async () => {
      const usual = `${planName}-${slugify(plan.title)}`;
      const onPlan = this.planWorkers(plan, usual, projectDir);
      const workers = single ? onPlan.filter(w => w.id === single.id) : onPlan;
      if (single && !workers.length) throw new Error(`"${single.name}" is no longer on ${planName}: nothing was changed.`);
      const stranger = workers.find(w => w.factoryId !== factory.id);
      if (stranger) throw new Error(`"${stranger.name}" of another factory works on ${planName}: only that factory can cancel it.`);
      const mine = caller.factoryRoleId === FACTORY_MANAGER_ROLE_ID || (!!plan.sequenceId && caller.factorySequenceId === plan.sequenceId)
        || (workers.length > 0 && workers.every(w => w.createdBySessionId === caller.id));
      if (!mine) throw new Error(`${planName} is not yours to cancel: only the factory manager, or the manager of its sequence, can.`);
      const locked = workers.find(w => w.locked);
      if (locked) throw new Error(`Session "${locked.name}" is locked: ask the user to unlock it first.`);
      const parked = this.factories().mustGet(factory.id).parked?.find(entry => entry.planId === plan.id);
      const leadBranch = single ? single.factoryBranch! : workers.find(w => !w.factoryLeadBranch)?.factoryBranch ?? workers[0]?.factoryLeadBranch ?? parked?.branch ?? usual;
      // Only what Helm cut for this very plan: never a branch a factory lands on.
      if (!leadBranch.startsWith(`${planName}-`) || this.targetsIn(projectDir).includes(leadBranch)) throw new Error(`"${leadBranch}" is not a branch Helm made for ${planName}: nothing was changed.`);
      const branches: string[] = [];
      for (const branch of new Set([leadBranch, ...workers.map(w => w.factoryBranch!), ...(single ? [] : await joinedBranches(projectDir, leadBranch))])) {
        if (await factoryGit.branchExists(projectDir, branch)) branches.push(branch);
      }
      if (!branches.length && !workers.length) throw new Error(`There is no work on ${planName} to cancel: no worker and no branch.`);
      const trees = (await factoryGit.listWorktrees(projectDir)).filter(w => !!w.branch && branches.includes(w.branch) && factoryGit.isProjectWorktree(w.path, projectDir));

      if (input.confirm !== leadBranch) {
        const lost: string[] = [];
        for (const branch of branches) {
          const log = (await factoryGit.git(projectDir, ['log', '--oneline', '-n', '21', `refs/heads/${factory.targetBranch}..refs/heads/${branch}`, '--'])).split('\n').filter(Boolean);
          if (log.length) lost.push(`${branch}, commits not on ${factory.targetBranch}: ${factoryGit.describePaths(log)}`);
        }
        for (const tree of trees) {
          const files = existsSync(tree.path) ? await uncommittedIn(tree.path) : [];
          if (files.length) lost.push(`${tree.path}, never committed: ${factoryGit.describePaths(files)}`);
        }
        return {
          ok: false, cancelled: false, plan: planName, workers: workers.map(w => w.name), branches, lost,
          detail: `Nothing was changed${input.confirm ? `: confirm must be "${leadBranch}"` : ''}. ${lost.length ? 'This would be lost for good.' : 'Nothing would be lost.'} To cancel, call factory_cancel again with confirm "${leadBranch}". To keep the work for later, use factory_park instead.`,
        };
      }

      if (!single && !this.deps.planManager.setState(plan.id, 'blocked', `Cancelled: ${reason}`)) throw new Error(`Plan ${planName} cannot be marked cancelled (it is ${plan.status}): nothing was changed.`);
      const leftBehind: string[] = [];
      const deleted: Array<{ branch: string; tip: string }> = [];
      const failed = (what: string, error: unknown) => { leftBehind.push(`${what}: ${error instanceof Error ? error.message : error}`); };
      // Closing them all is no change of lead.
      for (const branch of branches) this.landing.add(branch);
      try {
        for (const worker of workers) this.investigations.endFor(worker.id);
        // A reviewer stands in a worktree that goes.
        const inTrees = this.deps.sessionManager.getAllSessions().filter(s => s.factoryId === factory.id && s.factoryRoleId === REVIEWER_ROLE_ID
          && !!s.workingDir && trees.some(tree => factoryGit.samePath(tree.path, s.workingDir!)));
        for (const session of [...inTrees, ...workers]) {
          try {
            this.settlePartOf(session);
            if (this.deps.sessionManager.hasSession(session.id)) this.deps.sessionService.hardCloseSession(session.id);
          } catch (error) { failed(session.name, error); }
        }
        for (const tree of trees) {
          try {
            this.markDue(tree.path, await this.deps.trash?.()?.approve(tree.path));
            await this.removeOrTrash(projectDir, tree.path, true);
            this.deps.projectStore?.removeDirectory(factory.projectId, tree.path);
          } catch (error) { failed(tree.path, error); }
        }
        this.deps.projectStore?.save();
        for (const branch of branches) {
          try {
            const tip = await factoryGit.branchTip(projectDir, branch);
            await factoryGit.deleteBranchAt(projectDir, branch, tip);
            deleted.push({ branch, tip });
          } catch (error) { failed(branch, error); }
        }
      } finally {
        for (const branch of branches) this.landing.delete(branch);
      }
      if (!single) this.unpark(factory.id, plan.id);
      this.factories().recordEvent(factory.id, { at: Date.now(), kind: 'cancel', text: `${caller.name} cancelled ${single ? `"${single.name}"` : planName}: ${reason.split('\n')[0]!.slice(0, 120)}`, planId: plan.id });
      logger.warn(`[Factory] ${factory.name}: ${caller.name} cancelled ${planName}; deleted ${deleted.map(d => `${d.branch} (tip ${d.tip})`).join(', ') || 'no branch'}${leftBehind.length ? `; left behind ${leftBehind.join('; ')}` : ''}`);
      return {
        ok: leftBehind.length === 0, cancelled: true, plan: planName, workers: workers.map(w => w.name), branches: deleted.map(d => `${d.branch} (tip ${d.tip})`), lost: [],
        ...(leftBehind.length ? { leftBehind } : {}),
        detail: single
          ? `"${single.name}" is closed, its worktree and branch deleted${leftBehind.length ? ', except what leftBehind names' : ''}. ${planName} goes on with its lead.`
          : `${planName} is cancelled: its workers are closed, their worktrees and branches deleted${leftBehind.length ? ', except what leftBehind names' : ''}. The plan stays, blocked as cancelled; factory_spawn on it starts again from a clean branch.`,
      };
    }));
  }

  private unpark(factoryId: string, planId: string): void {
    this.factories().setParked(factoryId, (this.factories().mustGet(factoryId).parked ?? []).filter(entry => entry.planId !== planId));
  }

  /** The push after a merge, as a step for the caller and as the merge log's push state: the one place the two are mapped. */
  private async pushStep(factory: Factory, home: BranchHome): Promise<{ step: FactoryMergeStep; push: Pick<FactoryMergeLanded, 'push' | 'error'> }> {
    if (!home.isTarget) {
      return { step: { step: 'push', ok: true, detail: `${home.branch} is not the target branch "${factory.targetBranch}": nothing to push` }, push: { push: 'local' } };
    }
    if (!factory.pushToRemote) return { step: { step: 'push', ok: true, detail: 'pushToRemote is off for this factory' }, push: { push: 'off' } };
    let skipped: string | undefined;
    const step = await attempt('push', async () => {
      const recorded = this.factories().get(factory.id)?.pushUrl;
      const outcome = await factoryGit.pushTargetBranch(home.dir, factory.targetBranch, recorded);
      // Nothing was recorded before the first member existed (no remote yet): the URL pushed to now becomes the one.
      if (outcome.pushed && !recorded) this.factories().recordPushUrl(factory.id, outcome.url);
      if (!outcome.pushed) skipped = outcome.reason;
      return outcome.pushed ? `${factory.targetBranch} -> ${outcome.remote} ${outcome.ref}` : `skipped: ${outcome.reason}`;
    });
    // A skipped push left the merge on this machine only: local, with the reason.
    const push: Pick<FactoryMergeLanded, 'push' | 'error'> = !step.ok ? { push: 'failed', error: step.detail }
      : skipped ? { push: 'local', error: skipped } : { push: 'ok' };
    const hint = step.ok ? '' : ` The merge stays. Call factory_push: Helm fetches what the remote gained, merges it into ${factory.targetBranch} and pushes again.`;
    return { step: { ...step, detail: step.detail + hint }, push };
  }

  /** The next step after a conflict, for whoever called factory_merge: a worker resolves in its own worktree; a manager, who never edits, has a worker do it. */
  private conflictFix(child: SessionInfo, into: string): string {
    if (child.factoryRoleId && this.roles().get(child.factoryRoleId)?.canSpawn) {
      return `Message "${child.name}": it spawns a worker to merge ${into} into its branch and resolve the conflicts, lands that worker with factory_merge, then tells you. Then call factory_merge again.`;
    }
    return `Message "${child.name}": it calls factory_sync to bring ${into} into its branch, resolves the conflicts, concludes with factory_commit, runs affected checks and reports back. Have the result reviewed again, then call factory_merge.`;
  }

  /**
   * factory_push, the factory manager's push of the target branch, callable any time so progress is
   * saved on the remote rather than lost: fetch the target branch's remote, merge what it gained (no-ff,
   * never a rebase, in the main checkout under the repository mutex), then push. Every merge whose push
   * failed takes the outcome. A conflict with the remote is aborted and left
   * to the user: no role edits the main checkout.
   */
  async push(callerSessionId: string | undefined): Promise<FactoryMergeResult> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller?.factoryId || caller.factoryRoleId !== FACTORY_MANAGER_ROLE_ID) throw new Error('factory_push is for the factory manager of a factory');
    const factory = this.factories().mustGet(caller.factoryId);
    assertNotPaused(factory, 'pushed');
    const project = this.deps.projectStore?.getById(factory.projectId);
    if (!project) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    const home = this.branchHome(caller, factory, factoryRepoDir(factory, project));
    return this.inRepo(home.dir, async () => {
      const upstream = await factoryGit.mergeUpstream(home.dir, factory.targetBranch, this.factories().get(factory.id)?.pushUrl)
        .catch((error: unknown) => {
          if (error instanceof factoryGit.CheckoutNotReadyError) {
            throw new Error(`${error.message} Nothing was fetched or pushed. Ask the user with factory_ask: "Please ${error.fix}, then tell me and I will push again."`);
          }
          return { merged: false as const, reason: error instanceof Error ? error.message : String(error) };
        });
      if (!upstream.merged) {
        const detail = 'conflicts' in upstream
          ? `What the remote gained conflicts with ${factory.targetBranch} in ${upstream.conflicts.join(', ')}. The merge was aborted; nothing changed and nothing was pushed. The conflict is in the user's own checkout, which no role edits: ask the user with factory_ask to resolve it (merge the remote into ${factory.targetBranch}), then call factory_push again.`
          : `Could not bring in the remote: ${upstream.reason}. Nothing was pushed. Ask the user with factory_ask if it needs them.`;
        this.factories().settleFailedPushes(factory.id, { push: 'failed', error: detail });
        return { ok: false, merged: false, ...('conflicts' in upstream ? { conflicts: upstream.conflicts } : {}), steps: [{ step: 'fetch', ok: false, detail }] };
      }
      const fetched: FactoryMergeStep = { step: 'fetch', ok: true, detail: upstream.commit ? `remote merged into ${factory.targetBranch} (${upstream.commit.slice(0, 8)})` : `${factory.targetBranch} already has everything the remote has` };
      const pushed = await this.pushStep(factory, home);
      this.factories().settleFailedPushes(factory.id, pushed.push);
      logger.info(`[Factory] ${factory.name}: push ${pushed.step.ok ? 'pushed' : 'failed'} (caller ${caller.name})`);
      return { ok: pushed.step.ok, merged: !!upstream.commit, steps: [fetched, pushed.step] };
    });
  }

  /**
   * The close gate: a session with a branch of its own cannot be closed while its worktree is
   * there, because closing would strand unmerged work. Its parent lands it with factory_merge.
   * Returns why, or null. Adhoc sessions, a factory manager and a branchless reviewer have no
   * such worktree. Every close path asks this through SessionManager.setCloseGuard.
   */
  closeBlock(session: SessionInfo): string | null {
    if (!session.factoryId || !session.factoryRoleId || session.factoryRoleId === ADHOC_ROLE_ID) return null;
    const factory = this.deps.factories()?.get(session.factoryId);
    const project = factory ? this.deps.projectStore?.getById(factory.projectId) : undefined;
    const parent = session.createdBySessionId ? this.deps.sessionManager.getSession(session.createdBySessionId)?.name : undefined;
    if (!factory || !project) {
      // Fail closed: Helm cannot say whether the work is merged, and the worktree it would strand is still on disk.
      const dir = session.workingDir;
      if (session.factoryBranch && dir && existsSync(dir) && /\.helm-worktrees$/i.test(basename(dirname(dir)))) {
        return `Session "${session.name}" still has its worktree ${dir}, but its factory or project no longer exists, so Helm cannot tell whether its work was merged. ` +
          'Closing it would strand that work: restore the factory or project, or clean up with factory_cleanup (the user, or the session that spawned it).';
      }
      return null;
    }
    const own = ownWorktree(session, factoryRepoDir(factory, project));
    if (!own) {
      // A manager has no worktree, but only it may land its workers: closing it first would strand them.
      const unlanded = session.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID
        ? this.deps.sessionManager.getAllSessions().filter(s => s.createdBySessionId === session.id && ownWorktree(s, factoryRepoDir(factory, project)))
        : [];
      if (!unlanded.length) return null;
      return `Session "${session.name}" still runs ${unlanded.map(s => `"${s.name}"`).join(', ')}, whose work only it can land: it lands them with factory_merge first.`;
    }
    if (session.factoryLeadBranch) {
      return `Session "${session.name}" joined a huddle and still has its worktree ${own}. ` +
        `${parent ? `Its parent "${parent}"` : 'Its parent'} merges its commits into the lead's branch with factory_merge, or closes it with factory_cleanup when it has none. Both refuse while it has uncommitted changes or new files, so no work is lost.`;
    }
    // A lead may go while another worker can take over: its branch, worktree and files all stay.
    if (session.factoryBranch && !this.landing.has(session.factoryBranch) && this.nextLeadOn(session.factoryId, session.factoryBranch, session.id)) return null;
    // No git here: this runs inside a synchronous removal on the main process, and whether the tree is dirty changes nothing about the answer.
    return `Session "${session.name}" still has its worktree ${own}. ` +
      `${parent ? `Its parent "${parent}"` : 'Its parent'} lands it with factory_merge, which merges the branch, removes the worktree and closes the session.`;
  }

  /**
   * The close gate as every close path enforces it: closeBlock, and a refusal goes on the floor's
   * event log. closeBlock stays a pure query (a UI may ask it without closing anything).
   */
  refuseClose(session: SessionInfo): string | null {
    const why = this.closeBlock(session);
    if (why && session.factoryId && this.deps.factories()?.get(session.factoryId)) {
      this.factories().recordEvent(session.factoryId, {
        at: Date.now(), kind: 'closeRefused', text: `Close of ${session.name} refused: its worktree is still there`, detail: why, sessionId: session.id,
      });
    }
    return why;
  }

  /** An id first, then a unique name: the same order the messaging gate and delivery use. */
  private findSession(ref: string): SessionInfo | null {
    const byId = this.deps.sessionManager.getSession(ref);
    if (byId) return byId;
    const named = this.deps.sessionManager.getAllSessions().filter(s => s.name === ref);
    if (named.length > 1) throw new Error(`Multiple sessions found with name: ${ref}. Use sessionId instead.`);
    return named[0] ?? null;
  }

  /** The factory -> manager -> sequence managers -> workers tree, as data (factory_status / factory:status). */
  status(filter: { projectId?: string; factoryId?: string } = {}): FactoryStatus {
    const factories = this.deps.factories();
    const roles = this.deps.roles();
    const ledger = this.deps.quotaLedger?.();
    const providers = new Map(ledger?.accounts().map(account => [account.scope, account.provider]) ?? []);
    return buildFactoryStatus({
      factories: factories?.list() ?? [],
      sessions: this.deps.sessionManager.getAllSessions(),
      roleWrite: roleId => roles?.get(roleId)?.write,
      repoDir: factory => this.repoDir(factory),
      startablePlans: projectId => {
        const dir = this.deps.projectStore?.getById(projectId)?.canonicalPath;
        return dir ? this.deps.planManager.getStartableForDirectory(dir) : [];
      },
      planOf: sessionId => this.deps.planManager.claimedPlanFor(sessionId),
      accountCap: session => {
        const scope = ledger?.scopeForSession(session);
        return ledger && scope ? factoryCapOf(quotaCapVerdict(ledger.get(scope)), providers.get(scope)) : null;
      },
    }, filter);
  }

  /** Every factory reduced to what the phone's Factory view shows (factory_summary). */
  summary(): FactorySummary[] {
    return this.status().factories.map(factory => {
      const plans = this.deps.planManager.getForProject(factory.projectId);
      const progress = factorySequenceProgress(factory, plans);
      const members = allMembers(factory.members);
      const fm = members.find(m => m.roleId === FACTORY_MANAGER_ROLE_ID);
      const planById = new Map(plans.map(plan => [plan.id, plan]));
      const sequenceCounts = factorySequencePlanCounts(factory, plans);
      // The recorded sequence; before the trunk model, the one its branch names (S-<slug>), else the one its members' plans sit in.
      const smSequence = (sm: MemberNode): string | undefined =>
        sm.sequenceId ?? [...sequenceCounts.keys()].find(id => this.sequenceBranch(id) === sm.branch)
        ?? allMembers(sm.children).map(m => m.planId && planById.get(m.planId)?.sequenceId).find((id): id is string => !!id);
      return {
        factoryId: factory.id,
        name: factory.name,
        paused: factory.paused === true,
        ...(fm ? { fmSessionId: fm.sessionId } : {}),
        sequencesDone: progress.done,
        sequencesTotal: progress.total,
        sequences: [...sequenceCounts].map(([id, count]) => ({
          id, title: this.deps.planManager.getSequence(id)?.title ?? id, ...count,
        })),
        members: members.map(member => {
          const session = this.deps.sessionManager.getSession(member.sessionId);
          const plan = member.planId ? planById.get(member.planId) : undefined;
          const eta = session?.eta;
          return {
            sessionId: member.sessionId, name: member.name, roleId: member.roleId,
            ...(plan ? { planId: plan.humanId ?? plan.id, planTitle: plan.title } : {}),
            ...(member.roleId === SEQUENCE_MANAGER_ROLE_ID && smSequence(member) ? { sequenceId: smSequence(member) } : {}),
            ...(session?.activityLevel ? { activityLevel: session.activityLevel } : {}),
            ...(session?.lastActiveAt ? { lastActiveAt: session.lastActiveAt } : {}),
            ...(eta ? { etaStartedAt: eta.startedAt ?? eta.setAt, etaAt: eta.at } : {}),
          };
        }),
        asks: factory.asks.map(ask => ({ askId: ask.sessionId, fromSessionId: ask.sessionId, fromRole: ask.roleId, text: ask.question, at: ask.at })),
      };
    });
  }

  /**
   * A factory manager or sequence manager puts a question to the user: it is recorded on the
   * factory, the caller is surfaced (its own row), and the question is posted into the
   * caller's Helm chat, which is how the user is reached and notified. The terminal is not used.
   */
  async ask(callerSessionId: string | undefined, input: { question: string; why: string; options?: string[] }): Promise<{ ok: true; chatSent: boolean; chatReason?: string }> {
    const caller = this.requireManager(callerSessionId, 'factory_ask');
    const question = input.question.trim();
    if (!question) throw new Error('question is required');
    this.factories().setPending(caller.factoryId!, {
      sessionId: caller.id, roleId: caller.factoryRoleId!, question, at: (this.deps.now ?? Date.now)(),
      ...(input.why.trim() ? { why: input.why.trim() } : {}),
      ...(input.options?.length ? { options: input.options } : {}),
    });
    this.deps.sessionManager.updateSession(caller.id, { surfaced: true });
    const options = input.options?.length ? `\n\nOptions:\n${input.options.map((option, index) => `${index + 1}. ${option}`).join('\n')}` : '';
    const chat = await this.deps.sendChat(caller.id, `Question for you (${caller.name}):\n${question}\n\nWhy: ${input.why.trim() || 'not given'}${options}`);
    return { ok: true, chatSent: chat.sent, ...(chat.reason ? { chatReason: chat.reason } : {}) };
  }

  /**
   * The manager decides when to fold back: its ask moves to the factory's settled history (with its
   * note of the answer, if given) and its surfaced flag clears; the chat history stays. A human-sent prompt to the asker
   * after the ask also settles it (see HelmControlService.setFactoryManager); Helm's own deliveries never do.
   */
  settle(callerSessionId: string | undefined, answer?: string): { ok: true; settled: boolean } {
    const caller = this.requireManager(callerSessionId, 'factory_settle');
    const settled = this.factories().clearPending(caller.factoryId!, caller.id, answer, (this.deps.now ?? Date.now)());
    this.deps.sessionManager.updateSession(caller.id, { surfaced: false });
    return { ok: true, settled };
  }

  /**
   * Commit everything in the caller's own worktree (factory_commit). A sandboxed CLI cannot write the
   * worktree's git metadata (it lives in the main checkout's .git, which codex never lets a sandbox
   * write), so Helm makes the commit for it, outside the sandbox. Only a member with a Helm branch,
   * standing in its own worktree on that branch, may commit; an empty change is refused. It also
   * concludes a factory_sync that stopped on conflicts, once no conflict marker is left.
   */
  async commit(callerSessionId: string | undefined, message: string): Promise<{ ok: true; sha: string; branch: string }> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller?.factoryId) throw new Error('factory_commit is for a factory member working in its own worktree');
    const text = message.trim();
    if (!text) throw new Error('factory_commit needs a commit message');
    const factory = this.factories().get(caller.factoryId);
    const project = factory ? this.deps.projectStore?.getById(factory.projectId) : undefined;
    if (!project) throw new Error('The factory\'s project no longer exists');
    const repo = factoryRepoDir(factory!, project);
    const dir = ownWorktree(caller, repo);
    if (!dir || !caller.factoryBranch) throw new Error(`"${caller.name}" has no worktree of its own: only a member factory_spawn gave a branch may commit`);
    return this.inRepo(repo, async () => {
      const branch = await factoryGit.currentBranch(dir);
      if (branch !== caller.factoryBranch) throw new Error(`Your worktree is on ${branch ?? 'a detached HEAD'}, not your branch ${caller.factoryBranch}: switch back before committing`);
      const merging = await factoryGit.mergeInProgress(dir);
      const unresolved = merging ? await factoryGit.filesWithConflictMarkers(dir) : [];
      if (unresolved.length) throw new Error(`Conflict markers are still in ${unresolved.join(', ')}: resolve them, then call factory_commit again.`);
      await factoryGit.git(dir, ['add', '-A']);
      const staged = (await factoryGit.git(dir, ['diff', '--cached', '--name-only'])).trim();
      // A merge resolved to exactly this branch's side changes no file, but must still be recorded.
      if (!staged && !merging) throw new Error('Nothing to commit: the worktree has no changes');
      await factoryGit.git(dir, ['commit', '-m', text]);
      const sha = (await factoryGit.git(dir, ['rev-parse', 'HEAD'])).trim();
      logger.info(`[Factory] ${caller.name} committed ${sha.slice(0, 8)} on ${branch}`);
      return { ok: true as const, sha, branch };
    });
  }

  /**
   * Hand a sequence to a factory (factory_add_sequence): the user, any session outside a factory, or the
   * factory's own manager. Members of any factory are refused otherwise. Idempotent; the FM is told.
   */
  async addSequence(callerSessionId: string | undefined, factoryId: string, sequenceId: string): Promise<{ ok: true; factoryId: string; sequenceId: string; added: boolean }> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    const who = caller ? `${caller.name} (${caller.id})` : 'the user';
    const refuse = (reason: string): never => {
      logger.info(`[Factory] factory_add_sequence refused for ${who}: ${reason}`);
      throw new Error(reason);
    };
    const factory = this.factories().get(factoryId) ?? refuse(`Factory not found: ${factoryId}`);
    if (caller?.factoryId && !(caller.factoryId === factory.id && caller.factoryRoleId === FACTORY_MANAGER_ROLE_ID)) {
      refuse(`A member of factory ${caller.factoryId} may not hand sequences to "${factory.name}"; only the user, a session outside any factory, or its factory manager may`);
    }
    const sequence = this.deps.planManager.getSequence(sequenceId) ?? refuse(`Sequence not found: ${sequenceId}`);
    if (sequence.archivedAt) refuse(`Sequence "${sequence.title}" is archived and cannot be added to a factory`);
    const projectId = sequence.projectId ?? this.deps.projectStore?.findByPath(sequence.dirPath)?.id;
    if (projectId !== factory.projectId) refuse(`Sequence "${sequence.title}" belongs to another project than factory "${factory.name}"`);
    const added = this.factories().addSequence(factory.id, sequence.id);
    if (!added) {
      logger.info(`[Factory] ${factory.name}: sequence "${sequence.title}" (${sequence.id}) already listed; ${who} re-added it`);
      return { ok: true, factoryId: factory.id, sequenceId: sequence.id, added };
    }
    logger.info(`[Factory] ${factory.name}: sequence "${sequence.title}" (${sequence.id}) added by ${who}`);
    const fm = this.deps.sessionManager.getAllSessions().find(s => s.factoryId === factory.id && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
    if (fm && fm.id !== caller?.id) {
      const from = caller ? { id: caller.id, name: caller.name } : { id: 'user', name: 'user' };
      try {
        const now = this.factories().get(factory.id) ?? factory;
        const hasSm = this.deps.sessionManager.getAllSessions().some(s => s.factoryId === factory.id && s.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID);
        const handover = (now.sequenceIds?.length ?? 0) > 1 && !hasSm
          ? ' The factory now has more than one sequence: start a sequence manager for each (factory_spawn roleId sequence-manager). The first one you start takes over the workers and reviewers you are running.'
          : '';
        await this.deps.messageSession(fm.id, from, `[Helm] New sequence "${sequence.title}" (${sequence.id}) queued by ${caller?.name ?? 'the user'}.${handover}`);
      } catch (error) {
        logger.warn(`[Factory] ${factory.name}: could not tell ${fm.name} about sequence ${sequence.id}: ${error}`);
      }
    }
    return { ok: true, factoryId: factory.id, sequenceId: sequence.id, added };
  }

  private requireManager(callerSessionId: string | undefined, tool: string): SessionInfo {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    const isManager = caller?.factoryRoleId === FACTORY_MANAGER_ROLE_ID || caller?.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID;
    if (!caller || !isManager || !caller.factoryId) throw new Error(`${tool} is for a factory manager or sequence manager of a factory`);
    return caller;
  }

  /**
   * The factory with this sequence's round cleared when its round plan was finished outside a merge
   * (plan_complete): a round that is done must not hold the sequence shut.
   */
  private settledUatRound(factory: Factory, sequenceId: string): Factory {
    const round = uatRoundOf(factory, sequenceId);
    if (!round.planId || this.deps.planManager.getItem(round.planId)?.status !== 'done') return factory;
    return this.factories().setUatRound(factory.id, sequenceId, { landed: 0 });
  }

  /** A landed plan counts toward its sequence's next UAT round; the landing that makes one due tells the sequence's manager. Never fails the merge. */
  private countUatLanding(factory: Factory, planId: string | undefined, sha: string | undefined): void {
    try {
      const plan = planId ? this.deps.planManager.getItem(planId) : null;
      // No new commit: a retried merge finishing the cleanup of a landing already counted.
      if (!plan?.sequenceId || !sha) return;
      const current = this.factories().mustGet(factory.id);
      const { round, due } = uatAfterLanding(current, plan.sequenceId, plan.id);
      this.factories().setUatRound(factory.id, plan.sequenceId, round);
      if (!due) return;
      const sessions = this.deps.sessionManager.getAllSessions().filter(s => s.factoryId === factory.id);
      const manager = sessions.find(s => s.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID && s.factorySequenceId === plan.sequenceId)
        ?? sessions.find(s => s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
      if (!manager) return;
      const title = this.deps.planManager.getSequence(plan.sequenceId)?.title ?? plan.sequenceId;
      logger.info(`[Factory] ${factory.name}: UAT round due for sequence ${title} (${round.landed} landed, every ${uatEveryOf(current)}); telling ${manager.name}`);
      // Not awaited: delivery waits on the recipient, and this runs inside the merge lock.
      void Promise.resolve(this.deps.messageSession(manager.id, null, uatDueNotice(current, title, round.landed)))
        .catch(error => logger.warn(`[Factory] ${factory.name}: could not tell ${manager.name} a UAT round is due: ${error}`));
    } catch (error) {
      logger.warn(`[Factory] ${factory.name}: UAT count after landing ${planId} failed: ${error}`);
    }
  }

  /**
   * The user pauses or resumes. On resume the factory manager is told: a spawn or merge it was
   * refused while paused would otherwise leave it idle, waiting for news that never comes.
   */
  setPaused(id: string, paused: boolean): Factory {
    const wasPaused = this.factories().mustGet(id).paused === true;
    const factory = this.factories().setPaused(id, paused);
    if (!wasPaused || paused) return factory;
    const manager = this.deps.sessionManager.getAllSessions().find(s => s.factoryId === id && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
    if (manager) {
      void Promise.resolve(this.deps.messageSession(manager.id, null, FACTORY_RESUMED_NOTICE))
        .catch(error => logger.warn(`[Factory] ${factory.name}: could not tell ${manager.name} the factory resumed: ${error}`));
    }
    return factory;
  }

  /** The pool's pick for a role, counting that role's live members per tool (by resolved CLI type id); undefined without a pool. */
  private poolTool(factory: Factory, roleId: string, requested: string | undefined): string | undefined {
    const pool = factory.toolPools?.[roleId as FactoryPoolRole];
    if (!pool?.length) return undefined;
    const resolve = (id: string) => this.deps.resolveCliTypeId(id) ?? id;
    const running = new Map<string, number>();
    for (const s of this.deps.sessionManager.getAllSessions()) {
      if (s.helperForFactoryId
        ? s.helperForFactoryId !== factory.id || roleId !== 'worker'
        : s.factoryId !== factory.id || s.factoryRoleId !== roleId) continue;
      const id = resolve(s.cliType);
      running.set(id, (running.get(id) ?? 0) + 1);
    }
    return pickPoolTool(roleId, pool.map(tool => ({ cliType: resolve(tool.cliType), max: tool.max })), running, requested ? resolve(requested) : undefined);
  }

  private isWorker(session: SessionInfo): boolean {
    if (session.helperForFactoryId) return true;
    const role = session.factoryRoleId ? this.roles().get(session.factoryRoleId) : undefined;
    return !!role && ownsWorktree(role);
  }

  /** Workers running in this factory: live sessions whose role owns a worktree. */
  private checkWorkerCap(factory: Factory, role: RoleDefinition): void {
    if (!ownsWorktree(role)) return;
    const running = this.deps.sessionManager.getAllSessions().filter(s =>
      (s.helperForFactoryId ?? s.factoryId) === factory.id && this.isWorker(s)).length;
    if (running >= factory.maxWorkers) {
      throw new Error(`Factory "${factory.name}" already runs ${running} of ${factory.maxWorkers} workers: merge or close one first, or raise maxWorkers with factory_update`);
    }
  }

  /**
   * Quota is per ACCOUNT (the provider and config home a CLI type bills to; several CLI types can share
   * one), read from the profile's ledger. A current reading pauses new work at weekly >= 85% or
   * five-hour >= 90%. A reading that is stale, invalid (a window already reset) or missing does not lift
   * the cap, since nobody can say it is safe: it allows one running worker on the account at a time.
   */
  private checkQuota(cliTypeId: string, role: RoleDefinition): void {
    const ledger = this.deps.quotaLedger?.();
    const scope = ledger?.scopeForCliType(cliTypeId);
    if (!ledger || !scope) return; // no subscription quota to protect (an API key, a plain shell)
    const reading = ledger.get(scope);
    const verdict = quotaCapVerdict(reading);
    if (verdict.state === 'paused') {
      const used = Math.round(verdict.usedPercent);
      throw new Error(verdict.window === 'weekly'
        ? `The weekly quota of this CLI type's account is ${used}% used (cap ${verdict.capPercent}%): not starting more work on it. Use an account with room or wait for the reset.`
        : `The five-hour quota of this CLI type's account is ${used}% used (cap ${verdict.capPercent}%): not starting more work on it. Wait for the window to reset, or use another account.`);
    }
    if (verdict.state === 'allowed') return;
    if (!ownsWorktree(role)) return;
    const running = this.deps.sessionManager.getAllSessions().filter(session =>
      this.isWorker(session) && ledger.scopeForSession(session) === scope).length;
    if (running >= QUOTA_UNKNOWN_MAX_WORKERS) {
      throw new Error(`There is no current quota reading for this CLI type's account (${reading ? 'it is stale or a window has reset' : 'none was ever reported'}), so the cap cannot be checked: at most ${QUOTA_UNKNOWN_MAX_WORKERS} worker runs on it at a time until a reading arrives. Merge or close the running worker, or use another account.`);
    }
  }

  /**
   * Whether a factory (or, with sequenceId, one of its sequences) may be closed: the shared rule in
   * session/factory-close.ts over facts gathered now. Read-only; every result is logged.
   */
  async closeCheck(factoryId: string, sequenceId?: string): Promise<CloseReadiness> {
    const factory = this.factories().mustGet(factoryId);
    const readiness = closeReadiness(factory, await this.closeFacts(factory, sequenceId));
    const failing = readiness.checks.filter(check => !check.ok).map(check => check.id);
    logger.info(`[Factory] Close check ${factory.name}${sequenceId ? ` (sequence ${sequenceId})` : ''}: ${failing.length ? `failing ${failing.join(', ')}` : 'ready'}`);
    return readiness;
  }

  /**
   * Close a factory: only the user or a session outside every factory (its own manager included is
   * refused), and only when every MUST check passes, re-run right now. Closes the factory manager,
   * then deletes the record. Plans, sequences, the repository and its branches are kept.
   */
  async close(callerSessionId: string | undefined, factoryId: string): Promise<{ ok: true; closedSessionIds: string[] }> {
    const factory = this.factories().mustGet(factoryId);
    const caller = callerSessionId && !isMobileSessionId(callerSessionId) ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (caller && (caller.factoryId || (caller.factoryRoleId && caller.factoryRoleId !== ADHOC_ROLE_ID))) {
      const why = `factory_delete is not available to a session inside a factory ("${caller.name}"): the user closes a factory.`;
      logger.warn(`[Factory] Close of ${factory.name} refused for ${caller.name} (${caller.id}): ${why}`);
      throw new Error(why);
    }
    const readiness = await this.closeCheck(factoryId);
    const who = caller ? `${caller.name} (${caller.id})` : 'the user';
    if (!readiness.ok) {
      const reasons = closeRefusal(readiness);
      logger.warn(`[Factory] Close of ${factory.name} refused for ${who}: ${reasons}`);
      throw new Error(`Factory "${factory.name}" cannot be closed yet: ${reasons}`);
    }
    const managers = this.deps.sessionManager.getAllSessions().filter(s => s.factoryId === factoryId && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
    for (const manager of managers) this.deps.sessionService.hardCloseSession(manager.id);
    this.factories().delete(factoryId);
    logger.info(`[Factory] Closed ${factory.name} (${factoryId}) for ${who}: manager(s) closed ${managers.map(m => m.name).join(', ') || 'none'}; record deleted; plans, sequences and branches kept`);
    return { ok: true, closedSessionIds: managers.map(m => m.id) };
  }

  /**
   * Force close (desktop only, never an MCP tool): no checks. Hard-closes every member — workers,
   * sequence managers, factory manager — with no memory pass, puts every in-progress plan (coding or
   * review) back to coding, and deletes the record. With `discardWork` the factory's worktrees and
   * branches are force-removed (best effort, what stays is reported); without it they are kept and the
   * next spawn for the same plan reuses them (createWorktree).
   */
  async forceClose(factoryId: string, options: { discardWork: boolean }): Promise<{ ok: true; closedSessionIds: string[]; resetPlans: string[]; leftBehind: string[] }> {
    const factory = this.factories().mustGet(factoryId);
    const facts = await this.closeFacts(factory);
    const members = this.deps.sessionManager.getAllSessions().filter(s => s.factoryId === factoryId);
    for (const member of members) {
      try {
        this.forceCloseMember(member);
      } catch (error) { logger.error(`[Factory] Force close ${factory.name}: could not close ${member.name}: ${error}`); }
    }
    const planDir = this.deps.projectStore?.getById(factory.projectId)?.canonicalPath;
    const plans = planDir ? this.deps.planManager.getForDirectory(planDir) : [];
    const sequences = new Set(factory.sequenceIds ?? []);
    const resetPlans = this.backToCoding(plans.filter(plan => !!plan.sequenceId && sequences.has(plan.sequenceId)));
    const leftBehind: string[] = [];
    const projectDir = this.repoDir(factory);
    if (options.discardWork && projectDir) {
      await this.inRepo(projectDir, async () => {
        for (const path of facts.worktrees) {
          try {
            this.markDue(path, await this.deps.trash?.()?.approve(path)); // the user chose to discard it
            await this.removeOrTrash(projectDir, path, true);
          } catch (error) { leftBehind.push(`${path}: ${error instanceof Error ? error.message : error}`); }
        }
        const branches = new Set([...facts.unmergedBranches, ...members.map(m => m.factoryBranch).filter((b): b is string => !!b && b !== factory.targetBranch)]);
        for (const branch of branches) {
          try { if (await factoryGit.branchExists(projectDir, branch)) await factoryGit.git(projectDir, ['branch', '-D', branch]); } catch (error) { leftBehind.push(`${branch}: ${error instanceof Error ? error.message : error}`); }
        }
      });
    }
    this.factories().delete(factoryId);
    logger.warn(`[Factory] FORCE closed ${factory.name} (${factoryId}): ${members.length} session(s) closed, plans back to coding ${resetPlans.join(', ') || 'none'}, work ${options.discardWork ? `discarded${leftBehind.length ? `, left behind ${leftBehind.join('; ')}` : ''}` : 'kept for reuse'}`);
    return { ok: true, closedSessionIds: members.map(m => m.id), resetPlans, leftBehind };
  }

  /** The user chose to stop this member: a lock does not keep it. */
  private forceCloseMember(member: SessionInfo): void {
    if (member.locked) this.deps.sessionManager.updateSession(member.id, { locked: false });
    this.deps.sessionService.hardCloseSession(member.id);
  }

  /** Plans whose worker was closed: one in review goes back to coding, one in coding stays there. Returns both. */
  private backToCoding(plans: readonly PlanItem[]): string[] {
    const active = plans.filter(isInProgress);
    for (const plan of active) if (plan.status === 'review') this.deps.planManager.setState(plan.id, 'coding');
    return active.map(plan => plan.humanId ?? plan.id);
  }

  /** The facts the close rule judges. A git failure is reported, never swallowed: the work check fails closed. */
  private async closeFacts(factory: Factory, sequenceId?: string): Promise<CloseFacts> {
    const planDir = this.deps.projectStore?.getById(factory.projectId)?.canonicalPath;
    const projectDir = this.repoDir(factory);
    const plans = planDir ? this.deps.planManager.getForDirectory(planDir) : [];
    const planById = new Map(plans.map(plan => [plan.id, plan]));
    const node = this.status({ factoryId: factory.id }).factories.find(f => f.id === factory.id);
    const sequences = sequenceId ? new Set([sequenceId]) : factorySequenceIds({ sequenceIds: factory.sequenceIds, members: node?.members ?? [] }, plans);
    const tree = node?.members ?? [];
    const inScope = (m: MemberNode) => !sequenceId || (!!m.planId && planById.get(m.planId)?.sequenceId === sequenceId);
    // In sequence scope its manager and whoever it spawned count too, though they may hold no plan of it.
    const smBranch = sequenceId ? this.sequenceBranch(sequenceId) : undefined;
    const managers = sequenceId ? sequenceManagers(tree, sequenceId, smBranch, inScope) : [];
    const managerIds = new Set(managers.map(m => m.sessionId));
    const scoped = sequenceId
      ? [...new Map([...allMembers(tree).filter(inScope), ...managers.flatMap(m => allMembers([m]))].map(m => [m.sessionId, m])).values()]
      : allMembers(tree);
    const members = scoped.filter(m => m.roleId !== FACTORY_MANAGER_ROLE_ID);
    const factoryPlans = plans.filter(plan => plan.status !== 'suggested' && !!plan.sequenceId && sequences.has(plan.sequenceId));
    const memberIds = new Set(members.map(m => m.sessionId));
    const asks = (factory.asks ?? []).filter(ask => !sequenceId || memberIds.has(ask.sessionId));
    const facts: CloseFacts = {
      ...(sequenceId ? { sequenceId } : {}),
      // The sequence's own manager is what removing it closes, as the factory manager is for a factory.
      liveMembers: members.filter(m => !managerIds.has(m.sessionId)).map(m => `${m.name ?? m.sessionId} (${m.roleId})`),
      worktrees: [],
      unmergedBranches: [],
      openAsks: asks.map(ask => this.deps.sessionManager.getSession(ask.sessionId)?.name ?? ask.sessionId),
      activePlans: factoryPlans.filter(p => p.status === 'coding' || p.status === 'review').map(p => `${p.humanId ?? p.id} (${p.status})`),
      failedPushes: (factory.merges ?? []).filter(m => m.state === 'merged' && m.push === 'failed').length,
      queuedPlans: factoryPlans.filter(p => p.status === 'planning' || p.status === 'ready' || p.status === 'blocked').map(p => p.humanId ?? p.id),
    };
    if (!projectDir) return { ...facts, gitError: `project ${factory.projectId} not found` };
    try {
      const prefixes = factoryPlans.map(p => p.humanId).filter((id): id is string => !!id).map(id => `${id}-`);
      const memberBranches = new Set([...members.map(m => m.branch), smBranch].filter((b): b is string => !!b && b !== factory.targetBranch));
      const isFactoryBranch = (branch: string) => memberBranches.has(branch) || prefixes.some(prefix => branch.startsWith(prefix));
      const branches = (await factoryGit.localBranches(projectDir)).filter(isFactoryBranch);
      facts.worktrees = (await factoryGit.listWorktrees(projectDir))
        .filter(w => w.branch && isFactoryBranch(w.branch) && factoryGit.isProjectWorktree(w.path, projectDir)).map(w => w.path);
      for (const branch of branches) {
        if (!(await factoryGit.isLanded(projectDir, branch, factory.targetBranch))) facts.unmergedBranches.push(branch);
      }
      // The sequence manager's own worktree goes with it on removal: it passes while its branch holds no unmerged work.
      if (smBranch && !facts.unmergedBranches.includes(smBranch)) {
        const smWorktrees = new Set((await factoryGit.listWorktrees(projectDir)).filter(w => w.branch === smBranch).map(w => w.path));
        facts.worktrees = facts.worktrees.filter(path => !smWorktrees.has(path));
      }
      return facts;
    } catch (error) {
      return { ...facts, gitError: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The branch a sequence's manager worked on before the trunk model. */
  private sequenceBranch(sequenceId: string): string | undefined {
    const sequence = this.deps.planManager.getSequence(sequenceId);
    return sequence ? sequenceBranchName(sequence) : undefined;
  }

  /**
   * Remove a sequence from a factory (factory_remove_sequence): the user, a session outside any factory, or
   * the factory's own manager. Only when the close rule passes for that sequence, re-run now. Closes its
   * sequence manager, removes the worktree and merged S-* branch a manager from before the trunk model
   * has (best effort: what is left is reported), and unlinks it from the factory. Plans and the sequence itself are kept.
   */
  removeSequence(callerSessionId: string | undefined, factoryId: string, sequenceId: string): Promise<SequenceRemoved> {
    // The spawn lock: a member still starting is seen, and a spawn that waits behind this is refused.
    return this.mutex.run(`factory:${factoryId}`, () => this.removeSequenceLocked(callerSessionId, factoryId, sequenceId));
  }

  private async removeSequenceLocked(callerSessionId: string | undefined, factoryId: string, sequenceId: string): Promise<SequenceRemoved> {
    const caller = callerSessionId && !isMobileSessionId(callerSessionId) ? this.deps.sessionManager.getSession(callerSessionId) : null;
    const who = caller ? `${caller.name} (${caller.id})` : 'the user';
    const refuse = (reason: string): never => {
      logger.warn(`[Factory] factory_remove_sequence refused for ${who}: ${reason}`);
      throw new Error(reason);
    };
    const factory = this.factories().get(factoryId) ?? refuse(`Factory not found: ${factoryId}`);
    if (caller?.factoryId && !(caller.factoryId === factory.id && caller.factoryRoleId === FACTORY_MANAGER_ROLE_ID)) {
      refuse(`A member of factory ${caller.factoryId} may not remove sequences from "${factory.name}"; only the user, a session outside any factory, or its factory manager may`);
    }
    const sequence = this.deps.planManager.getSequence(sequenceId) ?? refuse(`Sequence not found: ${sequenceId}`);
    if (!factory.sequenceIds?.includes(sequence.id)) refuse(`Sequence "${sequence.title}" is not part of factory "${factory.name}"`);
    const readiness = await this.closeCheck(factory.id, sequence.id);
    if (!readiness.ok) refuse(`Sequence "${sequence.title}" cannot be removed from "${factory.name}" yet: ${closeRefusal(readiness)}`);
    const branch = sequenceBranchName(sequence);
    const planIds = new Set(this.deps.planManager.getForProject(factory.projectId).filter(p => p.sequenceId === sequence.id).map(p => p.id));
    const tree = this.status({ factoryId: factory.id }).factories.find(node => node.id === factory.id)?.members ?? [];
    const managers = sequenceManagers(tree, sequence.id, branch, m => !!m.planId && planIds.has(m.planId));
    const notes: string[] = [];
    if (!managers.length) {
      notes.push('no sequence manager found for this sequence; close it by hand if one runs');
      logger.warn(`[Factory] ${factory.name}: no sequence manager found for "${sequence.title}" (${sequence.id}); close it by hand if one runs`);
    }
    for (const manager of managers) {
      this.deps.sessionService.hardCloseSession(manager.sessionId);
      logger.info(`[Factory] ${factory.name}: closed sequence manager ${manager.name} (${manager.sessionId}) of "${sequence.title}"`);
    }
    const steps: FactoryMergeStep[] = [];
    for (const target of managerBranches(factory, sequence, managers)) {
      steps.push(...await this.removeSequenceBranch(factory, target).catch((error): FactoryMergeStep[] =>
        [{ step: 'remove worktree', ok: false, detail: `${target}: ${error instanceof Error ? error.message : String(error)}` }]));
    }
    const leftBehind = steps.filter(step => !step.ok).map(step => `${step.step}: ${step.detail}`);
    for (const step of steps) logger[step.ok ? 'info' : 'warn'](`[Factory] ${factory.name}: ${step.step} for "${sequence.title}": ${step.detail}`);
    this.factories().removeSequence(factory.id, sequence.id);
    logger.info(`[Factory] ${factory.name}: sequence "${sequence.title}" (${sequence.id}) removed by ${who}; ${managers.length} manager(s) closed; unlinked${leftBehind.length ? `; left behind: ${leftBehind.join(' | ')}` : ''}`);
    return { ok: true, factoryId: factory.id, sequenceId: sequence.id, closedSessionIds: managers.map(m => m.sessionId), steps, leftBehind, notes };
  }

  /** What the X on a sequence's band asks (P-3396). Read-only. */
  async sequenceRemovalQuestion(factoryId: string, sequenceId: string): Promise<SequenceRemovalQuestion> {
    const { factory, sequence } = this.listedSequence(factoryId, sequenceId);
    return this.removalQuestion(factory, sequence);
  }

  /**
   * The user's answer to that question (desktop only, never an MCP tool): the sequence leaves the factory
   * whether or not the close rule passes. Only sessions the user was told about are closed: anyone else
   * found now closes nothing and returns the question again. Deletes nothing: every worktree and branch is
   * kept, and the next spawn for the same plan reuses its own.
   */
  removeSequenceConfirmed(factoryId: string, sequenceId: string, told: SequenceRemovalTold): Promise<SequenceRemovalResult> {
    // The spawn lock: a member still starting is seen, and a spawn that waits behind this is refused.
    return this.mutex.run(`factory:${factoryId}`, async (): Promise<SequenceRemovalResult> => {
      // Nothing is awaited up to the last close, so who is checked is who is closed.
      const { factory, sequence } = this.listedSequence(factoryId, sequenceId);
      const question = this.removalQuestion(factory, sequence);
      const untold = question.members.filter(m => !told.sessionIds.includes(m.sessionId)).map(m => m.name);
      if (untold.length) {
        logger.info(`[Factory] ${factory.name}: removal of "${sequence.title}" asked again, not told about ${untold.join(', ')}`);
        return { removed: false, question };
      }
      const leftBehind: string[] = [];
      const closedSessionIds: string[] = [];
      for (const { sessionId, name } of question.members) {
        try {
          this.forceCloseMember(this.deps.sessionManager.getSession(sessionId)!);
          closedSessionIds.push(sessionId);
        } catch (error) { leftBehind.push(`${name}: ${error instanceof Error ? error.message : error}`); }
      }
      const resetPlans = this.backToCoding(this.plansLosingWorker(factory, sequence.id));
      this.factories().removeSequence(factory.id, sequence.id);
      logger.warn(`[Factory] ${factory.name}: sequence "${sequence.title}" (${sequence.id}) removed by the user; closed ${question.members.map(m => m.name).join(', ') || 'nobody'}; plans in coding ${resetPlans.join(', ') || 'none'}`);
      if (leftBehind.length) logger.warn(`[Factory] ${factory.name}: left behind by the removal of "${sequence.title}": ${leftBehind.join(' | ')}`);
      this.tellManagerSequenceRemoved(factory, sequence);
      return { removed: true, closedSessionIds, resetPlans, leftBehind };
    });
  }

  private listedSequence(factoryId: string, sequenceId: string): { factory: Factory; sequence: PlanSequence } {
    const factory = this.factories().mustGet(factoryId);
    const sequence = this.deps.planManager.getSequence(sequenceId);
    if (!factory.sequenceIds?.includes(sequenceId)) throw new Error(`Sequence "${sequence?.title ?? sequenceId}" is not part of factory "${factory.name}"`);
    // A sequence deleted from the plans still has a band: it can be removed too.
    return { factory, sequence: sequence ?? { id: sequenceId, title: sequenceId } as PlanSequence };
  }

  /** Synchronous: one look at the sessions and plans as they are now. */
  private removalQuestion(factory: Factory, sequence: PlanSequence): SequenceRemovalQuestion {
    const { members, managerIds, staying } = this.sequenceTeam(factory, sequence);
    const stopping = new Set(members.map(m => m.sessionId));
    return {
      factoryId: factory.id, sequenceId: sequence.id, title: sequence.title,
      members: members.map(m => ({
        sessionId: m.sessionId, name: m.name, manager: managerIds.has(m.sessionId),
        locked: this.deps.sessionManager.getSession(m.sessionId)?.locked === true,
      })),
      plans: this.plansLosingWorker(factory, sequence.id, stopping).filter(isInProgress).map(p => p.humanId ?? p.id),
      staying: staying.map(m => m.name),
    };
  }

  /**
   * Who works on a sequence: its managers, everyone under them and everyone on one of its plans, but never
   * the factory manager nor anyone on another sequence's plan. A member without a claimed plan (a reviewer,
   * a worker that finished) is on the plan its
   * branch is named after; a reviewer's comes from its folder, which Windows may spell in lower case.
   */
  private sequenceTeam(factory: Factory, sequence: PlanSequence): { members: MemberNode[]; managerIds: Set<string>; staying: MemberNode[] } {
    const plans = this.deps.planManager.getForProject(factory.projectId);
    const tree = this.status({ factoryId: factory.id }).factories[0]?.members ?? [];
    const sequenceOf = (m: MemberNode): string | undefined => m.sequenceId
      ?? (plans.find(p => p.id === m.planId) ?? plans.find(p => !!p.humanId && !!m.branch?.toLowerCase().startsWith(`${p.humanId.toLowerCase()}-`)))?.sequenceId;
    const holds = (m: MemberNode) => sequenceOf(m) === sequence.id;
    const managers = sequenceManagers(tree, sequence.id, sequenceBranchName(sequence), holds);
    const managerIds = new Set(managers.map(m => m.sessionId));
    const under = new Set(managers.flatMap(m => allMembers(m.children)).map(m => m.sessionId));
    const team = allMembers(tree).filter(m => m.roleId !== FACTORY_MANAGER_ROLE_ID
      && (managerIds.has(m.sessionId) || holds(m) || (under.has(m.sessionId) && !sequenceOf(m))));
    const members = team.filter(m => m.roleId !== ADHOC_ROLE_ID);
    return {
      members: [...members.filter(m => managerIds.has(m.sessionId)), ...members.filter(m => !managerIds.has(m.sessionId))],
      managerIds,
      staying: team.filter(m => m.roleId === ADHOC_ROLE_ID),
    };
  }

  /** The sequence's plans that no session is on once `stopping` are gone. */
  private plansLosingWorker(factory: Factory, sequenceId: string, stopping: ReadonlySet<string> = new Set()): PlanItem[] {
    const held = new Set(this.deps.sessionManager.getAllSessions().filter(s => !stopping.has(s.id)).map(s => s.currentPlanId));
    return this.deps.planManager.getForProject(factory.projectId).filter(p => p.sequenceId === sequenceId && !p.archivedAt && !held.has(p.id));
  }

  /** Its manager would otherwise see the team vanish and start it again. Not awaited: delivery waits on the recipient. */
  private tellManagerSequenceRemoved(factory: Factory, sequence: PlanSequence): void {
    const fm = this.deps.sessionManager.getAllSessions().find(s => s.factoryId === factory.id && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
    if (!fm) return;
    void Promise.resolve(this.deps.messageSession(fm.id, { id: 'user', name: 'user' },
      `[Helm] The user removed the sequence "${sequence.title}" (${sequence.id}) from this factory and its sessions are closed. Do not start it again unless the user asks. Its plans, branches and worktrees are kept.`))
      .catch(error => logger.warn(`[Factory] ${factory.name}: could not tell ${fm.name} that "${sequence.title}" was removed: ${error}`));
  }

  /** The sequence manager's worktree and S-* branch, through the same cleanup as factory_cleanup. Nothing there: no steps. */
  private async removeSequenceBranch(factory: Factory, branch: string): Promise<FactoryMergeStep[]> {
    const project = this.deps.projectStore?.getById(factory.projectId);
    if (!project) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    const projectDir = factoryRepoDir(factory, project);
    return this.inRepo(projectDir, async () => {
      const worktree = (await factoryGit.listWorktrees(projectDir)).find(w => w.branch === branch && factoryGit.isProjectWorktree(w.path, projectDir));
      if (!worktree && !(await factoryGit.branchExists(projectDir, branch))) return [];
      const dir = worktree?.path ?? factoryGit.worktreePathFor(projectDir, branch);
      const steps = await this.finishCleanup({ projectId: project.id, projectDir, dir, branch, into: factory.targetBranch, session: null });
      return steps.filter(step => step.step !== 'close session');
    });
  }

  private roles(): RoleManager {
    const roles = this.deps.roles();
    if (!roles) throw new Error('Roles are not available');
    return roles;
  }

  private factories(): FactoryManager {
    const factories = this.deps.factories();
    if (!factories) throw new Error('Factories are not available');
    return factories;
  }
}

interface SequenceRemoved {
  ok: true; factoryId: string; sequenceId: string; closedSessionIds: string[]; steps: FactoryMergeStep[]; leftBehind: string[]; notes: string[];
}

/** The tools that wait for a child to go idle, and promise a message when it does. */
type IdleTool = 'factory_merge' | 'factory_sync' | 'factory_park';

/** Run one reported step: success carries its detail, failure its message, and neither stops the caller. */
async function attempt(step: FactoryMergeStep['step'], run: () => Promise<string>): Promise<FactoryMergeStep> {
  try {
    return { step, ok: true, detail: await run() };
  } catch (error) {
    return { step, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Lowercase, dash-separated, bounded: it becomes a branch name and a directory name. */
export function slugify(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return slug || 'work';
}

/** The branch of a sequence manager from before the trunk model: nothing is cut under this name any more. */
function sequenceBranchName(sequence: Pick<PlanSequence, 'title'>): string {
  return `S-${slugify(sequence.title)}`;
}

/** The branches its managers had before the trunk model: each one's recorded branch; the title slug only when none is recorded. Never the target branch, whatever a sequence is called. */
function managerBranches(factory: Factory, sequence: Pick<PlanSequence, 'title'>, managers: readonly MemberNode[]): string[] {
  const notTarget = (branch: string | undefined): branch is string => !!branch && branch !== factory.targetBranch;
  const recorded = [...new Set(managers.map(m => m.branch).filter(notTarget))];
  return recorded.length ? recorded : [sequenceBranchName(sequence)].filter(notTarget);
}

const isInProgress = (plan: PlanItem): boolean => plan.status === 'coding' || plan.status === 'review';

/** A sequence's managers: those recorded for it; without a record, those on its S-* branch or that spawned a member holding one of its plans. */
function sequenceManagers(tree: readonly MemberNode[], sequenceId: string, branch: string | undefined, holdsPlan: (m: MemberNode) => boolean): MemberNode[] {
  return allMembers(tree).filter(m => m.roleId === SEQUENCE_MANAGER_ROLE_ID
    && (m.sequenceId ? m.sequenceId === sequenceId : (!!branch && m.branch === branch) || allMembers(m.children).some(holdsPlan)));
}

/** The Helm worktree of a session's OWN branch. A reviewer has no branch: the worktree it stands in is its worker's, never its own. */
function ownWorktree(session: SessionInfo, projectDir: string): string | null {
  const dir = session.workingDir;
  return dir && session.factoryBranch && factoryGit.isProjectWorktree(dir, projectDir) ? dir : null;
}

/** Added to the brief of the worker that takes a parked plan up again. */
function parkedBrief(parked: FactoryParkedPlan): string {
  return `This plan was parked and you take it up again: branch ${parked.branch} and this worktree are as the last worker left them, uncommitted changes included. Look at git status, git log and the plan's notebook before you start, and do not redo what is there. It was blocked on: ${parked.reason}`;
}

function defaultPrompt(role: RoleDefinition, plan: PlanItem | null, sequence: string | undefined, reviewed: string | null): string {
  if (reviewed) {
    return `Review branch ${reviewed}${plan ? ` against plan ${plan.humanId} "${plan.title}"` : ''}: this directory is that worker's worktree: do not commit or change files. Inspect the diff and evidence, run only missing or independently required checks, then call factory_review with pass or fail and your evidence.`;
  }
  if (ownsWorktree(role)) {
    return `Your task is plan ${plan!.humanId} "${plan!.title}". Read it with plan_get, implement it in this worktree, commit your work here, then report to the session that spawned you.`;
  }
  if (role.canSpawn) {
    return `You run the sequence "${sequence}". Break it into work, spawn workers and reviewers for it with factory_spawn, and report to the session that spawned you.`;
  }
  return plan
    ? `Your task concerns plan ${plan.humanId} "${plan.title}". Read it with plan_get, do your part, and report to the session that spawned you.`
    : 'Do your part and report to the session that spawned you.';
}

export const FACTORY_RESUMED_NOTICE = 'The user resumed this factory: spawns and merges are allowed again. Check factory_status and carry on with anything refused while it was paused.';

/** A paused factory starts and lands nothing; what is already running keeps running. */
function assertNotPaused(factory: Factory, what: string): void {
  if (factory.paused) {
    throw new Error(`Factory "${factory.name}" is paused by the user: nothing is ${what} until the user resumes it. Running workers carry on; wait, or ask the user with factory_ask.`);
  }
}
