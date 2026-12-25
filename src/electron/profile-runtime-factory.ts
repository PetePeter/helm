import type { SessionRemovedEvent } from '../types/session.js';
import type { ProfileRuntime } from '../session/profile-runtime.js';
import type { ConfigLoader } from '../config/loader.js';
import { getProfilePersistencePaths } from '../session/persistence-paths.js';
import { ProjectStore } from '../session/project-store.js';
import { SessionManager } from '../session/manager.js';
import { PlanManager, type PlanCompletionParticipants } from '../session/plan-manager.js';
import { describePlanNotes, isPlanClosed } from '../session/closed-plan-notes.js';
import { hashFilesIn } from '../session/plan-notes/file-paths.js';
import { attachPlanNotes } from '../session/plan-notes/attach.js';
import { attachPlanChat } from '../session/plan-chat/attach.js';
import { ArtifactManager } from '../session/artifact-manager.js';
import { ArtifactAttachmentManager } from '../session/artifact-attachment-manager.js';
import { ArtifactTempRegistry, attachSessionTempCleanup } from '../session/artifact-temp-registry.js';
import { openArtifactStorage } from '../session/artifact-migration.js';
import { DraftManager } from '../session/draft-manager.js';
import { createDraftStore } from '../session/draft-persistence.js';
import { TodoManager } from '../session/todo-manager.js';
import { createTodoStore } from '../session/todo-persistence.js';
import { UserTaskManager } from '../session/user-task-manager.js';
import { createUserTaskStore } from '../session/user-task-persistence.js';
import { MemoryPersistence } from '../session/memory-persistence.js';
import { MemoryAttachmentManager } from '../session/memory-attachment-manager.js';
import { MemoryManager } from '../session/memory-manager.js';
import { leadOf } from '../session/eta-overrun-watchdog.js';
import { NotePool } from '../session/plan-notes/note-pool.js';
import { NoteDeadlines } from '../session/plan-notes/note-deadlines.js';
import { normalizePlanClaims } from '../session/plan-persistence.js';
import { ScheduledTaskHistoryManager } from '../session/scheduled-task-history-manager.js';
import { ScheduledTaskManager, type ScheduledTaskManagerOptions } from '../session/scheduled-task-manager.js';
import { RecycleBinManager } from '../session/recycle-bin-manager.js';
import { RuntimeGroupManager } from '../session/runtime-group-manager.js';
import { saveRuntimeGroups, loadRuntimeGroups } from '../session/runtime-group-persistence.js';
import { SkillManager } from '../session/skill-manager.js';
import { SkillAnalyticsManager } from '../session/skill-analytics-manager.js';
import { PlanAttachmentManager } from '../session/plan-attachment-manager.js';
import { TimePersistence } from '../session/time-persistence.js';
import { TimeTracker } from '../session/time-tracker.js';
import { EtaPersistence } from '../session/eta-persistence.js';
import { PlanHistory } from '../session/plan-history.js';
import type { PlanStatus, PlanTransition } from '../types/plan.js';
import { EtaTracker } from '../session/eta-tracker.js';
import { PatternMatcher } from '../session/pattern-matcher.js';
import { StartupPromptWatcher } from '../session/startup-prompt-watcher.js';
import { ChoicePromptWatcher, writeStartupMark } from '../session/choice-prompt-watcher.js';
import { awaitsHookReady, awaitsIdleSign } from '../session/hooks/hooked-sessions.js';
import { launchesPlainShell } from '../session/startup-prompt-gate.js';
import { MqttTriggerManager } from '../session/mqtt-trigger-manager.js';
import { RoleManager } from '../session/role-manager.js';
import { loadRoles, saveRoles } from '../session/role-persistence.js';
import { FactoryManager } from '../session/factory-manager.js';
import { loadFactories, saveFactories } from '../session/factory-persistence.js';
import { loadMqttTriggers, saveMqttTriggers } from '../session/mqtt-trigger-persistence.js';
import { deliverPromptSequenceToSession, getDeliveryVerifyDelayMs } from '../session/sequence-delivery.js';
import { logger } from '../utils/logger.js';
import { didStartupConfigBackupContain } from './startup-config-backup.js';
import { spawnConfiguredSession } from '../session/configured-session-spawn.js';
import { adoptFactoryRepo } from '../session/factory-repos.js';
import type { PtyManager } from '../session/pty-manager.js';

