import { buildTranscriptResumePrompt, writeStrippedTranscript } from '../../session/transcript-strip.js';
import { cacheTimerMinutes } from '../../session/prompt-staleness.js';
import { logger } from '../../utils/logger.js';
import type { ConfigLoader } from '../../config/loader.js';
import type { SessionManager } from '../../session/manager.js';
import type { PtyManager } from '../../session/pty-manager.js';
import type { TerminalReadMode, TerminalTail } from '../../session/terminal-output-buffer.js';
import type { SessionContextUsageSnapshot, SessionInfo, SessionRemovedEvent } from '../../types/session.js';
import type { SessionTodo } from '../../types/todo.js';
import type { SessionEtaInput } from '../../session/session-eta.js';
import { createSessionEta } from '../../session/session-eta.js';
import { etaWhereOf, type EtaTracker } from '../../session/eta-tracker.js';
import type { SessionDetails, SessionLookup, SessionSummary, SessionTerminalTailResponse } from '../helm-control-service.js';
import { spawnConfiguredSession, type SessionSpawnPreparation } from '../../session/configured-session-spawn.js';
import { HelmSessionPlanService } from './helm-session-plan-service.js';
import { normalizeProjectPath } from '../../session/project-identity.js';
import { GitBranchResolver } from '../../session/git-branch-resolver.js';
import { resolveWorkingDirectory } from './working-dir-gate.js';
import type { ProjectStore } from '../../session/project-store.js';
import type { RuntimeGroupManager } from '../../session/runtime-group-manager.js';
import type { RuntimeGroup } from '../../types/runtime-group.js';
import { placeSessionInRuntimeGroup } from '../../session/runtime-group-placement.js';
import { peerIdFromProxySessionId } from '../peer/proxy-identity.js';
import { deviceIdFromMobileSessionId } from '../../mobile/mobile-identity.js';
import { keepWarmFor } from '../../session/keep-warmer.js';
import { applyKeepWarmOnSpawn } from '../../session/factory-keep-warm.js';
import type { Factory } from '../../types/factory.js';
import { resolveSessionContextSize, type ApiSessionContextSize, type SessionContextSize } from '../../session/context-size.js';
import { contextLevel, factoryContextLimitsFor, resolveContextLimits } from '../../session/context-limits.js';
import { describeQuotaUsage, type SessionQuotaUsageSnapshot } from '../../session/quota-usage.js';
import { sharedTranscriptUsageCache, type TranscriptUsageCache } from '../../session/transcript-usage-cache.js';
import type { TranscriptUsageResult } from '../../session/transcript-usage.js';
import { buildHelmMsgEnvelope } from '../../session/intersession-directive.js';
import { SessionRetirer } from '../../session/session-retirer.js';
import { deliverPromptSequenceToSession } from '../../session/sequence-delivery.js';
import { renderHookInjection } from '../../session/hooks/hook-injections.js';
import { ADHOC_ROLE_ID, type RoleManager } from '../../session/role-manager.js';
import { TerminalReadLimiter } from '../terminal-read-limiter.js';
import { isShellCliType } from '../../session/hooks/hook-providers.js';

/**
 * Judged against the clock when the row is built, so a reading held across a
 * reset is corrected on its next send. A window that has reset goes out as
 * null (its old percent is no longer true) while the other keeps its value; an
 * old but still-open reading is kept and flagged `stale`. With both windows
 * reset there is nothing true to send.
 */
function summarizeQuotaUsage(quota: SessionQuotaUsageSnapshot | null | undefined): SessionSummary['quotaUsage'] {
  if (!quota) return null;
  const reading = describeQuotaUsage(quota, Date.now());
  const fiveHour = !reading.fiveHour || reading.fiveHour.usedPercent === null ? null : quota.fiveHour ?? null;
  const weekly = reading.weekly.usedPercent === null ? null : quota.weekly;
  if (!fiveHour && !weekly) return null;
  if ((fiveHour || !quota.fiveHour) && weekly && reading.fresh) return { ...quota, fiveHour };
  return { ...quota, fiveHour, weekly, ...(reading.fresh ? {} : { stale: true as const }) };
}

/**
 * Session lifecycle: list, get, spawn, close, read terminal.
 * Plan assignment delegated to HelmSessionPlanService.
 */