export interface CreateProfileRuntimeOptions {
  userProfileId: string;
  configDir: string;
  configLoader: ConfigLoader;
  ptyManager: PtyManager;
  scheduledTaskOptions?: ScheduledTaskManagerOptions;
}

/** Build the profile's persisted project/session core from explicit paths. */
export function createProfileRuntime(options: CreateProfileRuntimeOptions): ProfileRuntime {
  const { userProfileId, configDir, configLoader, ptyManager } = options;
  const paths = getProfilePersistencePaths(configDir);
  if (configLoader.getUserProfileId() !== userProfileId) {
    throw new Error(`ConfigLoader profile ${configLoader.getUserProfileId()} does not match runtime ${userProfileId}`);
  }
  if (configLoader.getProfileConfigDir() !== configDir) {
    throw new Error(`ConfigLoader path does not match runtime ${userProfileId}`);
  }
  configLoader.load();
  const projectStore = new ProjectStore(paths.projectsFile);
  configLoader.setProjectStore(projectStore);
  const sessionManager = new SessionManager({
    userProfileId,
    sessionsFile: paths.sessionsFile,
    projectStore,
  });
  const artifactTempRegistry = new ArtifactTempRegistry();
  attachSessionTempCleanup(sessionManager, artifactTempRegistry);
  const artifactAttachmentManager = new ArtifactAttachmentManager(configDir);
  // Per-session folders, written asynchronously and atomically; a legacy
  // artifacts.yaml is migrated (verified, then set aside, never deleted) first.
  // An artifact's attachments go AFTER its folder is removed, in that same flush:
  // a crash in between leaves orphaned attachments (startup prunes them), never
  // an artifact whose attachments have vanished.
  const artifactStorage = openArtifactStorage({
    dir: paths.artifactsDir,
    legacyFile: paths.artifactsFile,
    onRemoved: async artifactIds => {
      for (const artifactId of artifactIds) artifactAttachmentManager.deleteForArtifact(artifactId);
      await artifactAttachmentManager.flushNow();
    },
  });
  const artifactStore = artifactStorage.store;
  const artifactManager = new ArtifactManager(
    artifactStore ? (all, change) => artifactStore.record(all, change) : undefined,
    Date.now,
    // No store (the legacy file was unreadable): nothing orders the removal, so drop attachments directly.
    artifactStore ? undefined : artifactId => artifactAttachmentManager.deleteForArtifact(artifactId),
    artifactStore ?? undefined,
  );
  artifactManager.importAll(artifactStorage.artifacts);
  const draftManager = new DraftManager(createDraftStore(paths.draftsDir));
  const todoManager = new TodoManager(createTodoStore(paths.todosDir));
  const userTaskManager = new UserTaskManager(createUserTaskStore(paths.userTasksDir));
  const memoryPersistence = new MemoryPersistence(paths.memoriesFile);
  const memoryAttachmentManager = new MemoryAttachmentManager(paths.memoryAttachmentsDir);
  const planManager = new PlanManager(projectStore, paths);
  const membersOfPlan = (planId: string): string[] => {
    const plan = planManager.getItem(planId);
    return plan ? (normalizePlanClaims(plan).sessionClaims ?? []).map(claim => claim.sessionId) : [];
  };
  const memoryManager = new MemoryManager({
    persistence: memoryPersistence,
    attachmentManager: memoryAttachmentManager,
    resolveSessionProject: id => sessionManager.getSession(id)?.projectId ?? null,
    canReadAll: id => sessionManager.getSession(id)?.role === 'operator',
    isProjectShared: projectId => projectStore.getById(projectId)?.memoryPrivate !== true,
    resolveSessionPlan: id => planManager.claimedPlanFor(id)?.id ?? null,
    membersOfPlan,
    hashFiles: (id, files) => {
      const session = sessionManager.getSession(id);
      return session?.projectId && session.workingDir ? hashFilesIn(session.workingDir, files) : {};
    },
    isPlanClosed: planId => isPlanClosed(planManager.getItem(planId)),
  });
  const noteLimits = () => configLoader.getNotePoolLimits();
  const notePool = new NotePool(memoryManager, membersOfPlan, id => sessionManager.getSession(id)?.name, Date.now, noteLimits, id => {
    const session = sessionManager.getSession(id);
    return session ? leadOf(session, sessionManager)?.id : undefined;
  });
  const noteDeadlines = new NoteDeadlines({ memory: memoryManager, sessions: sessionManager, membersOf: membersOfPlan, limits: noteLimits });
  planManager.setNotesSource((plan, readerId) => (
    // A reader this profile does not know has no project to judge by, so it gets no notes.
    sessionManager.getSession(readerId)
      ? describePlanNotes(memoryManager.listPlanRecordsForSession(readerId, plan.id), plan.projectId)
      : ''));
  const planNotes = attachPlanNotes({ toldFile: paths.planNotesToldFile, memoryManager, planManager, sessionManager, projectStore, noteLimits });
  const skillManager = new SkillManager(paths.skillsFile);
  const skillAnalyticsManager = new SkillAnalyticsManager(paths.skillAnalyticsFile);
  const scheduledTaskHistoryManager = new ScheduledTaskHistoryManager(Date.now, paths.scheduledTaskHistoryFile);
  const recycleBinManager = new RecycleBinManager(Date.now, paths.recycleBinFile);
  const runtimeGroupManager = new RuntimeGroupManager(groups => saveRuntimeGroups(groups, paths.runtimeGroupsFile));
  runtimeGroupManager.importAll(loadRuntimeGroups(paths.runtimeGroupsFile));
  const scheduledTaskManager = new ScheduledTaskManager(
    sessionManager,
    ptyManager,
    planManager,
    configLoader,
    scheduledTaskHistoryManager,
    { backupContains: didStartupConfigBackupContain, ...options.scheduledTaskOptions },
    paths.scheduledTasksFile,
  );
  const planAttachmentManager = new PlanAttachmentManager(planManager, configDir);
  const timeTracker = new TimeTracker({
    persistence: new TimePersistence(paths.timeTrackingDir),
    resolve: sessionId => {
      const session = sessionManager.getSession(sessionId);
      if (!session?.workingDir) return null;
      const project = (session.projectId ? projectStore.getById(session.projectId) : undefined)
        ?? projectStore.findByPath(session.workingDir);
      return {
        projectKey: project?.id ?? session.workingDir,
        projectName: project?.name ?? session.workingDir,
        dir: session.workingDir,
        cliType: session.cliType,
      };
    },
  });
  const etaTracker = new EtaTracker({ persistence: new EtaPersistence(paths.timeTrackingDir) });
  // Plan status history for the Factory stats tab; the holder's CLI stands in for the model.
  const planHistory = new PlanHistory(paths.timeTrackingDir);
  planManager.on('plan:state', (transition: PlanTransition) => {
    const cliType = transition.sessionId ? sessionManager.getSession(transition.sessionId)?.cliType : undefined;
    planHistory.append(cliType ? { ...transition, cliType } : transition);
  });
  const onPlanCompleted = (item: { id: string }, participants: PlanCompletionParticipants) => {
    for (const sessionId of participants.sessionIds) {
      if (sessionId === participants.completedBySessionId) continue;
      const session = sessionManager.getSession(sessionId);
      if (!session) continue;
      const pending = session.pendingPlanCompletionIds ?? [];
      if (!pending.includes(item.id)) {
        sessionManager.updateSession(sessionId, { pendingPlanCompletionIds: [...pending, item.id] });
      }
    }
  };
  planManager.on('plan:completed', onPlanCompleted);
  planManager.on('plan:archived', ({ planId, status }: { planId: string; status: PlanStatus }) => {
    if (status === 'done') return;
    for (const session of sessionManager.getAllSessions()) {
      if (session.currentPlanId === planId) sessionManager.updateSession(session.id, { currentPlanId: undefined });
    }
  });
  const releasePlanClaimsOnSessionRemoved = ({ sessionId, reason }: SessionRemovedEvent) => {
    if (reason === 'restore-rollback') return;
    planManager.releaseClaimsForSession(sessionId);
  };
  const pruneDeadPlanClaimsAfterRestore = ({ loaded }: { loaded: boolean }) => {
    if (!loaded) return;
    planManager.pruneClaimsForMissingSessions(new Set(sessionManager.getAllSessions().map(session => session.id)));
  };
  sessionManager.on('session:removed', releasePlanClaimsOnSessionRemoved);
  sessionManager.on('sessions:restored', pruneDeadPlanClaimsAfterRestore);
  // Closing a session, leaving a plan and completing it all end in a plan change without that claim.
  // Before the saved sessions are back the claims are not settled yet, so nothing is returned until then.
  let sessionsRestored = false;
  const returnAbandonedNotes = () => {
    if (!sessionsRestored) return;
    try { notePool.returnAbandoned(); }
    catch (error) { logger.error(`[NotePool] Could not return notes to the pool: ${String(error)}`); }
  };
  const startReturningNotes = () => {
    sessionsRestored = true;
    returnAbandonedNotes();
    noteDeadlines.start();
  };
  planManager.on('plan:changed', returnAbandonedNotes);
  sessionManager.on('sessions:restored', startReturningNotes);
  // After the listeners above: it reads the claims and takes they settle.
  const planChat = attachPlanChat({
    dir: paths.planChatsDir, memoryManager, notePool, planManager, sessionManager, projectStore, membersOfPlan,
  });
  const patternMatcher = new PatternMatcher(
    (sessionId, data) => ptyManager.deliverText(sessionId, data),
    // Built-ins follow the user's rules so user rule indices stay stable for cooldowns and edits.
    cliType => [...configLoader.getPatterns(cliType), ...configLoader.getBuiltInPatterns(cliType)],
    cliType => {
      try { return configLoader.resolveCliType(cliType)?.id ?? cliType; }
      catch { return cliType; }
    },
    async (sessionId, sequence) => {
      await deliverPromptSequenceToSession({
        sessionId, text: sequence, rawSequence: true, impliedSubmit: false, ptyManager, sessionManager, configLoader,
      });
    },
  );
  // MQTT payloads are untrusted: both paths deliver them literally (no key tokens) and in the background.
  const mqttTriggerManager = new MqttTriggerManager({
    initial: loadMqttTriggers(paths.mqttTriggersFile),
    persist: state => saveMqttTriggers(state, paths.mqttTriggersFile),
    deliver: async (sessionId, text) => {
      await deliverPromptSequenceToSession({
        sessionId, text, ptyManager, sessionManager, configLoader, literal: true, deliveryContext: 'background',
        // Codex can drop the submit and leave the prompt in its composer: verify and re-press Enter,
        // in the background so a slow session never stalls the MQTT message handler.
        verifyDelivery: {
          label: 'mqtt trigger', delayMs: getDeliveryVerifyDelayMs(), retrySubmit: true, background: true,
          onComplete: (result) => {
            if (result.status !== 'confirmed' && result.status !== 'retry_confirmed') {
              logger.warn(`[MQTT] Delivery to ${sessionId} not confirmed: ${result.status} (${result.detail})`);
            }
          },
        },
      });
    },
    spawn: ({ cliType, dirPath, name, prompt }) => {
      const cli = configLoader.resolveCliType(cliType);
      if (!cli) throw new Error(`Unknown CLI type: ${cliType}`);
      const previousActiveId = sessionManager.getActiveSession()?.id ?? null;
      const { sessionId } = spawnConfiguredSession({
        ptyManager, sessionManager, configLoader,
        cliType: cli.id,
        sessionName: name,
        cwd: dirPath,
        contextText: prompt,
        contextTextLiteral: true,
        contextDeliveryContext: 'background',
        fallbackCompleteDelayMs: cli.config.initialPromptDelay ?? 2000,
      });
      // A trigger is background work: keep the user on the session they were in.
      if (previousActiveId && sessionManager.getSession(previousActiveId)) sessionManager.setActiveSession(previousActiveId);
      return sessionId;
    },
    sessionExists: sessionId => sessionManager.hasSession(sessionId),
    describeSession: sessionId => {
      const session = sessionManager.getSession(sessionId);
      return session?.workingDir ? { cliType: session.cliType, dirPath: session.workingDir } : null;
    },
  });
  // A restore rollback is not a user close, so pinned rules survive it.
  sessionManager.on('session:removed', ({ sessionId, reason }: SessionRemovedEvent) => {
    if (!reason) mqttTriggerManager.sessionClosed(sessionId);
  });
  const roleManager = new RoleManager({
    initial: loadRoles(paths.rolesFile),
    persist: roles => saveRoles(roles, paths.rolesFile),
    skillExists: skillId => skillManager.get(skillId) !== null,
  });
  sessionManager.setRoleResolver(roleId => roleManager.get(roleId));
  const factoryManager = new FactoryManager({
    initial: loadFactories(paths.factoriesFile),
    persist: factories => saveFactories(factories, paths.factoriesFile),
    projectExists: projectId => projectStore.getById(projectId) !== undefined,
    adoptRepo: (projectId, repoPath) => adoptFactoryRepo(projectStore, projectId, repoPath),
    liveSessionCount: factoryId => sessionManager.getAllSessions().filter(session => session.factoryId === factoryId).length,
  });
  const startupPromptWatcher = new StartupPromptWatcher({
    // `startupPrompts: []` is the user's off switch; a CLI type without rules is still watched.
    getPrompts: cliType => configLoader.getCliTypeEntry(cliType)?.startupPrompts?.length === 0 ? null : configLoader.getStartupPrompts(cliType),
    updateSession: (sessionId, updates) => writeStartupMark(sessionManager, sessionId, updates.blockedOn),
    readScreen: sessionId => ptyManager.getTerminalViewport(sessionId),
    hasCliExited: sessionId => ptyManager.hasCliLeftShell(sessionId),
    awaitsReady: (sessionId) => {
      const session = sessionManager.getSession(sessionId);
      return awaitsHookReady(session, session ? configLoader.getCliTypeEntry(session.cliType) : null);
    },
    awaitsIdleSign: (sessionId) => {
      const session = sessionManager.getSession(sessionId);
      return !!session && awaitsIdleSign(configLoader.getCliTypeEntry(session.cliType));
    },
    // `cmd /c claude` is no plain shell: a mapped provider says so.
    awaitsSettled: (sessionId) => {
      const session = sessionManager.getSession(sessionId);
      return !!(session && configLoader.getCliTypeEntry(session.cliType)?.provider) || !launchesPlainShell(ptyManager.getLaunchCommand(sessionId));
    },
    isPasteEnabled: sessionId => ptyManager.isBracketedPasteEnabled(sessionId),
  });
  const choicePromptWatcher = new ChoicePromptWatcher({
    sessions: sessionManager,
    readScreen: sessionId => ptyManager.getTerminalViewport(sessionId),
    hasCliExited: sessionId => ptyManager.hasCliLeftShell(sessionId),
  });

  return {
    userProfileId,
    configDir,
    paths,
    configLoader,
    projectStore,
    sessionManager,
    planManager,
    scheduledTaskManager,
    scheduledTaskHistoryManager,
    mqttTriggerManager,
    roleManager,
    factoryManager,
    recycleBinManager,
    runtimeGroupManager,
    artifactManager,
    artifactAttachmentManager,
    artifactTempRegistry,
    draftManager,
    todoManager,
    userTaskManager,
    memoryManager,
    notePool,
    noteDeadlines,
    memoryPersistence,
    memoryAttachmentManager,
    planAttachmentManager,
    planNotes: planNotes.feed,
    fileNotes: planNotes.fileNotes,
    planChat: planChat.chat,
    planChatFeed: planChat.feed,
    skillManager,
    skillAnalyticsManager,
    timeTracker,
    etaTracker,
    planHistory,
    patternMatcher,
    startupPromptWatcher,
    choicePromptWatcher,
    dispose: () => {
      scheduledTaskManager.stop();
      mqttTriggerManager.stop();
      planManager.off('plan:completed', onPlanCompleted);
      sessionManager.off('session:removed', releasePlanClaimsOnSessionRemoved);
      sessionManager.off('sessions:restored', pruneDeadPlanClaimsAfterRestore);
      planManager.off('plan:changed', returnAbandonedNotes);
      sessionManager.off('sessions:restored', startReturningNotes);
      patternMatcher.dispose();
      startupPromptWatcher.dispose();
      choicePromptWatcher.dispose();
      timeTracker.flush();
      planNotes.dispose();
      planChat.dispose();
      // Writes pending now, then write-through: nothing is left to a timer in a runtime that is going away.
      artifactManager.dispose();
    },
  };
}