export class HelmSessionService {
  readonly planService: HelmSessionPlanService;
  private readonly gitBranchResolver = new GitBranchResolver();
  /** Runtime session groups (optional overlay on top of project grouping). */
  private runtimeGroupManager: RuntimeGroupManager | null = null;
  private readonly retirer: SessionRetirer;
  private etaTracker: EtaTracker | null = null;
  private apiContextSizeLookup?: (sessionId: string) => ApiSessionContextSize;
  private sessionTodosLookup?: (sessionId: string) => SessionTodo[];

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly ptyManager: PtyManager,
    private readonly configLoader: ConfigLoader,
    planManager: import('../../session/plan-manager.js').PlanManager,
    private readonly projectStore?: ProjectStore,
    /** Shared with the hook-driven context tracker, so a read by either serves both. */
    private readonly transcriptUsage: TranscriptUsageCache = sharedTranscriptUsageCache,
  ) {
    this.planService = new HelmSessionPlanService(sessionManager, planManager, configLoader);
    this.retirer = new SessionRetirer({
      sessionManager,
      send: (sessionId, text) => deliverPromptSequenceToSession({ sessionId, text, ptyManager, sessionManager, configLoader }).then(() => undefined),
      cliConfig: cliType => configLoader.getCliTypeEntry(cliType),
      hardClose: session => this.killAndRemove(session),
      prompt: () => renderHookInjection('closeSaveMemories', {}, configLoader.getHookInjectionOverrides()),
    });
  }

  private readonly terminalReads = new TerminalReadLimiter();

  dispose(): void {
    this.unwatchContext();
    this.retirer.dispose();
  }

  /**
   * Keep the transcript cache and the change feed honest about context.
   *
   * A row's context is refreshed in the background (see TranscriptUsageCache), and
   * nothing in the session manager moves when that read lands, so a CLI with a
   * transcript but no hooks would never re-send its row to a `since=` caller.
   * `onRowChanged` is told which rows a background read changed. The same
   * watch forgets a closed session's transcript, and the old path of one whose
   * transcript moved, so the cache holds only what is in use.
   */
  watchContext(onRowChanged: (sessionId: string) => void): void {
    this.unwatchContext();
    const sessions = this.sessionManager;
    const pathOf = new Map<string, string>();
    for (const session of sessions.getAllSessions()) {
      if (session.cliTranscriptPath) pathOf.set(session.id, session.cliTranscriptPath);
    }

    const offChange = this.transcriptUsage.onChange((path) => {
      for (const session of sessions.getAllSessions()) {
        if (session.cliTranscriptPath === path) onRowChanged(session.id);
      }
    });
    const onSession = (session: SessionInfo) => {
      const previous = pathOf.get(session.id);
      if (session.cliTranscriptPath) pathOf.set(session.id, session.cliTranscriptPath);
      else pathOf.delete(session.id);
      if (previous && previous !== session.cliTranscriptPath) this.transcriptUsage.forget(previous);
    };
    const onRemoved = (event: SessionRemovedEvent) => {
      const path = pathOf.get(event.sessionId) ?? event.session?.cliTranscriptPath;
      pathOf.delete(event.sessionId);
      if (path) this.transcriptUsage.forget(path);
    };
    sessions.on('session:added', onSession);
    sessions.on('session:updated', onSession);
    sessions.on('session:removed', onRemoved);
    this.stopWatchingContext = () => {
      offChange();
      sessions.off('session:added', onSession);
      sessions.off('session:updated', onSession);
      sessions.off('session:removed', onRemoved);
    };
  }

  /** Stop what `watchContext` started. Safe to call when nothing is watching. */
  unwatchContext(): void {
    this.stopWatchingContext?.();
    this.stopWatchingContext = undefined;
  }
  private stopWatchingContext?: () => void;

  /** Late-bound: the RuntimeGroupManager lives in the main process orchestrator. */
  setRuntimeGroupManager(manager: RuntimeGroupManager): void {
    this.runtimeGroupManager = manager;
  }

  /** Late-bound: may refuse a close (a factory session whose worktree still exists). */
  setCloseGate(gate: (session: SessionInfo) => string | null): void {
    this.closeGate = gate;
  }
  private closeGate: ((session: SessionInfo) => string | null) | null = null;

  /** Late-bound: a replaced factory session hands the question it asked to its replacement. */
  setPendingMover(mover: (fromSessionId: string, toSessionId: string) => void): void {
    this.pendingMover = mover;
  }
  private pendingMover: ((fromSessionId: string, toSessionId: string) => void) | null = null;

  /** Late-bound: the profile's roles, resolved when a session is spawned with one. */
  setRoleManager(manager: RoleManager): void {
    this.roleManager = manager;
  }
  private roleManager: RoleManager | null = null;

  /** Late-bound: scores ETAs and snapshots their learned range (docs/session-eta.md). */
  setEtaTracker(tracker: EtaTracker): void {
    this.etaTracker = tracker;
  }

  setApiContextSizeLookup(lookup: (sessionId: string) => ApiSessionContextSize): void {
    this.apiContextSizeLookup = lookup;
  }

  /** Late-bound: flags rows a pending direct scheduled task targets. */
  setScheduledSessionLookup(lookup: (sessionId: string) => boolean): void {
    this.scheduledSessionLookup = lookup;
  }
  private scheduledSessionLookup: ((sessionId: string) => boolean) | null = null;

  /** Late-bound: includes the caller profile's active todos on each session row. */
  setSessionTodosLookup(lookup: (sessionId: string) => SessionTodo[]): void {
    this.sessionTodosLookup = lookup;
  }

  /** Late-bound: a factory's display name, for the factory fields on each session row. */
  setFactoryNameLookup(lookup: (factoryId: string) => string | undefined): void {
    this.factoryNameLookup = lookup;
  }
  private factoryNameLookup: ((factoryId: string) => string | undefined) | null = null;
  /** The factory a new member joins, for its keep-warm toggles. */
  setFactoryLookup(lookup: (factoryId: string) => Factory | null): void {
    this.factoryLookup = lookup;
  }
  private factoryLookup: ((factoryId: string) => Factory | null) | null = null;
  private factoryLimitsFor(session: SessionInfo) {
    return factoryContextLimitsFor(session.factoryId ? this.factoryLookup?.(session.factoryId) : null, session);
  }

  /** Late-bound: carries a session's artifacts to the session that continues it. */
  setSessionArtifactCopier(copier: (fromSessionId: string, toSessionId: string) => (() => void) | void): void {
    this.copySessionArtifacts = copier;
  }
  private copySessionArtifacts: ((fromSessionId: string, toSessionId: string) => (() => void) | void) | null = null;

  /** Late-bound: seeds the successor's checklist before its first SessionStart. */
  setSessionTodoCopier(copier: (fromSessionId: string, toSessionId: string) => (() => void) | void): void {
    this.copySessionTodos = copier;
  }
  private copySessionTodos: ((fromSessionId: string, toSessionId: string) => (() => void) | void) | null = null;

  /** Late-bound: carries a session's draft to the session that replaces it. */
  setSessionDraftCopier(copier: (fromSessionId: string, toSessionId: string) => void): void {
    this.copySessionDraft = copier;
  }
  private copySessionDraft: ((fromSessionId: string, toSessionId: string) => void) | null = null;

  private requireRuntimeGroupManager(): RuntimeGroupManager {
    if (!this.runtimeGroupManager) {
      throw new Error('Runtime session groups are not available in this context');
    }
    return this.runtimeGroupManager;
  }

  /** `includeRetiring` is for the user's own surfaces (the phone), which show a closing row with the red X. */
  listSessions(dirPath?: string, projectId?: string, { includeRetiring = false } = {}): SessionSummary[] {
    return this.sessionManager
      .getAllSessions()
      .filter((session) => {
        // Closing (saving its memories): gone for other LLMs, which must not address it.
        if (session.retiringAt !== undefined && !includeRetiring) return false;
        if (!dirPath && !projectId) return true;
        if (projectId) return session.projectId === projectId;
        if (!dirPath) return false;
        const normalizedDirPath = normalizeProjectPath(dirPath);
        const normalizedWorkingDir = session.workingDir ? normalizeProjectPath(session.workingDir) : undefined;
        const normalizedProjectPath = session.projectPath ? normalizeProjectPath(session.projectPath) : undefined;
        return normalizedWorkingDir === normalizedDirPath || normalizedProjectPath === normalizedDirPath;
      })
      .map((session) => this.toSessionSummary(session));
  }

  /**
   * Who a reference (id or exact name) names, without building a row: no git
   * branch, todos or context, so no transcript is touched. For callers that
   * only need to know the session exists, its id, or whether it lives on a peer.
   */
  lookupSession(sessionRef: string): SessionLookup | null {
    const session = this.findSession(sessionRef);
    if (!session) return null;
    return { id: session.id, name: session.name, ...(session.remote ? { remote: { ...session.remote } } : {}) };
  }

  getSession(sessionRef: string): SessionDetails | null {
    const session = this.findSession(sessionRef);
    if (!session) return null;
    const context = this.contextWithLevel(session);
    return { ...this.toSessionSummary(session, context), context };
  }

  /**
   * The context size plus the amber/red limits the session row draws, so an LLM sees what the user sees.
   * `fresh` checks the transcript's size/mtime and re-reads it if it moved (one session: session_get,
   * session_info). `cached` never touches the disk (every row of session_list); see contextSizeFor.
   */
  private contextWithLevel(session: SessionInfo, source: ContextSource = 'fresh'): SessionContextSize {
    const context = this.contextSizeFor(session, source);
    if (!context.known) return context;
    const limits = resolveContextLimits(this.configLoader.getCliTypeEntry(session.cliType), context.window, this.factoryLimitsFor(session));
    return {
      ...context,
      ...(limits ? { limits } : {}),
      level: contextLevel(context.tokens, limits),
    };
  }

  getSessionContextSize(sessionId: string): SessionContextSize | undefined {
    const session = this.sessionManager.getSession(sessionId);
    return session ? this.contextWithLevel(session) : undefined;
  }

  spawnCli(
    cliType: string,
    dirPath: string,
    name: string | undefined,
    opts: {
      creatorSessionId?: string;
      runtimeGroupId?: string;
      initialPrompt?: string;
      /** The envelope asks the new session to reply to its creator. */
      expectsResponse?: boolean;
      /** Factory role the session works as (docs/software-factory.md). Absent = adhoc. */
      roleId?: string;
      /** Factory instance the session works in (set by factory_spawn / session_create). */
      factoryId?: string;
      /** The role is not fully enforced on this CLI: recorded so the UI can warn (docs/software-factory.md). */
      roleEnforcement?: 'partial' | 'none';
      prepareSession?: (sessionId: string) => SessionSpawnPreparation | undefined;
    } = {},
  ): { id: string; runtimeGroupId?: string; runtimeGroupName?: string } {
    const workingDir = this.requireWorkingDirectory(dirPath);
    const cli = this.requireCliEntry(cliType);
    // No name is not an error: the desktop's own spawn sends none either, and
    // spawnConfiguredSession names the session after the resolved CLI type.
    const sessionName = name?.trim() ?? '';
    // A `peer:<id>` creator means this spawn arrived over the Fleet proxy, so the
    // session is marked as remotely created; a local creator is a real UUID.
    const createdByPeerId = peerIdFromProxySessionId(opts.creatorSessionId);
    // A `mobile:<deviceId>` creator means this spawn arrived over the BLE mobile
    // proxy. Recorded so MobileGate can let that phone — and only that phone —
    // close the session again.
    const createdByMobileDeviceId = deviceIdFromMobileSessionId(opts.creatorSessionId);
    // A first instruction (the phone's plan-scoped spawn) rides contextText so it
    // lands after the CLI's own init sequence, never into a half-started CLI.
    const creator = opts.creatorSessionId ? this.sessionManager.getSession(opts.creatorSessionId) : null;
    // Enveloped like session_send_text so the new session knows who sent the
    // work and where to reply. A phone creator has no session row: its proxy id
    // is its name, as on every other phone message.
    this.assertRoleKnown(opts.roleId);
    // The role's brief is not repeated here: the SessionStart hook injection carries it (and again
    // after a compaction), so only the task travels in the prompt.
    const initialPrompt = !opts.initialPrompt?.trim()
      ? undefined
      : opts.creatorSessionId
        ? buildHelmMsgEnvelope({ id: opts.creatorSessionId, name: creator?.name ?? opts.creatorSessionId }, opts.expectsResponse ?? false) + opts.initialPrompt
        : opts.initialPrompt;
    const { sessionId } = spawnConfiguredSession({
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      cliType: cli.id,
      sessionName,
      cwd: workingDir.path,
      fallbackCompleteDelayMs: 500,
      ...(createdByPeerId ? { createdByPeerId } : {}),
      ...(createdByMobileDeviceId ? { createdByMobileDeviceId } : {}),
      ...(opts.creatorSessionId ? { creatorSessionId: opts.creatorSessionId } : {}),
      ...(opts.roleId && opts.roleId !== ADHOC_ROLE_ID ? { factoryRoleId: opts.roleId } : {}),
      ...(opts.factoryId ? { factoryId: opts.factoryId } : {}),
      ...(opts.roleEnforcement ? { roleEnforcement: opts.roleEnforcement } : {}),
      ...(initialPrompt ? { contextText: initialPrompt } : {}),
      ...(opts.prepareSession ? { prepareSession: opts.prepareSession } : {}),
    });
    // Work the operator hands out is the operator's to follow up: the new
    // session reports back to it until the user talks to it directly. It stays
    // out of the Session List, except a factory member: its factory tree is
    // where it lives, and a hidden manager would orphan its workers there.
    // A shell a factory member opens is a tool, not a team member: no parent (it would block the
    // member's merge and idle close) and not hidden, so the user can see and close it.
    const memberShell = !!creator?.factoryId && !opts.factoryId && isShellCliType(cliType, this.configLoader.getCliTypeEntry(cliType));
    if (creator && !memberShell) {
      this.sessionManager.updateSession(sessionId, {
        ...(opts.factoryId ? {} : { hidden: true }),
        createdBySessionId: creator.id,
        ...(creator.role === 'operator' ? { reportsTo: creator.id } : {}),
      });
    }
    const factory = opts.factoryId ? this.factoryLookup?.(opts.factoryId) : null;
    if (factory) applyKeepWarmOnSpawn(this.sessionManager, factory, { id: sessionId, name: this.sessionManager.getSession(sessionId)?.name ?? sessionId }, opts.roleId);

    // A session is always made for its project; the runtime group is an optional
    // overlay. Placement is skipped entirely when no group manager is wired.
    const placement = this.runtimeGroupManager
      ? placeSessionInRuntimeGroup(this.runtimeGroupManager, {
          runtimeGroupId: opts.runtimeGroupId,
          creatorSessionId: opts.creatorSessionId,
          newSessionId: sessionId,
        })
      : null;

    return {
      id: sessionId,
      ...(placement
        ? { runtimeGroupId: placement.runtimeGroupId, runtimeGroupName: placement.runtimeGroupName }
        : {}),
    };
  }

  /** Throws for a role that does not exist, so nothing spawns half-configured. */
  private assertRoleKnown(roleId: string | undefined): void {
    if (!roleId || roleId === ADHOC_ROLE_ID) return;
    if (!this.roleManager) throw new Error('Roles are not available in this context');
    this.roleManager.resolve(roleId);
  }

  // ---------------------------------------------------------------------------
  // Runtime session groups (manageable overlay). Directory/project grouping is
  // covered by directory_list / project_list / session_list — not duplicated here.
  // ---------------------------------------------------------------------------

  listSessionGroups(): RuntimeGroup[] {
    return this.requireRuntimeGroupManager().list();
  }

  createSessionGroup(name: string): RuntimeGroup {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('name is required');
    return this.requireRuntimeGroupManager().create(trimmed);
  }

  addSessionToGroup(groupId: string, sessionRef: string): RuntimeGroup {
    const manager = this.requireRuntimeGroupManager();
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    const group = manager.addSession(groupId, session.id);
    if (!group) throw new Error(`Runtime group not found: ${groupId}`);
    return group;
  }

  removeSessionFromGroups(sessionRef: string): { ok: true } {
    const manager = this.requireRuntimeGroupManager();
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    manager.removeSessionEverywhere(session.id);
    return { ok: true };
  }

  renameSessionGroup(groupId: string, name: string): RuntimeGroup {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('name is required');
    const group = this.requireRuntimeGroupManager().rename(groupId, trimmed);
    if (!group) throw new Error(`Runtime group not found: ${groupId}`);
    return group;
  }

  closeSessionGroup(groupId: string): { ok: true } {
    const removed = this.requireRuntimeGroupManager().closeGroup(groupId);
    if (!removed) throw new Error(`Runtime group not found: ${groupId}`);
    return { ok: true };
  }

  /**
   * Continue a session under another CLI: strip its transcript, spawn the new
   * CLI in the same directory and runtime group with a prompt to read it, and
   * (by default) close the source — it lands in the recycle bin, restorable.
   */
  switchCli(
    sessionRef: string,
    cliType: string,
    opts: { handover?: string; closeSource?: boolean; creatorSessionId?: string; name?: string } = {},
  ): { ok: true; oldSessionId: string; newSessionId: string; transcriptFile: string; sourceClosed: boolean } {
    const source = this.findSession(sessionRef);
    if (!source) throw new Error(`Session not found: ${sessionRef}`);
    if (!source.workingDir) throw new Error(`Session "${source.name}" has no working directory to continue in`);
    this.requireCliEntry(cliType);

    const transcriptFile = writeStrippedTranscript(source);
    const group = this.runtimeGroupManager?.groupForSession(source.id);
    const closeSource = opts.closeSource !== false && !source.locked;
    const created = this.spawnCli(cliType, source.workingDir, opts.name ?? source.name, {
      ...(opts.creatorSessionId ? { creatorSessionId: opts.creatorSessionId } : {}),
      runtimeGroupId: group?.id ?? 'none',
      ...(source.factoryRoleId ? { roleId: source.factoryRoleId } : {}),
      ...(source.factoryId ? { factoryId: source.factoryId } : {}),
      initialPrompt: buildTranscriptResumePrompt(transcriptFile, opts.handover),
      prepareSession: (targetSessionId) => {
        const rollbacks: Array<() => void> = [];
        const rollback = () => {
          for (const undo of rollbacks.splice(0).reverse()) {
            try { undo(); }
            catch (error) { logger.error(`[SessionSwitch] Context rollback failed for ${targetSessionId}: ${error}`); }
          }
        };
        const addRollback = (undo: (() => void) | void) => { if (undo) rollbacks.push(undo); };
        try {
          // These records are read by the new CLI's first SessionStart hook.
          addRollback(this.copySessionArtifacts?.(source.id, targetSessionId));
          const sessionContext: NonNullable<SessionSpawnPreparation['sessionContext']> = {};
          if (closeSource) {
            addRollback(this.copySessionTodos?.(source.id, targetSessionId));
            const planTransfer = this.planService.transferClaim(source.id, targetSessionId);
            if (planTransfer) {
              sessionContext.currentPlanId = planTransfer.currentPlanId;
              addRollback(planTransfer.rollback);
            }
            if (source.mission) sessionContext.mission = { ...source.mission };
          }
          return {
            ...(Object.keys(sessionContext).length > 0 ? { sessionContext } : {}),
            ...(rollbacks.length > 0 ? { rollback } : {}),
          };
        } catch (error) {
          rollback();
          throw error;
        }
      },
    });

    // The notes follow the work: a replacement takes them over, while a clone
    // (or a source that stays open) starts empty so two live pads never fork.
    if (closeSource) this.copySessionDraft?.(source.id, created.id);
    if (closeSource && source.factoryId) this.inheritFactoryPlace(source, created.id);
    if (closeSource) this.hardCloseSession(source.id);
    logger.info(`[HelmControlService] session_switch_cli "${source.name}" ${source.cliType} → ${cliType} (${created.id})`);
    return { ok: true, oldSessionId: source.id, newSessionId: created.id, transcriptFile, sourceClosed: closeSource };
  }

  /**
   * The replacement of a factory session takes its place in the tree: the same parent (the
   * switch's own creator would otherwise become the parent, and factory_merge answers only to
   * the real one), and the children that were spawned from the old session.
   */
  private inheritFactoryPlace(source: SessionInfo, replacementId: string): void {
    this.pendingMover?.(source.id, replacementId);
    this.sessionManager.updateSession(replacementId, {
      createdBySessionId: source.createdBySessionId,
      reportsTo: source.reportsTo,
      ...(source.factoryBranch ? { factoryBranch: source.factoryBranch } : {}),
      ...(source.factorySequenceId ? { factorySequenceId: source.factorySequenceId } : {}),
      ...(source.factoryBaseSha ? { factoryBaseSha: source.factoryBaseSha } : {}),
      ...(source.factoryMergedSha ? { factoryMergedSha: source.factoryMergedSha } : {}),
      ...(source.surfaced ? { surfaced: true } : {}),
    });
    for (const child of this.sessionManager.getAllSessions()) {
      if (child.id === replacementId) continue;
      const patch: Partial<SessionInfo> = {};
      if (child.createdBySessionId === source.id) patch.createdBySessionId = replacementId;
      if (child.reportsTo === source.id) patch.reportsTo = replacementId;
      if (Object.keys(patch).length) this.sessionManager.updateSession(child.id, patch);
    }
  }

  /**
   * Fork a session: the chosen CLI reads back a stripped transcript copy in a
   * new session alongside the source; by default, it uses the source CLI.
   */
  cloneSession(sessionRef: string, opts: { cliType?: string; handover?: string; creatorSessionId?: string } = {}) {
    const source = this.findSession(sessionRef);
    if (!source) throw new Error(`Session not found: ${sessionRef}`);
    const { cliType = source.cliType, ...switchOptions } = opts;
    return this.switchCli(source.id, cliType, { ...switchOptions, closeSource: false, name: `${source.name} (clone)` });
  }

  /**
   * The user's (and session_close's) close: a CLI session first saves its
   * memories and closes itself — `closing: true` while it does. A second close,
   * or `force`, closes at once (docs/session-close-memories.md).
   */
  async closeSession(sessionRef: string, options: { force?: boolean } = {}): Promise<{ ok: true; closing: boolean }> {
    const session = this.requireClosable(sessionRef);
    const blocked = this.closeGate?.(session);
    if (blocked) throw new Error(blocked);
    const outcome = await this.retirer.close(session, options);
    return { ok: true, closing: outcome === 'retiring' };
  }

  /** Kill and remove now — Helm's own closes (switch CLI, force restart) and the retirer's last step. */
  hardCloseSession(sessionRef: string): { ok: true } {
    this.killAndRemove(this.requireClosable(sessionRef));
    return { ok: true };
  }

  private killAndRemove(session: SessionInfo): void {
    try {
      this.ptyManager.kill(session.id);
    } catch (killError) {
      logger.warn(`[HelmControlService] Failed to kill PTY for session ${session.id}: ${killError}`);
    }
    if (this.sessionManager.hasSession(session.id)) {
      // Helm's own close (merge, rollback, switch CLI, the retirer's last step): the user-facing guard already had its say.
      this.sessionManager.removeSession(session.id, { skipCloseGuard: true });
    }
  }

  private requireClosable(sessionRef: string): SessionInfo {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    if (session.locked) throw new Error(`Session "${session.name}" is locked and cannot be closed`);
    return session;
  }

  setSessionLocked(sessionRef: string, locked: boolean): { ok: true; locked: boolean } {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    this.sessionManager.setSessionLocked(session.id, locked);
    return { ok: true, locked };
  }

  setSessionFrozen(sessionRef: string, frozen: boolean): { ok: true; frozen: boolean } {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    this.sessionManager.setSessionFrozen(session.id, frozen);
    return { ok: true, frozen };
  }

  setSessionKeepWarm(sessionRef: string, on: boolean): { ok: true; keepWarm: boolean } {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    this.sessionManager.updateSession(session.id, { keepWarm: keepWarmFor(session, on) });
    logger.info(`[Session] Keep-warm ${on ? 'on' : 'off'} for ${session.name} (${session.id}) (MCP)`);
    return { ok: true, keepWarm: on };
  }

  /** AI-side mission write; validation lives in SessionManager (shared with IPC). */
  setSessionMission(sessionRef: string, text: string): { ok: true; mission: SessionInfo['mission'] | null } {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    const updated = this.sessionManager.setMission(session.id, text, 'ai');
    return { ok: true, mission: updated.mission ?? null };
  }

  /** Set the authenticated LLM's current completion estimate. */
  setSessionEta(sessionRef: string, input: SessionEtaInput): { ok: true; eta: SessionInfo['eta'] } {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    const eta = this.etaTracker
      ? this.etaTracker.set(session.eta, input, etaWhereOf(session))
      : createSessionEta(input);
    this.sessionManager.updateSession(session.id, { eta });
    return { ok: true, eta };
  }

  /** Clear the authenticated LLM's current completion estimate. */
  clearSessionEta(sessionRef: string): { ok: true; eta: null } {
    const session = this.findSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    if (session.eta) this.etaTracker?.close(session.eta, etaWhereOf(session), 'cleared');
    this.sessionManager.updateSession(session.id, { eta: undefined });
    return { ok: true, eta: null };
  }

  renameSession(sessionRef: string, name: string): { ok: true } {
    const session = this.findSession(sessionRef);
    if (!session) {
      throw new Error(`Session not found: ${sessionRef}`);
    }
    this.sessionManager.renameSession(session.id, name.trim());
    return { ok: true };
  }

  async readSessionTerminal(
    sessionRef: string,
    requestedLines = 50,
    mode: TerminalReadMode = 'both',
    stripBlankLines = false,
    callerSessionId?: string,
  ): Promise<SessionTerminalTailResponse> {
    const session = this.findSession(sessionRef);
    if (!session) {
      throw new Error(`Session not found: ${sessionRef}`);
    }
    if (!Number.isInteger(requestedLines) || requestedLines < 1) {
      throw new Error('lines must be a positive integer');
    }
    // Only an LLM's terminal is limited: polling one is what burns quota, while a shell (no provider) is read to see a command's output.
    // A session in its first minutes may sit on a trust/permission prompt: its creator reads, answers, rereads.
    const limited = !isShellCliType(session.cliType, this.configLoader.getCliTypeEntry(session.cliType)) && !this.terminalReads.isStartup(session.createdAt);
    if (limited) this.terminalReads.check(callerSessionId, session.id);

    const screen = mode === 'screen'
      ? await this.ptyManager.getTerminalScreenTail(session.id, requestedLines)
      : undefined;
    const tail: TerminalTail = mode === 'screen'
      ? {}
      : this.ptyManager.getTerminalTail(session.id, requestedLines, mode, stripBlankLines);
    if (limited) this.terminalReads.record(callerSessionId, session.id);
    const rawLength = tail.raw?.length ?? 0;
    const strippedLength = tail.stripped?.length ?? 0;

    return {
      sessionId: session.id,
      name: session.name,
      cliType: session.cliType,
      cliTypeName: this.configLoader.getCliTypeLabel(session.cliType),
      workingDir: session.workingDir,
      returnedLines: Math.max(rawLength, strippedLength, screen?.length ?? 0),
      ptyRunning: this.ptyManager.has(session.id),
      ...(tail.lastOutputAt !== undefined ? { lastOutputAt: tail.lastOutputAt } : {}),
      ...(tail.raw ? { raw: tail.raw } : {}),
      ...(tail.stripped ? { stripped: tail.stripped } : {}),
      ...(screen ? { screen } : {}),
    };
  }

  claimSessionPlan(sessionRef: string, planId: string): { ok: true } {
    return this.planService.claimPlan(sessionRef, planId);
  }

  private toSessionSummary(session: SessionInfo, context = this.contextWithLevel(session, 'cached')): SessionSummary {
    // While the dot is green, the session is active right now, so report "now".
    // Otherwise report the frozen last-active moment (fall back to createdAt).
    const isActive = session.activityLevel === 'active';
    const lastActiveMs = isActive ? Date.now() : (session.lastActiveAt ?? session.createdAt);
    const cliEntry = this.configLoader.getCliTypeEntry(session.cliType);
    const gitBranch = session.remote ? undefined : this.gitBranchResolver.get(session.workingDir);
    const todos = this.sessionTodosLookup?.(session.id)
      .filter(todo => todo.status === 'open' || todo.status === 'waiting')
      .slice(0, 50)
      .map(todo => ({ id: todo.id, text: todo.text.slice(0, 200), waiting: todo.status === 'waiting' }));
    return {
      id: session.id,
      name: session.name,
      cliType: session.cliType,
      cliTypeName: this.configLoader.getCliTypeLabel(session.cliType),
      workingDir: session.workingDir,
      ...(gitBranch ? { gitBranch } : {}),
      projectId: session.projectId,
      projectPath: session.projectPath,
      state: session.state,
      cliSessionName: session.cliSessionName,
      currentPlanId: session.currentPlanId,
      windowId: session.windowId,
      ...(session.createdAt != null
        ? { createdAtEpochMs: session.createdAt }
        : {}),
      ...(lastActiveMs != null
        ? { lastActiveAtEpochMs: lastActiveMs }
        : {}),
      ...(session.activityLevel ? { activityLevel: session.activityLevel } : {}),
      ...(session.createdByPeerId ? { createdByPeerId: session.createdByPeerId } : {}),
      ...(session.remote ? { remote: { ...session.remote } } : {}),
      ...(session.locked ? { locked: true } : {}),
      ...(session.frozen ? { frozen: true } : {}),
      ...(session.keepWarm ? { keepWarm: true } : {}),
      ...(session.retiringAt !== undefined ? { retiring: true } : {}),
      ...(this.scheduledSessionLookup?.(session.id) ? { scheduled: true } : {}),
      ...(session.lastPromptAt != null ? { lastPromptAtEpochMs: session.lastPromptAt } : {}),
      // Phone wire: one timer; cacheWarnMinutes mirrors it for installed phone builds.
      cacheExpireMinutes: cacheTimerMinutes(cliEntry),
      cacheWarnMinutes: cacheTimerMinutes(cliEntry),
      ...(cacheTimerMinutes(cliEntry) === 0 ? { noPromptCache: true } : {}),
      ...(context.known ? { context: {
        tokens: context.tokens,
        ...(context.window !== undefined ? { window: context.window } : {}),
        ...(context.level ? { level: context.level } : {}),
      } } : {}),
      quotaUsage: summarizeQuotaUsage(session.quotaUsage),
      ...(session.mission ? { mission: { ...session.mission } } : {}),
      ...(session.eta ? { eta: { ...session.eta } } : {}),
      ...(session.role ? { role: session.role } : {}),
      ...(session.apiTool ? { apiTool: true } : {}),
      ...(session.comfyUiTool ? { comfyUiTool: true } : {}),
      ...(session.comfyUiProfiles ? { comfyUiProfiles: session.comfyUiProfiles } : {}),
      ...(session.comfyUiImageSizes ? { comfyUiImageSizes: session.comfyUiImageSizes } : {}),
      ...(session.subagentOf ? { subagentOf: session.subagentOf } : {}),
      ...(session.pendingSubagents ? { pendingSubagents: session.pendingSubagents } : {}),
      ...(todos?.length ? { todos } : {}),
      ...this.factoryFieldsOf(session),
    };
  }

  /**
   * The Software Factory fields a remote list (the phone) needs to draw factory groups
   * without the factory tree: the parent is sent only when it is in the same factory,
   * matching buildFactoryStatus, where any other member is a root.
   */
  private factoryFieldsOf(session: SessionInfo): Partial<SessionSummary> {
    if (!session.factoryId) return {};
    const parent = session.createdBySessionId ? this.sessionManager.getSession(session.createdBySessionId) : null;
    const factoryName = this.factoryNameLookup?.(session.factoryId);
    return {
      factoryId: session.factoryId,
      ...(factoryName ? { factoryName } : {}),
      ...(session.factoryRoleId ? { factoryRoleId: session.factoryRoleId } : {}),
      ...(parent?.factoryId === session.factoryId ? { parentSessionId: parent.id } : {}),
      ...(session.roleEnforcement ? { roleEnforcement: session.roleEnforcement } : {}),
      ...(session.surfaced ? { surfaced: true } : {}),
    };
  }

  private contextSizeFor(session: SessionInfo, source: ContextSource): SessionContextSize {
    if (session.contextUsage?.source === 'statusline' && session.contextUsage.tokens > 0) {
      const window = session.contextUsage.window;
      return {
        known: true,
        tokens: session.contextUsage.tokens,
        ...(window !== undefined && window > 0
          ? { window, percent: Math.round(session.contextUsage.tokens / window * 100) }
          : {}),
        ...(session.contextUsage.measuredAtIso ? { measuredAtIso: session.contextUsage.measuredAtIso } : {}),
        source: 'statusline',
      };
    }
    const cliEntry = this.configLoader.getCliTypeEntry(session.cliType);
    const apiContext = session.apiTool ? this.apiContextSizeLookup?.(session.id) : undefined;
    return resolveSessionContextSize({
      cliTranscriptPath: session.cliTranscriptPath,
      provider: cliEntry?.provider,
      apiTool: session.apiTool,
      comfyUiTool: session.comfyUiTool,
      remote: session.remote,
    }, {
      contextWindow: cliEntry?.contextWindow,
      ...(apiContext ? { apiContext } : {}),
      // A list is polled about once a second by the phone and every manager, and a
      // transcript tail is a 1 MB read: rows answer from memory (refreshed in the
      // background) and, before anything is cached, from the snapshot the hook-driven
      // tracker persisted on the session.
      readUsage: source === 'fresh'
        ? (path) => this.transcriptUsage.read(path)
        : (path) => this.transcriptUsage.latest(path) ?? usageFromSnapshot(session.contextUsage),
    });
  }

  private findSession(sessionRef: string): SessionInfo | null {
    // An id first, then a unique name: a name can never shadow an id. A session renamed to another's
    // id would otherwise intercept what is sent to that id, and the factory messaging gate resolves
    // in this same order, so the session it checks is the session that is reached.
    const byId = this.sessionManager.getSession(sessionRef);
    if (byId) return byId;
    const nameMatches = this.sessionManager.getAllSessions().filter((session) => session.name === sessionRef);
    if (nameMatches.length > 1) {
      throw new Error(`Multiple sessions found with name: ${sessionRef}. Use sessionId instead.`);
    }
    return nameMatches[0] ?? null;
  }

  /**
   * MCP callers address CLI types by whatever handle they have — a uuid, an old
   * slug, or the display name they saw in `directory_list`. All three go through
   * the one resolver so the rest of this service only ever deals in uuids.
   */
  private requireCliEntry(cliType: string) {
    const resolved = this.configLoader.resolveCliType(cliType);
    if (!resolved) {
      throw new Error(`Unknown CLI type: ${cliType}`);
    }
    return resolved;
  }

  private requireWorkingDirectory(dirPath: string) {
    return resolveWorkingDirectory(this.configLoader, this.projectStore, dirPath);
  }
}

/** How a context size is obtained: validated against the file now, or from memory only. */
type ContextSource = 'fresh' | 'cached';

/** The tracker's persisted reading, shaped like a transcript read, for rows whose cache is still cold. */
function usageFromSnapshot(snapshot: SessionContextUsageSnapshot | undefined): TranscriptUsageResult {
  if (!snapshot || !(snapshot.tokens > 0)) return { status: 'no-usage' };
  return {
    status: 'usage',
    usage: { contextTokens: snapshot.tokens, ...(snapshot.window ? { contextWindow: snapshot.window } : {}) },
    ...(snapshot.measuredAtIso ? { measuredAtIso: snapshot.measuredAtIso } : {}),
  };
}
