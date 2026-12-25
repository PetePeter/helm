/**
 * IPC Handler Orchestrator
 *
 * Creates shared dependencies and delegates to domain-specific handler modules.
 * This is the single entry point called from main.ts — individual handler files
 * are never imported directly by the application.
 */

import { scheduleFactoryRestartNotices } from '../../session/factory-restart-notice.js';
import { randomUUID } from 'node:crypto';
import { snapshotWalkthrough } from '../walkthrough-snapshot.js';
import { BrowserWindow, nativeImage, app, dialog, ipcMain, net, powerMonitor } from 'electron';
import type { SessionMessageFlight } from '../../session/message-flight.js';
import { MessageFlightGate } from './message-flight-gate.js';
import { SessionManager } from '../../session/manager.js';
import { PtyManager } from '../../session/pty-manager.js';
import { StateDetector } from '../../session/state-detector.js';
import { PipelineQueue } from '../../session/pipeline-queue.js';
import { NotificationManager } from '../../session/notification-manager.js';
import { getGlobalPersistencePaths } from '../../session/persistence-paths.js';
import { settleWithin } from '../../utils/settle-within.js';

/** How long quit waits for a compaction snapshot still streaming (the whole cleanup is capped at 5 s). */
const SNAPSHOT_SETTLE_MS = 2000;
import { ChatBroker } from '../../session/chat/chat-broker.js';
import { createProfileChatBrokerOptions } from '../../session/chat/profile-chat-broker-options.js';
import { setupHandoverHandlers } from './handover-handlers.js';
import { setupPushHeartbeatHandlers } from './push-heartbeat-handlers.js';
import { setupPcStatsHandlers } from './pc-stats-handlers.js';
import { RuntimeGroupManager } from '../../session/runtime-group-manager.js';
import { saveRuntimeGroups, loadRuntimeGroups } from '../../session/runtime-group-persistence.js';
import { artifactIdsToKeep, pruneOrphanArtifacts } from '../../session/artifact-orphan-prune.js';
import type { Draft } from '../../types/draft.js';
import type { SessionInfo, SessionUpdatedEvent } from '../../types/session.js';
import { createDraftStore } from '../../session/draft-persistence.js';
import { createTodoStore } from '../../session/todo-persistence.js';
import type { SessionTodosChanged } from '../../types/todo.js';
import { ArtifactTempRegistry, attachSessionTempCleanup } from '../../session/artifact-temp-registry.js';
import { setupPowerMonitor } from '../../session/power-monitor.js';
import { ConfigLoader } from '../../config/loader.js';
import { keyboard } from '../../output/keyboard.js';
import { logger } from '../../utils/logger.js';
import { ApiSessionHost, registerApiSessionHost } from '../../session/api/api-session-host.js';
import { ComfyUiSessionHost, getComfyUiSessionHost, registerComfyUiSessionHost } from '../../session/comfyui/comfyui-session-host.js';
import { formatManifestoContext } from '../../session/artifact-context.js';
import { appendSessionTodoContext } from '../../session/todo-context.js';
/** Skill type whose reviews collect request_tool wishes from API-tool sessions. */
const API_TOOL_REQUESTS_SKILL_TYPE = 'api-tool-requests';
import { MCP_TOOLS } from '../../mcp/tools/definitions.js';

import { setupSessionHandlers } from './session-handlers.js';
import { setupGridHandlers } from './grid-handlers.js';
import { setupConfigHandlers } from './config-handlers.js';
import { setupToolsHandlers } from './tools-handlers.js';
import { setupKeyboardHandlers } from './keyboard-handlers.js';
import { setupSystemHandlers, cleanupWorkTempFiles } from './system-handlers.js';
import { createTrashFolder, projectAndHelmDirs, setupTrashFolderHandlers } from './trash-folder-handlers.js';
import { setupSessionTempFolderHandlers } from './session-temp-folder-handlers.js';
import { setupUpdateHandlers } from './update-handlers.js';
import { setupAdminVoiceSurface } from './voice-handlers.js';
import { createBroadcastServices, setupBroadcastHandlers } from './broadcast-handlers.js';
import { setupPlanChatHandlers } from './plan-chat-handlers.js';
import { PlanChatNotifier } from '../../session/plan-chat/plan-chat-notifier.js';
import { createChatEntryForwarder, setupChatHandlers } from './chat-handlers.js';
import { OperatorSessionManager } from '../../session/operator-session-manager.js';
import { spawnConfiguredSession } from '../../session/configured-session-spawn.js';
import { setupPtyHandlers, cancelAllPrompts, registerPromptCanceller } from './pty-handlers.js';
import { setupPlanHandlers } from './plan-handlers.js';
import { setupMqttHandlers } from './mqtt-handlers.js';
import { setupFactoryHandlers } from './factory-handlers.js';
import { escalationOf, resolveRoleContext, roleSourcesOf } from '../../session/hooks/role-context.js';
import { setupScheduledTaskHandlers } from './scheduled-task-handlers.js';
import { setupRecycleBinHandlers } from './recycle-bin-handlers.js';
import { SessionTempCleanup } from '../../session/session-temp-cleanup.js';
import { cleanOldSessionTempRoots } from '../../session/session-temp-move.js';
import { findSessionTempDir } from '../../session/session-temp-dir.js';
import { forgetOwnHelmProcess, writeMissingSessionFiles, type SessionTempStartup } from '../../session/session-temp-startup.js';
import { RecycleBinPurgeMaintenance } from '../recycle-bin-purge-maintenance.js';
import { setupRuntimeGroupHandlers } from './runtime-group-handlers.js';
import { setupArtifactHandlers } from './artifact-handlers.js';
import { setupDraftHandlers } from './draft-handlers.js';
import { setupTodoHandlers } from './todo-handlers.js';
import { setupUserTaskHandlers } from './user-task-handlers.js';
import type { UserTasksChanged } from '../../types/user-task.js';
import { setupMemoryHandlers } from './memory-handlers.js';
import { phoneActivityTarget, setupTimeTrackingHandlers, statisticsQuery } from './time-tracking-handlers.js';
import { TimeTracker, SLOT_MS, SUBMIT_WEIGHT } from '../../session/time-tracker.js';
import { TimePersistence } from '../../session/time-persistence.js';
import { EtaTracker, etaWhereOf, sweepOverdueEtas } from '../../session/eta-tracker.js';
import { EtaPersistence } from '../../session/eta-persistence.js';
import { factoryStatsSource } from '../../session/factory-stats.js';
import { setDeliveryObserver } from '../../session/sequence-delivery.js';
import { setupProjectHandlers } from './project-handlers.js';
import { setupSkillHandlers } from './skill-handlers.js';
import { IncomingPlansWatcher } from '../../session/incoming-plans-watcher.js';
import { WindowManager } from '../window-manager.js';
import { HelmControlService } from '../../mcp/helm-control-service.js';
import { LocalhostMcpServer } from '../../mcp/localhost-mcp-server.js';
import { ProfileMcpRouter } from '../../mcp/profile-mcp-router.js';
import { ProfileMcpServiceFactory, createProfileRemoteService, createProfileRuntimeMcpServiceSet } from '../../mcp/profile-mcp-service-factory.js';
import { InboundCallGate } from '../../mcp/peer/inbound-call-gate.js';
import { peerIdFromProxySessionId } from '../../mcp/peer/proxy-identity.js';
import { FleetAccessSync } from '../../mcp/peer/fleet-access-sync.js';
import { FLEET_SESSIONS_METHOD } from '../../mcp/peer/fleet-sessions.js';
import { isRemoteMethod } from '../../session/remote/remote-protocol.js';
import { createDefaultPeerRateLimiter } from '../../mcp/peer/rate-limiter.js';
import { PeerAuditLog } from '../../mcp/peer/peer-audit-log.js';
import { PeerConfigManager } from '../../session/peer-config-manager.js';
import { loadPeers, savePeers } from '../../session/peer-config-persistence.js';
import { setupPairingHandlers } from './pairing-handlers.js';
import { setupPeerManagementHandlers } from './peer-management-handlers.js';
import { setupMobileHandlers } from './mobile-handlers.js';
import { MobileDeviceStore } from '../../mobile/mobile-device-store.js';
import { MobilePairing } from '../../mobile/mobile-pairing.js';
import { MobileLinkManager } from '../../mobile/mobile-link-manager.js';
import { BleLinkClient } from '../../mobile/ble/ble-link-client.js';
import { SocketLinkTransport, mobilePairingPort } from '../../mobile/lan/socket-link-transport.js';
import { loadNoble } from '../../mobile/ble/noble-adapter.js';
import { MobileGate, createDefaultMobileRateLimiter } from '../../mobile/mobile-gate.js';
import { MobileChatBridge } from '../../mobile/mobile-chat-bridge.js';
import { MobileArtifactUploadService } from '../../mobile/mobile-artifact-upload.js';
import { MobileShareInbox } from '../../mobile/mobile-share-inbox.js';
import { MobileChatJournal } from '../../mobile/mobile-chat-journal.js';
import { MobileAddressAdvertiser } from '../../mobile/mobile-address-advertiser.js';
import { PrimaryLanAddressResolver } from '../../mobile/primary-lan-address.js';
import { MobileAlertNotifier } from '../../mobile/mobile-alert-notifier.js';
import { MobileFactoryNotifier } from '../../mobile/mobile-factory-notifier.js';
import { MobileUserTaskNotifier } from '../../mobile/mobile-user-task-notifier.js';
import { MobileArtifactNotifiers } from '../../mobile/mobile-artifact-notifier.js';
import { setupProfileRuntimeDomain } from './profile-handlers.js';
import { restartSessionWithResume } from '../../session/session-restart.js';
import type { ProfileRuntime } from '../../session/profile-runtime.js';
import type { HandoverDelivery } from '../../session/handover-delivery.js';
import { createAdminHandoverDelivery, createAdminOperatorTaskWatcher, sendDesktopChatToSessionOwner, createProfileRecycleBinRestorer, ringAnsweredForBoundDevice } from './profile-runtime-routing.js';

/**
 * The ONE MobileGate instance, built during handler setup. Exposed so whoever
 * owns the BLE call path (P-0748) routes inbound phone frames through
 * `getMobileGate()?.handle(...)` — there must be no second gate and no direct
 * path from a mobile frame to callMcpTool.
 */
let activeMobileGate: MobileGate | undefined;
export function getMobileGate(): MobileGate | undefined {
  return activeMobileGate;
}
import {
  loadMobileDevices, saveMobileDevices, loadMobileSecrets, saveMobileSecrets,
  loadMobileChatJournal, saveMobileChatJournal,
} from '../../mobile/mobile-device-persistence.js';
import { FleetController } from '../../mcp/peer/fleet-controller.js';
import type { FleetConfig } from '../../config/loader.js';
import { registerProfileSessionCleanup } from '../profile-session-cleanup.js';
import { PinnedCertStore } from '../../mcp/peer/pinned-cert-store.js';
import { SecretStore } from '../../mcp/peer/secret-store.js';
import { loadPeerPins, savePeerPins, loadPeerSecrets, savePeerSecrets } from '../../mcp/peer/peer-secret-persistence.js';
import { asRecord } from '../../mcp/tools/validation.js';
import { getConfigDir, getTempDir } from '../../utils/app-paths.js';
import { getActiveSandbox, isServiceAllowed } from '../../utils/sandbox-state.js';
import { sandboxHookShimPath, sandboxMobileAddresses, sandboxMobileMachineId } from '../../utils/sandbox.js';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { HookReceiver } from '../../session/hooks/hook-receiver.js';
import { ensureOperatorHome } from '../../session/operator-home.js';
import { ContextInjector } from '../../session/hooks/context-injector.js';
import { withDisabledHookInjections } from '../../session/hooks/hook-injections.js';
import { getRingMemoryRequests, RING_ME_PREFIX } from '../../session/memory-kind-policy.js';
import { factoryContextLimitsFor, resolveContextLimits } from '../../session/context-limits.js';
import { openTaskLines } from '../../session/operator-tasks.js';
import { createHooksInstalledFn, createRulesViaHooksFn } from '../../session/hooks/hook-capability.js';
import { trackHookedSessions } from '../../session/hooks/hooked-sessions.js';
import { createReminderDeliveryFn } from '../../session/reminder-delivery.js';
import { readHookIntegrationStatus, type HookInstallerDeps } from '../../session/hooks/hook-installer.js';
import { cliTypeLoginDir } from '../../session/hooks/login-folders.js';
import type { HookProvider } from '../../session/hooks/hook-normaliser.js';
import { hostname } from 'node:os';
import { renderFramePng } from '../../session/walkthrough-frame-store.js';
import { registerWalkthroughWindow } from './walkthrough-window.js';
import { registerWalkthroughHandlers } from './walkthrough-handlers.js';
import { registerSessionWindowRouting } from './session-window-routing.js';
import type { Walkthrough } from '../../types/walkthrough.js';
import { ProfileRuntimeComposition } from '../profile-runtime-composition.js';
import { UserProfileStore } from '../../config/user-profile-store.js';
import { ActiveProfileRuntimeView, createActiveServiceProxy } from '../active-profile-runtime.js';

// On restart the previous instance may still be releasing the fixed MCP port.
// Retry the same port (never a fallback) with backoff until it frees.
const MCP_BIND_ATTEMPTS = 20;
const MCP_BIND_RETRY_DELAY_MS = 250;

export interface IpcStartupOptions {
  startupDelayMs?: number;
  /** What the sweep of session temp folders may rely on; without it there is no sweep. */
  sessionTempStartup?: SessionTempStartup;
}


/**
 * Register all IPC handlers.
 *
 * Dependencies are created/imported here and injected into each domain module
 * so handler files never import singletons directly.
 */
export function registerIPCHandlers(
  dirname: string | undefined,
  configLoader: ConfigLoader,
  options: IpcStartupOptions = {},
): { cleanup: () => Promise<void>; startMaintenance: () => void; sessionManager: SessionManager; ptyManager: PtyManager; incomingWatcher: IncomingPlansWatcher; windowManager: WindowManager; helmControlService: HelmControlService; runtimeGroupManager: RuntimeGroupManager } {
  logger.info('[IPC] Registering handlers');
  const startupDelayMs = Math.max(0, options.startupDelayMs ?? 0);

  const windowManager = new WindowManager();

  // Clean up stale temp files from previous sessions
  if (dirname) {
    cleanupWorkTempFiles(dirname);
  }

  const ptyManager = new PtyManager();
  let helmControlService!: HelmControlService,
    profileMcpRouter!: ProfileMcpRouter, profileMcpServiceFactory!: ProfileMcpServiceFactory;
  let messageFlightSink!: (flight: SessionMessageFlight) => Promise<void> | void;
  const userProfileStore = new UserProfileStore(configLoader.getGlobalConfigDir());
  const profileComposition = new ProfileRuntimeComposition({ configLoader, userProfileStore, ptyManager });
  const registry = profileComposition.registry;
  /** One per machine, whatever the profile. */
  const trashFolder = createTrashFolder(configLoader, () => registry.all().flatMap(runtime => runtime.projectStore.list()));
  /** A factory session's role context (null for interactive ones): the one role lookup. */
  const roleContextOf = (session: SessionInfo) => {
    const owner = registry.findSessionOwner(session.id);
    return owner ? resolveRoleContext(session, roleSourcesOf(owner)) : null;
  };
  const activeRuntimeView = new ActiveProfileRuntimeView(registry.getRequiredRuntime(userProfileStore.getActiveProfileId()));
  const activeRuntime = activeRuntimeView.runtime;
  const activeHelmControlService = createActiveServiceProxy(() =>
    profileMcpServiceFactory?.forProfile(userProfileStore.getActiveProfileId()).service ?? helmControlService);
  const {
    configLoader: activeConfigLoader,
    projectStore,
    sessionManager,
    planManager,
    artifactAttachmentManager,
    artifactManager,
    artifactTempRegistry,
    draftManager,
    todoManager,
    userTaskManager,
    memoryPersistence,
    memoryAttachmentManager,
    memoryManager,
    scheduledTaskHistoryManager,
    scheduledTaskManager,
    mqttTriggerManager,
    recycleBinManager,
    runtimeGroupManager,
    skillManager,
    skillAnalyticsManager,
    timeTracker,
    etaTracker,
    patternMatcher,
  } = activeRuntime;
  configLoader = activeConfigLoader;
  const adminRuntime = profileComposition.getRequiredRuntime(userProfileStore.adminProfileId);
  const stateDetector = new StateDetector();
  const pipelineQueue = new PipelineQueue();
  const notificationManager = new NotificationManager(windowManager, sessionManager, registry);

  // Power monitor with full session/PTY diagnostics and screen lock tracking
  const powerMonitorResult = setupPowerMonitor(powerMonitor, { sessionManager, ptyManager });
  notificationManager.setScreenLockChecker(powerMonitorResult.isScreenLocked);
  notificationManager.setActiveSessionIdGetter(() => sessionManager.getActiveSession()?.id ?? null);

  helmControlService = new HelmControlService(
    adminRuntime.planManager, adminRuntime.sessionManager, ptyManager, adminRuntime.configLoader,
    adminRuntime.planAttachmentManager, adminRuntime.scheduledTaskManager,
    adminRuntime.projectStore, adminRuntime.skillManager, adminRuntime.skillAnalyticsManager,
  );
  profileComposition.bindQuickCompactHandler(adminRuntime.userProfileId, async (sessionId, prompt) => {
    await helmControlService.quickCompactSession(sessionId, { handover: prompt });
  });
  helmControlService.setNotificationManager(notificationManager);
  helmControlService.setRuntimeGroupManager(adminRuntime.runtimeGroupManager);
  helmControlService.sessionChangeFeed.attach(adminRuntime.sessionManager);
  helmControlService.setArtifactManager(adminRuntime.artifactManager, adminRuntime.artifactAttachmentManager);
  helmControlService.setDraftManager(adminRuntime.draftManager);
  helmControlService.setWalkthroughManager(profileComposition.walkthroughManager);
  helmControlService.setTodoManager(adminRuntime.todoManager);
  helmControlService.setUserTaskManager(adminRuntime.userTaskManager);
  helmControlService.setMqttTriggerManager(adminRuntime.mqttTriggerManager);
  helmControlService.setRoleManager(adminRuntime.roleManager);
  helmControlService.setFactoryManager(adminRuntime.factoryManager);
  helmControlService.setTrashFolder(trashFolder);
  // The phone's upload reassembler (protocol 4): slots opened by the gated
  // session_artifact_attachment_add, filled by binary blob records, committed
  // by session_artifact_attachment_commit into the SAME managed storage the
  // desktop's own imports use.
  const artifactUploadService = new MobileArtifactUploadService({
    attachments: adminRuntime.artifactAttachmentManager,
    // Share-to-Helm: shared files land in the per-user tmp inbox; the path is typed into the session.
    shares: new MobileShareInbox(join(getTempDir(dirname ?? process.cwd()), 'inbox')),
  });
  helmControlService.setArtifactUploadService(artifactUploadService);
  helmControlService.setMemoryManager(adminRuntime.memoryManager, adminRuntime.memoryAttachmentManager, adminRuntime.artifactTempRegistry, adminRuntime.notePool);
  helmControlService.setPlanChat(adminRuntime.planChat);

  // The chat broker is an unbounded registry; new surfaces add one registration.
  // Fan-out through it is unconditional; see src/session/chat/chat-broker.ts.
  const chatBroker = new ChatBroker(createProfileChatBrokerOptions(registry, ptyManager));
  helmControlService.setChatBroker(chatBroker);

  // Message-flight gate: every enveloped session_send_text broadcasts a
  // flight to all windows; the paste is held until a renderer acks the
  // landing (the delivery service enforces the timeout release).
  // Rebound once the operator manager exists (after session restore), so the
  // flight sink can feed its open-relay tracking.
  let noteOperatorFlight: (flight: SessionMessageFlight) => void = () => {};
  const flightGate = new MessageFlightGate({
    isSessionVisible: sessionId => registry.isSessionInActiveProfile(sessionId),
    broadcast: flight => {
      for (const window of windowManager.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('session:message-flight', flight);
      }
    },
    observe: flight => noteOperatorFlight(flight),
  });
  ipcMain.handle('session:message-flight-ack', (_event, flightId: unknown) => {
    flightGate.ack(flightId);
    return { ok: true };
  });
  messageFlightSink = flightGate.send;
  helmControlService.setMessageFlightSink(messageFlightSink);

  // Restore sessions persisted from previous run
  const restoredCount = registry.all().reduce((total, runtime) => {
    const restored = runtime.sessionManager.restoreSessions();
    try {
      scheduleFactoryRestartNotices(restored, runtime.scheduledTaskManager);
    } catch (error) {
      logger.error(`[IPC] Failed to schedule factory restart notices for profile ${runtime.userProfileId}: ${error}`);
    }
    return total + restored.length;
  }, 0);
  logger.info(`[IPC] Restored ${restoredCount} session(s) from previous run`);

  // Reclaim profile-local data that lost its owning live or recoverable session.
  for (const runtime of registry.all()) {
    // An unreadable or partly read list makes live sessions look like orphans: delete nothing then.
    if (!runtime.sessionManager.hasCompleteSessionRestore) {
      logger.warn(`[IPC] Session list of profile ${runtime.userProfileId} was not fully read, orphan clean-up skipped`);
      continue;
    }
    const liveSessionIds = new Set(runtime.sessionManager.getAllSessions().map(s => s.id));
    const binSessionIds = runtime.recycleBinManager.retainedSessionIds();
    try {
      runtime.memoryManager.pruneOrphanedSessions(new Set([...liveSessionIds, ...binSessionIds]));
    } catch (error) {
      logger.error(`[IPC] Failed to prune orphaned memories for profile ${runtime.userProfileId}: ${error}`);
    }
    pruneOrphanArtifacts(
      Object.keys(runtime.artifactManager.exportAll()),
      liveSessionIds,
      binSessionIds,
      id => runtime.artifactManager.clearSession(id),
    );
    runtime.draftManager.pruneOrphans(new Set([...liveSessionIds, ...binSessionIds]));
    runtime.todoManager.pruneOrphans(new Set([...liveSessionIds, ...binSessionIds]));
    try {
      runtime.artifactAttachmentManager.pruneOrphans(artifactIdsToKeep(runtime.artifactManager));
    } catch (error) {
      logger.error(`[IPC] Failed to prune orphaned attachments for profile ${runtime.userProfileId}: ${error}`);
    }
  }

  // PlanManager loads from disk in its constructor — no explicit importAll needed

  const incomingWatcher = new IncomingPlansWatcher(
    planManager,
    activeRuntime.configDir,
  );
  // The shim is seeded into the user config dir alongside the other shipped
  // defaults; the installer writes CLI configs that point HERE at it. Shared by
  // the settings handlers (below) and the G4 rules-via-hooks capability check.
  // A sandbox reads hook status against the REAL install's shim: the CLIs' global
  // hook entries point there, and the shim is env-driven, so it reports sandbox
  // sessions to the sandbox. The install/uninstall handlers refuse in a sandbox.
  const sandbox = getActiveSandbox();
  const hookDeps: HookInstallerDeps = {
    homeDir: () => homedir(),
    shimPath: sandbox
      ? sandboxHookShimPath(sandbox)
      : join(getGlobalPersistencePaths(getConfigDir(dirname ?? process.cwd())).hooksDir, 'helm-hook-shim.py'),
  };
  // G1 transport + G2 enforcement: receives CLI lifecycle hooks on POST /hooks,
  // correlates them by session token, logs them, and routes PreToolUse through
  // the deny policy. Session/rules lookups are live reads — no cached policy
  // state — and every failure inside them fails open to allow. The G4
  // responder (ContextInjector) is bound after construction below — it needs
  // managers built later in this setup.
  const hookReceiver = new HookReceiver({
    getSession: (sessionId) => registry.findSessionOwner(sessionId)?.sessionManager.getSession(sessionId) ?? null,
    getDenyRules: (provider) => configLoader.getHookDenyRules(provider),
    getRole: (sessionId, roleId) => registry.findSessionOwner(sessionId)?.roleManager.get(roleId) ?? null,
  });
  // G4 dual-path capability: does a recipient session inject its inter-session
  // rules via hooks (so the prepended header can be skipped)? Read live, on
  // disk, shared by the MCP delivery service. A check
  // that fails answers false — prepend as today, never break delivery.
  // Both reads follow the CLI type's LOGIN folder: a second account's folder is
  // hooked only when it carries the hooks itself, whatever the default one holds.
  const loginDirOf = (cliTypeId: string, provider: string): string | undefined =>
    cliTypeLoginDir(configLoader, cliTypeId, provider as HookProvider, hookDeps.homeDir(), process.env);
  const rulesViaHooks = createRulesViaHooksFn(
    (cliTypeId) => configLoader.getCliTypeEntry(cliTypeId),
    (hooks, loginDir) => readHookIntegrationStatus(hooks, hookDeps, undefined, loginDir),
    loginDirOf,
  );
  const suggestionUsageByProfile = profileComposition.suggestionUsageByProfile;
  const suggestionServices = profileComposition.suggestionServices;
  const suggestionUsage = createActiveServiceProxy(() => suggestionUsageByProfile.get(userProfileStore.getActiveProfileId())!);
  const localhostMcpServer = new LocalhostMcpServer(helmControlService, {
    enabled: configLoader.getMcpConfig().enabled,
    port: configLoader.getMcpConfig().port,
    token: configLoader.getMcpConfig().authToken,
    resolveCallerServices: auth => profileMcpServiceFactory.forCaller(auth),
    resolveSessionIdentity: id => profileMcpRouter.resolveSessionIdentity(id),
    // G5 usage feedback: correlate a fetch with a recent suggestion. Only
    // identifiable sessions land here; anonymous peers learn nothing.
    onItemFetched: (sessionId, type, id) => {
      let runtime;
      try { runtime = profileMcpRouter.runtimeForCaller({ sessionId }); } catch { return; }
      const workingDir = runtime.sessionManager.getSession(sessionId)?.workingDir;
      const projectId = workingDir ? runtime.planManager.getProjectIdForDirectory(workingDir) : null;
      suggestionUsageByProfile.get(runtime.userProfileId)?.recordFetch(sessionId, `${type}/${id}`, projectId);
    },
    onClaudeStatuslineUsage: (sessionId, cliSessionId, usage, quotaUsage) =>
      profileComposition.includeStatuslineUsage(sessionId, cliSessionId, usage, quotaUsage),
  }, ptyManager, hookReceiver);

  // API tools: Helm hosts the agent loop for CLI types with an `api` block.
  // Tools dispatch through the MCP server's own path under the session's identity.
  let recordApiResetContextDelivered: (sessionId: string) => void = () => {};
  const apiSessionHost = new ApiSessionHost({
    dispatchTool: (name, args, auth) => localhostMcpServer.dispatchForPeer(name, args, auth),
    postChat: (sessionId, message, usage) => profileComposition.sendChatForSession(sessionId, message, usage),
    createMemory: (sessionId, input) => profileComposition.requireSessionOwner(sessionId).memoryManager.createForSession(sessionId, input),
    linkMemory: (sessionId, fromId, toId) => {
      profileComposition.requireSessionOwner(sessionId).memoryManager.linkForSession(sessionId, fromId, toId);
    },
    onPendingSubagents: (sessionId, count) => {
      registry.findSessionOwner(sessionId)?.sessionManager.updateSession(sessionId, { pendingSubagents: count || undefined });
    },
    mcpTools: () => MCP_TOOLS,
    listSkills: (sessionId, cwd, userProfileId) =>
      profileComposition.listSkillsForSession(userProfileId, sessionId, cwd),
    getMission: (sessionId) => registry.findSessionOwner(sessionId)?.sessionManager.getSession(sessionId)?.mission?.text,
    getManifestoContext: (sessionId) => {
      const owner = registry.findSessionOwner(sessionId);
      if (!owner) return '';
      const session = owner.sessionManager.getSession(sessionId);
      return appendSessionTodoContext(
        formatManifestoContext(owner.artifactManager.getManifestosForSession(sessionId)),
        owner.todoManager.list(sessionId),
        withDisabledHookInjections(
          owner.configLoader.getHookInjectionOverrides(),
          owner.configLoader.getCliTypeEntry(session?.cliType ?? '')?.disabledHookInjections,
        ),
        escalationOf(session ? roleContextOf(session) : null),
      );
    },
    onPersistentContextResetDelivered: sessionId => recordApiResetContextDelivered(sessionId),
    // Wishes land as reviews on one all-projects skill, where skill feedback is already read.
    recordToolRequest: ({ name, purpose, example }, auth) => {
      if (!auth.sessionId) throw new Error('API tool request must have a session identity');
      const owner = profileComposition.requireSessionOwner(auth.sessionId);
      const session = owner.sessionManager.getSession(auth.sessionId);
      if (!session) throw new Error(`Session not found: ${auth.sessionId}`);
      const skillId = owner.skillManager.resolveEffective(API_TOOL_REQUESTS_SKILL_TYPE)?.id
        ?? owner.skillManager.create({
          name: 'API tool requests',
          type: API_TOOL_REQUESTS_SKILL_TYPE,
          description: 'Tools that API-tool sessions asked for but do not exist yet. Each request is a review; build the popular ones.',
          body: 'Read this skill\'s feedback (skill_get_feedback) for requested tools: summary = name + purpose, improvement = example usage.',
          allProjects: true,
        }).id;
      owner.skillAnalyticsManager.addReview(skillId, {
        stars: 1,
        summary: `${name}: ${purpose}`,
        ...(example ? { improvement: example } : {}),
        cliName: session.name,
        cliType: session.cliType,
        timestamp: new Date().toISOString(),
      });
    },
    emitHook: (event) => hookReceiver.emit('hook', event),
    onContextUsageChanged: (sessionId) => profileComposition.refreshContextUsage(sessionId),
    // Bound lazily: the injector is built further down, after the managers it reads.
    promptContext: (sessionId, prompt, tools) => contextInjector.promptContext(sessionId, prompt, tools),
    // A record with an originId came in from the user; the rest are the session's own replies.
    chatHistory: (sessionId) => mobileChatJournal.sessionEntries(sessionId).map(({ seq, record }) => ({
      seq, at: record.at, fromUser: record.originId !== undefined, text: record.text,
    })),
    historyDir: activeRuntime.paths.apiSessionsDir,
    historyDirForProfile: userProfileId => profileComposition.getRequiredRuntime(userProfileId).paths.apiSessionsDir,
  });
  registerApiSessionHost(apiSessionHost);
  helmControlService.setApiContextSizeLookup((sessionId) => apiSessionHost.getContextSize(sessionId));
  const cleanupSession = setupSessionHandlers(sessionManager, ptyManager, windowManager, configLoader, {
    // The user asked for it outright: never second-guessed as redundant.
    close: (sessionId) => activeHelmControlService.closeSession(sessionId),
    quickCompact: (sessionId) => activeHelmControlService.quickCompactSession(sessionId, {}),
    switchCli: (sessionId, cliType) => activeHelmControlService.switchSessionCli(sessionId, cliType),
    clone: (sessionId, cliType) => activeHelmControlService.cloneSession(sessionId, cliType === undefined ? {} : { cliType }),
  });
  const grid = setupGridHandlers(sessionManager, windowManager, configLoader, registry);
  // Forward-declared so config:setFleetConfig can hot-apply the live fleet
  // stack (constructed below, ~line 460). The closure is only invoked at runtime on
  // a user config change, long after the controller exists.
  let fleetController: FleetController | undefined;
  const applyFleetConfig = async (_cfg: FleetConfig): Promise<void> => {
    await fleetController?.applyConfig();
  };
  setupConfigHandlers(
    configLoader,
    localhostMcpServer,
    projectStore,
    applyFleetConfig,
    () => fleetController!.status(),
    hookDeps,
    suggestionUsage,
    (key) => {
      const slash = key.indexOf('/');
      if (slash < 0) return null;
      const type = key.slice(0, slash);
      const id = key.slice(slash + 1);
      if (type !== 'skill') return null;
      const skill = skillManager.get(id);
      return skill ? { name: skill.name, body: skill.body } : null;
    },
  );
  setupToolsHandlers(configLoader);
  setupKeyboardHandlers(keyboard);
  setupSystemHandlers(dirname ?? process.cwd());
  setupTrashFolderHandlers(configLoader, trashFolder);
  setupSessionTempFolderHandlers({
    bins: () => registry.all().map(runtime => runtime.recycleBinManager),
    protectedDirs: () => {
      const trash = configLoader.getTrashFolder();
      return [...projectAndHelmDirs(registry.all().flatMap(runtime => runtime.projectStore.list())), ...(trash ? [trash] : [])];
    },
  });
  setupUpdateHandlers({
    tempDir: getTempDir(dirname ?? process.cwd()),
    modeStore: configLoader,
    // A sandbox must never download or run an installer over the real install.
    disabled: !isServiceAllowed('updater'),
  });

  // Voice operator singleton (docs/voice-operator.md). Runs after
  // restoreSessions, so a persisted operator is found and left for the
  // renderer's normal auto-resume; only a missing one is spawned here.
  // Rebound once HandoverDelivery exists further down; until then nothing is pending.
  let handoverOf: (sessionId: string) => HandoverDelivery | undefined = () => undefined;
  const operatorSessionManager = new OperatorSessionManager({
    sessionManager: adminRuntime.sessionManager,
    getConfig: () => adminRuntime.configLoader.getOperatorConfig(),
    spawn: ({ cliType, cwd, sessionName, contextText, role, locked }) => spawnConfiguredSession({
      ptyManager,
      sessionManager: adminRuntime.sessionManager,
      configLoader: adminRuntime.configLoader,
      cliType,
      cwd,
      sessionName,
      contextText,
      contextDeliveryContext: 'background',
      role,
      locked,
    }),
    clear: (sessionId, context) => helmControlService.clearSession(sessionId, { context }),
    isHandoverPending: (sessionId) => handoverOf(sessionId)?.isPending(sessionId) ?? false,
    homeDir: () => ensureOperatorHome(getConfigDir(dirname ?? process.cwd()), adminRuntime.projectStore),
  });
  noteOperatorFlight = (flight) => operatorSessionManager.noteFlight(flight);
  try {
    if (isServiceAllowed('voice')) operatorSessionManager.ensure();
  } catch (error) {
    logger.error(`[IPC] Operator ensure failed: ${error}`);
  }
  setupProjectHandlers(projectStore, planManager, windowManager, activeRuntime.planAttachmentManager, activeRuntime.planChat);
  setupSkillHandlers(skillManager, skillAnalyticsManager);
  setupPlanHandlers(planManager, windowManager, incomingWatcher, dirname, () => activeHelmControlService.getSuggestedPlanService(), activeRuntime.planAttachmentManager);
  setupScheduledTaskHandlers(scheduledTaskManager, scheduledTaskHistoryManager, windowManager);
  setupMqttHandlers(mqttTriggerManager, windowManager);
  setupFactoryHandlers({
    factoryManager: activeRuntime.factoryManager,
    roleManager: activeRuntime.roleManager,
    sessionManager,
    planManager: activeRuntime.planManager,
    getService: () => activeHelmControlService,
    windowManager,
    onActiveProfileChanged: listener => { activeRuntimeView.onSelect(listener); },
  });
  // Time tracking: the session's Helm project, else its directory, gets the credit.
  const whereIsDir = (dir: string, projectId?: string) => {
    const project = (projectId ? projectStore.getById(projectId) : undefined) ?? projectStore.findByPath(dir);
    return project
      ? { projectKey: project.id, projectName: project.name, dir }
      : { projectKey: dir, projectName: dir, dir };
  };
  // Only user-originated prompts start a turn. System pings count only after a hook proves real work.
  setDeliveryObserver((sessionId, origin) => {
    registry.findSessionOwner(sessionId)?.timeTracker.recordPrompt(sessionId, origin);
  });
  stateDetector.on('activity-change', ({ sessionId, level }: { sessionId: string; level: string }) => {
    const owner = registry.findSessionOwner(sessionId);
    if (level === 'idle' && !stateDetector.isHooked(sessionId)) owner?.timeTracker.disarmAi(sessionId);
  });
  // Hooked sessions: hook events alone drive their dot and cache timer.
  const hooksInstalled = createHooksInstalledFn(
    (cliTypeId) => configLoader.getCliTypeEntry(cliTypeId),
    (hooks, loginDir) => readHookIntegrationStatus(hooks, hookDeps, undefined, loginDir),
    loginDirOf,
  );
  helmControlService.setHooksInstalled(hooksInstalled);
  for (const runtime of registry.all()) {
    trackHookedSessions(runtime.sessionManager, stateDetector, hooksInstalled);
    // Every context reading feeds its profile's token ledger; unchanged readings add nothing.
    runtime.sessionManager.on('session:updated', (session: SessionUpdatedEvent) => {
      if (!session.contextUsage || session.remote) return;
      runtime.timeTracker.recordTokens(session.id, session.contextUsage.tokens, session.contextUsage.source ?? 'unknown');
    });
    runtime.sessionManager.on('session:removed', ({ session }: { session: SessionInfo }) => {
      const ingest = profileComposition.subagentIngestors.get(runtime.userProfileId)!;
      ingest.sweep([session]);
      ingest.forget(session.id);
      runtime.timeTracker.forgetSession(session.id);
      runtime.patternMatcher.removeSession(session.id);
      if (session.eta && !session.remote) runtime.etaTracker.close(session.eta, etaWhereOf(session), 'unmarked');
    });
  }
  // Sub-agents run while the main context stands still, so their logs are swept on a timer of their own.
  const SUBAGENT_SWEEP_MS = 60_000;
  const sweepSubagents = () => {
    for (const runtime of registry.all()) {
      profileComposition.subagentIngestors.get(runtime.userProfileId)!.sweepActive(runtime.sessionManager.getAllSessions());
    }
  };
  const subagentSweepTimer = setInterval(sweepSubagents, SUBAGENT_SWEEP_MS);
  // Twice per slot, so an active session never skips one.
  const timeTrackerTimer = setInterval(() => {
    for (const runtime of registry.all()) runtime.timeTracker.tick();
  }, SLOT_MS / 2);
  // ETA accuracy: unmarked after ETA + 10m, or when the session closes with one open.
  helmControlService.setEtaTracker?.(etaTracker);
  const etaSweepTimer = setInterval(() => {
    for (const runtime of registry.all()) sweepOverdueEtas(runtime.sessionManager, runtime.etaTracker);
    void profileComposition.sweepEtaOverruns();
    void profileComposition.sweepNotePools();
  }, 60_000);
  const cleanupTimeTracking = setupTimeTrackingHandlers(timeTracker, whereIsDir, () => configLoader.getCliTypes(), id => configLoader.getCliTypeLabel(id), etaTracker,
    factoryStatsSource(activeRuntime.planHistory, activeRuntime.factoryManager));
  // Created here (not in the mobile block far below) so the recycle bin's
  // purge paths can prune it — the journal's retention is the session's
  // lifetime, and a purged session's replay dies with it.
  const mobileChatJournal = new MobileChatJournal({
    persist: saveMobileChatJournal,
    // The desktop Chat pane renders the same journal as the phone for every
    // session, in the main window and in every pop-out.
    onAppend: createChatEntryForwarder({
      isSessionVisible: sessionId => registry.isSessionInActiveProfile(sessionId),
      getWindows: () => windowManager.getAllWindows(),
    }),
  });
  mobileChatJournal.hydrate(loadMobileChatJournal());
  const sessionTempCleanup = new SessionTempCleanup({
    profiles: () => registry.all(),
    hasPty: sessionId => ptyManager.has(sessionId),
    startup: options.sessionTempStartup,
    trash: trashFolder,
  });
  const recycleBinPurgeMaintenance = new RecycleBinPurgeMaintenance({
    chatJournal: mobileChatJournal,
    sessionTemp: sessionTempCleanup,
    otherHelmAtStart: options.sessionTempStartup?.otherHelm,
  });
  for (const runtime of registry.all()) recycleBinPurgeMaintenance.add(runtime);
  const restoreRecycleBinEntry = createProfileRecycleBinRestorer({
    registry,
    getActiveProfileId: () => userProfileStore.getActiveProfileId(),
    ptyManager,
    stateDetector,
    trackPromptCanceller: registerPromptCanceller,
  });
  const wireSessionRestart = (runtime: ProfileRuntime) => runtime.patternMatcher.setRestartHandler(
    sessionId => restartSessionWithResume({
      ptyManager,
      recycleBin: runtime.recycleBinManager,
      restore: entryId => restoreRecycleBinEntry(entryId, { profileId: runtime.userProfileId }),
      refusal: id => profileMcpServiceFactory.forProfile(runtime.userProfileId).service.refuseRestart(id),
    }, sessionId),
  );
  for (const runtime of registry.all()) wireSessionRestart(runtime);
  helmControlService.setRecycleBinService(
    adminRuntime.recycleBinManager,
    adminRuntime.userProfileId,
    restoreRecycleBinEntry,
  );
  const disposeRecycleBinHandlers = setupRecycleBinHandlers(
    recycleBinManager,
    windowManager,
    restoreRecycleBinEntry,
  );
  // Once the window shows: by then the sessions are restored, which both sweeps rely on.
  const startMaintenance = () => {
    recycleBinPurgeMaintenance.start();
    void sessionTempCleanup.sweep();
    void cleanOldSessionTempRoots();
    for (const { service } of profileMcpServiceFactory.all()) service.startFactorySweep();
  };
  setupRuntimeGroupHandlers(runtimeGroupManager, windowManager);
  setupArtifactHandlers(artifactManager, artifactAttachmentManager, windowManager, dirname, artifactTempRegistry);
  setupDraftHandlers(
    draftManager,
    (sessionId) => Boolean(sessionManager.getSession(sessionId)) || recycleBinManager.list().some(entry => entry.sessionId === sessionId),
  );
  setupTodoHandlers(
    todoManager,
    (sessionId) => Boolean(sessionManager.getSession(sessionId)) || recycleBinManager.list().some(entry => entry.sessionId === sessionId),
  );
  setupUserTaskHandlers(userTaskManager, getTempDir(dirname ?? process.cwd()));
  setupMemoryHandlers(memoryManager, memoryAttachmentManager, sessionManager, windowManager, artifactTempRegistry, activeRuntime.notePool);

  // Memory mutations can originate from MCP or another window. Route the
  // invalidation to the windows that show the changed session (the main window,
  // plus the grid holding its terminal); unscoped legacy records are broadcast
  // so they cannot leave a stale view behind.
  memoryManager.on('memory:changed', (event: { sessionId?: string }) => {
    const targets = event.sessionId
      ? windowManager.getWindowsForSession(event.sessionId)
      : windowManager.getAllWindows();
    for (const win of targets) win.webContents.send('memory:changed', event);
  });

  // Forward artifact mutations/reveals to every window that shows the session: the
  // main window (the artifact pane is there) and any grid holding its terminal.
  // Channel literals are spelled out per call so the IPC contract test can find the senders.
  const artifactWindowsFor = (sessionId: string): BrowserWindow[] => windowManager.getWindowsForSession(sessionId);
  artifactManager.on('artifact:changed', (sessionId: string) => {
    for (const win of artifactWindowsFor(sessionId)) {
      win.webContents.send('artifact:changed', { sessionId });
    }
  });
  artifactManager.on('artifact:created', (sessionId: string) => {
    for (const win of artifactWindowsFor(sessionId)) {
      win.webContents.send('artifact:created', { sessionId });
    }
  });
  artifactManager.on('artifact:reveal', (sessionId: string, artifactId: string) => {
    for (const win of artifactWindowsFor(sessionId)) {
      win.webContents.send('artifact:reveal', { sessionId, artifactId });
    }
  });
  // The pad itself rides the event: an LLM edit shows in the pane without a second round trip.
  draftManager.on('draft:changed', (draft: Draft) => {
    for (const win of artifactWindowsFor(draft.sessionId)) {
      win.webContents.send('draft:changed', draft);
    }
  });
  todoManager.on('todos:changed', (change: SessionTodosChanged) => {
    for (const win of windowManager.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('todos:changed', change);
    }
  });
  userTaskManager.on('userTasks:changed', (change: UserTasksChanged) => {
    for (const win of windowManager.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('userTasks:changed', change);
    }
  });
  setupPtyHandlers(
    ptyManager,
    stateDetector,
    sessionManager,
    pipelineQueue,
    windowManager,
    configLoader,
    notificationManager,
    (sessionId, data) => registry.findSessionOwner(sessionId)?.timeTracker.recordTerminalInput(sessionId, data),
    patternMatcher,
    recycleBinManager,
    (sessionId) => handoverOf(sessionId)?.isLocked(sessionId) ?? false,
    registry,
  );
  // Carries a session's handover note across its own compaction: session_compact
  // arms the text while the context still exists, and it is pasted back once
  // the terminal falls silent after the compact command.
  const handoverDelivery = createAdminHandoverDelivery(adminRuntime, ptyManager, notificationManager);
  helmControlService.setHandoverDelivery(handoverDelivery);
  handoverOf = (sessionId) => {
    const owner = registry.findSessionOwner(sessionId);
    return owner && profileComposition.handoverDeliveries.get(owner.userProfileId);
  };
  const activeHandoverDelivery = createActiveServiceProxy(() =>
    profileComposition.handoverDeliveries.get(userProfileStore.getActiveProfileId()) ?? handoverDelivery);
  const cleanupHandover = setupHandoverHandlers(activeHandoverDelivery, windowManager);
  const cleanupPushHeartbeat = setupPushHeartbeatHandlers(windowManager);
  const pcStats = setupPcStatsHandlers(windowManager);

  profileComposition.registerProfileServices({
    stateDetector,
    notificationManager,
    hookReceiver,
    adminHandover: handoverDelivery,
    chatBroker,
    apiContextSize: sessionId => apiSessionHost.getContextSize(sessionId),
  });
  const hookTrackers = profileComposition.hookTrackers;
  helmControlService.setCompactSnapshot(sessionId => {
    const owner = registry.findSessionOwner(sessionId);
    return owner ? hookTrackers.get(owner.userProfileId)?.snapshot(sessionId, 'quick compact') : undefined;
  });


  // G4: the injection brain, bound to the receiver built above. SILENT for a
  // session without hook events — nothing here runs, so behaviour is exactly
  // as before. The suggester's candidates are built per prompt: skills visible
  // to the session's project (globals included), and that project's
  // live (non-dormant) memories.
  // Pointers only, capped, once per item.
  //
  // G5: the suggester now runs on the boosted scorer above, and feeds the
  // usage store what was actually sent.
  const contextInjector = new ContextInjector({
    getSession: sessionId => registry.findSessionOwner(sessionId)?.sessionManager.getSession(sessionId) ?? null,
    getClaimedPlan: (sessionId) => {
      const owner = registry.findSessionOwner(sessionId);
      const plan = owner?.planManager.claimedPlanFor(sessionId);
      return plan ? {
        humanId: plan.humanId, title: plan.title, status: plan.status, leadSessionId: plan.sessionId,
      } : null;
    },
    getPlanCompletion: (sessionId, planId) => {
      const plan = registry.findSessionOwner(sessionId)?.planManager.getItem(planId);
      return plan?.status === 'done' ? { humanId: plan.humanId, title: plan.title } : null;
    },
    onPlanCompletionNoticeResolved: (sessionId, planId) => {
      const sessionManager = registry.findSessionOwner(sessionId)?.sessionManager;
      const pending = sessionManager?.getSession(sessionId)?.pendingPlanCompletionIds;
      if (!sessionManager || !pending?.includes(planId)) return;
      const remaining = pending.filter(id => id !== planId);
      sessionManager.updateSession(sessionId, {
        pendingPlanCompletionIds: remaining.length ? remaining : undefined,
      });
    },
    getPlanHandovers: (sessionId) => {
      const manager = registry.findSessionOwner(sessionId)?.planManager;
      const plan = manager?.claimedPlanFor(sessionId) ?? manager?.claimedItemFor(sessionId);
      return manager && plan ? manager.getHandovers(plan.id, sessionId) : {};
    },
    getPlanNotes: sessionId => registry.findSessionOwner(sessionId)?.planNotes,
    getFileNotes: sessionId => registry.findSessionOwner(sessionId)?.fileNotes,
    getPlanChat: sessionId => registry.findSessionOwner(sessionId)?.planChatFeed,
    getPoolNotices: sessionId => registry.findSessionOwner(sessionId)?.noteDeadlines.dueFor(sessionId) ?? [],
    getStartablePlans: (dirPath, sessionId) => {
      const owner = sessionId ? registry.findSessionOwner(sessionId) : undefined;
      return owner?.planManager.getStartableForDirectory(dirPath).map((plan) => ({
      humanId: plan.humanId, title: plan.title, status: plan.status,
      })) ?? [];
    },
    getHandover: sessionId => {
      const owner = registry.findSessionOwner(sessionId);
      return owner ? profileComposition.handoverDeliveries.get(owner.userProfileId)?.peek(sessionId) : undefined;
    },
    onHandoverInjected: sessionId => {
      const owner = registry.findSessionOwner(sessionId);
      owner && profileComposition.handoverDeliveries.get(owner.userProfileId)?.markDeliveredByHook(sessionId);
    },
    getManifestos: sessionId => registry.findSessionOwner(sessionId)?.artifactManager.getManifestosForSession(sessionId) ?? [],
    getMission: sessionId => registry.findSessionOwner(sessionId)?.sessionManager.getSession(sessionId)?.mission,
    getTodos: sessionId => registry.findSessionOwner(sessionId)?.todoManager.list(sessionId) ?? [],
    clearReportsTo: sessionId => registry.findSessionOwner(sessionId)?.sessionManager.updateSession(sessionId, { reportsTo: undefined }),
    getRingRequests: sessionId => {
      const owner = registry.findSessionOwner(sessionId);
      return owner ? getRingMemoryRequests(owner.memoryManager.listRecordsForSession(sessionId), RING_ME_PREFIX) : [];
    },
    getOpenTasks: (sessionId) => {
      const owner = registry.findSessionOwner(sessionId);
      const dir = owner?.sessionManager.getSession(sessionId)?.workingDir;
      return dir && owner ? openTaskLines(owner.planManager.getForDirectory(dir)) : [];
    },
    suggest: async (sessionId, prompt, projectId) => {
      const owner = registry.findSessionOwner(sessionId);
      return owner ? await suggestionServices.get(owner.userProfileId)!.suggest(sessionId, prompt, projectId) : null;
    },
    resetSuggestions: sessionId => {
      const owner = registry.findSessionOwner(sessionId);
      owner && suggestionServices.get(owner.userProfileId)?.resetSuggestions(sessionId);
    },
    getProjectIdForDirectory: (dirPath, sessionId) => {
      const owner = sessionId ? registry.findSessionOwner(sessionId) : undefined;
      return owner?.planManager.getProjectIdForDirectory(dirPath) ?? null;
    },
    getReminderMode: (reminder) => configLoader.getReminderDelivery()[reminder],
    getContextLimits: (session) => {
      const owner = registry.getRequiredRuntime(session.userProfileId ?? '1');
      const cli = owner.configLoader.getCliTypeEntry(session.cliType);
      const factory = session.factoryId ? owner.factoryManager.get(session.factoryId) : null;
      return resolveContextLimits(cli, session.contextUsage?.window ?? cli?.contextWindow, factoryContextLimitsFor(factory, session));
    },
    getRoleContext: roleContextOf,
    getSessionTempDir: findSessionTempDir,
    getTrashFolder: () => trashFolder.promptPath(),
    getHookInjectionOverrides: () => configLoader.getHookInjectionOverrides(),
    getDisabledHookInjections: (session) =>
      registry.getRequiredRuntime(session.userProfileId ?? '1').configLoader.getCliTypeEntry(session.cliType)?.disabledHookInjections ?? [],
  });
  recordApiResetContextDelivered = sessionId => contextInjector.recordApiResetContextDelivered(sessionId);
  hookReceiver.setResponder(async event => {
    const owner = event.helmSessionId ? registry.findSessionOwner(event.helmSessionId) : undefined;
    return owner ? await contextInjector.respond(event) : null;
  });
  // A closed session takes its nudger and suggester ledgers with it — a
  // restored session (same id) starts with clean slates.
  registerProfileSessionCleanup(profileComposition, {
    forgetSessionState: (runtime, sessionId) => {
      // Every runtime, including ones created after launch, reports removals through here:
      // a closed session's grid tile must leave with it.
      grid.controller.sessionGone(sessionId);
      contextInjector.forgetSession(sessionId);
      suggestionServices.get(runtime.userProfileId)?.forgetSession(sessionId);
      suggestionUsageByProfile.get(runtime.userProfileId)?.forgetSession(sessionId);
    },
    closeComfyUiSession: sessionId => getComfyUiSessionHost().closeSession(sessionId),
    abortComfyUiSession: sessionId => getComfyUiSessionHost().abortSession(sessionId),
    pruneMobileJournal: sessionId => mobileChatJournal.pruneSession(sessionId),
    removeSessionTemp: sessionId => { void sessionTempCleanup.remove(sessionId); },
  });
  // Dual-path rules delivery (G9): every surface resolves each standing
  // reminder from the same settings + capability — the delivery services
  // decide whether to prepend, the injector decides whether to inject, and
  // 'off' suppresses both. Defaults reproduce today, so nothing changes until
  // the user sets a mode in the CLI Integrations pane.
  const reminderDelivery = createReminderDeliveryFn(
    rulesViaHooks,
    (reminder) => configLoader.getReminderDelivery()[reminder],
  );
  helmControlService.setReminderDelivery(reminderDelivery);
  helmControlService.setEscalation(session => escalationOf(roleContextOf(session)));


  registerSessionWindowRouting(sessionManager, windowManager, grid);
  logger.info('[IPC] All handlers registered');

  // Restore and schedule profile-local timers; the operator watcher remains on the admin profile.
  profileComposition.startScheduledTasks();
  // After start(): the watcher's startup sweep reads the loaded timers.
  createAdminOperatorTaskWatcher(adminRuntime).start();

  const startMcpServer = () => {
    void localhostMcpServer.start({ attempts: MCP_BIND_ATTEMPTS, delayMs: MCP_BIND_RETRY_DELAY_MS }).catch((error) => {
    const isAddrInUse = error && typeof error === 'object' && 'code' in error && error.code === 'EADDRINUSE';
    const port = localhostMcpServer.getAddress()?.port ?? configLoader.getMcpConfig().port;
    if (isAddrInUse) {
      dialog.showErrorBox(
        'MCP Server Failed to Start — Port Already in Use',
        `Helm's MCP server could not start because port ${port} is already in use by another process.\n\n` +
        `The MCP feature allows external AI tools to control Helm. Without it, those tools will not work.\n\n` +
        `To fix this:\n` +
        `1. Close the other application using port ${port}, or\n` +
        `2. Change the MCP port in Helm Settings → MCP Server\n\n` +
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    logger.error(`[MCP] Failed to start localhost MCP server: ${error}`);
    });
  };
  const mcpStartTimer = startupDelayMs > 0
    ? setTimeout(startMcpServer, startupDelayMs)
    : null;
  if (!mcpStartTimer) startMcpServer();

  // Cross-machine fleet (P-0646) is a separate, opt-in listener. Inbound calls
  // pass the InboundCallGate before dispatch under a synthetic proxy identity.
  const peerConfigManager = new PeerConfigManager((peers) => savePeers(peers));
  peerConfigManager.importAll(loadPeers());

  // Shared trust stores connect pairing, transport, and peer management.
  const pinnedCertStore = new PinnedCertStore((pins) => savePeerPins(pins));
  pinnedCertStore.importAll(loadPeerPins());
  const secretStore = new SecretStore((secrets) => savePeerSecrets(secrets));
  secretStore.importAll(loadPeerSecrets());

  // Shared audit log for inbound calls and peer-management views.
  const peerAuditLog = new PeerAuditLog();
  // Remote session access uses the same trust gate and proxy identity.
  const createRemoteServiceForRuntime = (runtime: typeof activeRuntime) => createProfileRemoteService(runtime, {
    pty: ptyManager,
    canSendSessionsToPeer: peerId => peerConfigManager.get(peerId)?.enabled !== false
      && peerConfigManager.isInboundAllowed(peerId),
    cliTypeName: ref => {
      try {
        const config = runtime.configLoader.resolveCliType(ref)?.config;
        return config?.displayName || config?.name || undefined;
      } catch { return undefined; }
    },
  });
  const remoteService = createRemoteServiceForRuntime(adminRuntime);
  helmControlService.setRemoteService(remoteService);
  // Reports this machine's per-peer grant so each peer can show the direction.
  const fleetAccessSync = new FleetAccessSync(peerConfigManager);
  const inboundGate = new InboundCallGate({
    peerConfig: peerConfigManager,
    dispatch: async (method, params, ctx) => {
      const callerPeerId = peerIdFromProxySessionId(ctx.sessionId);
      if (method === FLEET_SESSIONS_METHOD && callerPeerId) {
        remoteService.handleSessionsNotification(callerPeerId, params);
        return { ok: true };
      }
      const remotePeerId = isRemoteMethod(method) ? peerIdFromProxySessionId(ctx.sessionId) : undefined;
      if (remotePeerId) return remoteService.handleCall(remotePeerId, method, params);
      return localhostMcpServer.dispatchForPeer(method, asRecord(params), ctx);
    },
    rateLimiter: createDefaultPeerRateLimiter(),
    audit: peerAuditLog,
    sessionLookup: adminRuntime.sessionManager,
  });

  // FleetController owns live transport and discovery; IPC handlers register
  // once and read its current state through closures.
  const broadcastToRenderers = (channel: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  };
  const { walkthroughManager } = profileComposition;
  const walkthroughIssues: import('../../session/walkthrough-manager.js').IssueDependencies = {
    owner: id => registry.findSessionOwner(id),
    flatten: (frame, ink) => renderFramePng(frame, ink.strokes, ink.color),
  };
  registerWalkthroughWindow(dirname ?? process.cwd(), activeRuntime.configDir, windowManager, sessionManager,
    id => Boolean(registry.findSessionOwner(id)), owner => broadcastToRenderers('walkthrough:windowChanged', owner));
  registerWalkthroughHandlers({
    ipc: ipcMain,
    manager: walkthroughManager,
    ...walkthroughIssues,
    send: (id, text, options) => profileComposition.sendTextToSession(id, text, options),
    hasSession: id => Boolean(registry.findSessionOwner(id)),
  });
  const forwardWalkthrough = (record: Walkthrough) => broadcastToRenderers('walkthrough:changed', record);
  walkthroughManager.on('walkthrough:changed', forwardWalkthrough);

  fleetController = new FleetController({
    getConfig: () => configLoader.getFleetConfig(),
    onCall: (peerId, method, params) => method === FLEET_SESSIONS_METHOD
      ? inboundGate.handleNotification(peerId, method, params)
      : inboundGate.handle(peerId, method, params),
    pinnedCertStore,
    secretStore,
    peerConfigManager,
    setLinkManager: (mgr) => {
      helmControlService.setPeerLinkManager(mgr);
      remoteService.setLinks(mgr);
      profileMcpServiceFactory?.setPeerLinkManager(mgr);
      fleetAccessSync.setLinks(mgr);
    },
    // The machine's own hostname — two Helms both advertising "Helm" is useless
    // in a pick-your-peer list.
    alias: hostname(),
    broadcast: broadcastToRenderers,
  });

  // Pairing IPC delegates to the live controller and is inert while fleet is off.
  const disposePairing = setupPairingHandlers({
    getPairingRuntime: () => fleetController!.currentPairingRuntime(),
  });
  // Peer-management IPC — registered once, reading live isEnabled()/getLinkManager().
  const disposePeerManagement = setupPeerManagementHandlers({
    isEnabled: () => configLoader.getFleetConfig().enabled,
    peerConfigManager,
    pinnedCertStore,
    secretStore,
    audit: peerAuditLog,
    getLinkManager: () => fleetController!.currentLinkManager(),
    attach: (peerId, sessionId) => remoteService.open(peerId, sessionId),
    spawn: (peerId, args) => remoteService.spawn(peerId, args),
    remoteService,
  });
  // Mobile pairing has separate device and secret stores from fleet trust.
  const mobileDeviceStore = new MobileDeviceStore((devices) => saveMobileDevices(devices));
  mobileDeviceStore.importAll(loadMobileDevices());
  profileMcpRouter = new ProfileMcpRouter(profileComposition, mobileDeviceStore);
  const mobileSecretStore = new SecretStore((secrets) => saveMobileSecrets(secrets));
  mobileSecretStore.importAll(loadMobileSecrets());
  // A sandbox presents its own id to phones: a phone keys its pairing on it, and sharing the real
  // desktop's hostname would collide with (or overwrite) that record on a phone paired to both.
  const mobileMachineId = sandbox ? sandboxMobileMachineId(hostname(), sandbox) : hostname();
  // Sandbox phone bridge binds loopback only (an emulator reaches it as 10.0.2.2) unless told otherwise.
  const mobileBindHost = sandbox ? { host: sandbox.mobileHost } : {};
  const mobilePairing = new MobilePairing({
    deviceStore: mobileDeviceStore,
    secretStore: mobileSecretStore,
    machineId: mobileMachineId,
  });
  // The manager owns BLE/LAN transport lifetimes and device presence. BLE loads
  // lazily; LAN settings are hot-applied through the retained transport.
  const mobileLanTransport = new SocketLinkTransport({
    ...configLoader.getMobileLanConfig(),
    ...mobileBindHost,
    logger: (message, error) =>
      error ? logger.warn(`[mobile-lan] ${message}: ${error}`) : logger.info(`[mobile-lan] ${message}`),
  });
  // LAN pairing supports desktops without reachable Bluetooth.
  const pairingLanConfig = () => {
    const lan = configLoader.getMobileLanConfig();
    return { ...lan, port: mobilePairingPort(lan.port) };
  };
  const mobilePairingTransport = new SocketLinkTransport({
    ...pairingLanConfig(),
    ...mobileBindHost,
    pairingOnly: true,
    logger: (message, error) =>
      error ? logger.warn(`[mobile-lan-pairing] ${message}: ${error}`) : logger.info(`[mobile-lan-pairing] ${message}`),
  });
  const mobileLinkManager = new MobileLinkManager({
    // A sandbox never touches the Bluetooth radio: it is the real Helm's, and a second central would
    // fight it for the paired phones. The LAN transports are the only ones it can run.
    createTransports: () => sandbox
      ? [mobileLanTransport, mobilePairingTransport]
      : [new BleLinkClient({
        noble: loadNoble(),
        logger: (message, error) =>
          error ? logger.warn(`${message}: ${error}`) : logger.info(message),
      }), mobileLanTransport, mobilePairingTransport],
    deviceStore: mobileDeviceStore,
    secretStore: mobileSecretStore,
    pairing: mobilePairing,
    machineId: mobileMachineId,
  });
  // BLE radio, LAN port and the machine id are the real Helm's; a sandbox leaves them alone
  // unless --sandbox-mobile asked for its own LAN bridge.
  if (isServiceAllowed('mobile-lan')) {
    void mobileLinkManager.start()
      .catch((err) => logger.error(`[mobile] Failed to start the BLE link manager: ${err}`));
  } else {
    logger.info('[mobile] Sandbox: BLE/LAN phone transports not started');
  }
  // mobile_* tools share the renderer's coordinator for headless pairing.
  helmControlService.setMobileDeps({
    pairing: mobilePairing,
    deviceStore: mobileDeviceStore,
    isOnline: (machineId) => mobileLinkManager.isOnline(machineId),
  });
  // Shared by the advertiser and the settings panel so both show the same address.
  const primaryLanAddress = new PrimaryLanAddressResolver();
  const disposeMobile = setupMobileHandlers({
    deviceStore: mobileDeviceStore,
    getPairing: () => mobilePairing,
    isOnline: (machineId) => mobileLinkManager.isOnline(machineId),
    dropLink: (machineId) => mobileLinkManager.dropLink(machineId),
    links: mobileLinkManager,
    getAppVersion: () => app.getVersion(),
    // Electron net follows release redirects and the system proxy.
    checkApkAsset: async (url) => {
      const response = await net.fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
      return response.ok;
    },
    // Persist before hot-applying settings to the live transports.
    lan: {
      get: () => configLoader.getMobileLanConfig(),
      set: async (config) => {
        configLoader.setMobileLanConfig(config);
        await mobileLanTransport.configure(configLoader.getMobileLanConfig());
        await mobilePairingTransport.configure(pairingLanConfig());
        // Notify connected phones of the new port or disabled LAN state now.
        mobileAddressAdvertiser.advertiseAll();
      },
      boundPort: () => mobileLanTransport.boundPort,
      addresses: (port) => sandbox
        ? sandboxMobileAddresses(sandbox, port, p => primaryLanAddress.addresses(p))
        : primaryLanAddress.addresses(port),
    },
  });
  const remoteServiceForRuntime = (runtime: typeof activeRuntime) => userProfileStore.isAdmin(runtime.userProfileId)
    ? remoteService
    : createRemoteServiceForRuntime(runtime);
  // The bridge is built below, so these reach it only when something happens.
  const mobileFactoryNotifier = new MobileFactoryNotifier(id => mobileChatBridge.sendFactoriesChanged(id));
  const mobileAlertNotifier = new MobileAlertNotifier({
    sendAlert: (sessionId, kind, text) => mobileChatBridge.sendAlert(sessionId, kind, text),
  });
  const mobileArtifactNotifiers = new MobileArtifactNotifiers({
    sendArtifact: (sessionId, artifactId, title) => mobileChatBridge.sendArtifact(sessionId, artifactId, title),
  });
  const mobileUserTaskNotifier = new MobileUserTaskNotifier({
    sendUserTasksChanged: profileId => mobileChatBridge.sendUserTasksChanged(profileId),
  });
  const mobileNotifiers = [mobileFactoryNotifier, mobileAlertNotifier, mobileArtifactNotifiers, mobileUserTaskNotifier];
  const planChatNotifier = new PlanChatNotifier({
    desktop: (profileId, planId) => {
      if (profileId === activeRuntime.userProfileId) broadcastToRenderers('planChat:changed', { planId });
    },
    phones: profileId => { mobileChatBridge.sendPlanChatChanged(profileId); },
    chat: message => chatBroker.send(message),
  });
  for (const runtime of registry.all()) {
    for (const notifier of mobileNotifiers) notifier.add(runtime);
    planChatNotifier.add(runtime);
  }
  const profileDomain = setupProfileRuntimeDomain({
    profileStore: userProfileStore,
    composition: profileComposition,
    runtimeView: activeRuntimeView,
    devices: mobileDeviceStore,
    windowManager,
    incomingWatcher,
    onProfileAdded: id => {
      const runtime = profileComposition.getRequiredRuntime(id);
      writeMissingSessionFiles(runtime.configDir);
      recycleBinPurgeMaintenance.add(runtime);
      for (const notifier of mobileNotifiers) notifier.add(runtime);
      planChatNotifier.add(runtime);
      wireSessionRestart(runtime);
    },
    onProfileRemoved: id => {
      recycleBinPurgeMaintenance.remove(id);
      for (const notifier of mobileNotifiers) notifier.remove(id);
      planChatNotifier.remove(id);
    },
    router: profileMcpRouter,
    baseServices: { userProfileId: adminRuntime.userProfileId, service: helmControlService, uploads: artifactUploadService, remoteService },
    createServices: runtime => createProfileRuntimeMcpServiceSet(runtime, {
      composition: profileComposition,
      restoreRecycleBinEntry,
      ptyManager,
      notificationManager,
      chatBroker,
      messageFlightSink,
      apiContextSizeLookup: sessionId => apiSessionHost.getContextSize(sessionId),
      reminderDelivery,
      tempDir: getTempDir(dirname ?? process.cwd()),
      remoteServiceForRuntime,
      currentPeerLinkManager: () => fleetController?.currentLinkManager() ?? null,
      trashFolder,
      hooksInstalledFor: runtime => createHooksInstalledFn(
        cliTypeId => runtime.configLoader.getCliTypeEntry(cliTypeId),
        hooks => readHookIntegrationStatus(hooks, hookDeps),
      ),
    }),
  });
  profileMcpServiceFactory = profileDomain.serviceFactory;
  const cleanupProfiles = profileDomain.cleanup;
  const broadcastFor = createBroadcastServices({
    runtimeFor: id => profileComposition.getRequiredRuntime(id),
    serviceFor: id => profileMcpServiceFactory.forProfile(id).service,
    ptyManager, journal: mobileChatJournal, chatBroker,
  });
  setupBroadcastHandlers(() => broadcastFor(activeRuntime.userProfileId));
  setupPlanChatHandlers(() => activeRuntime.planChat);
  activeMobileGate = new MobileGate({
    broadcast: {
      preview: id => broadcastFor(id).preview(),
      send: (params, id) => broadcastFor(id).send(params),
    },
    planChat: id => profileComposition.getRequiredRuntime(id).planChat,
    deviceStore: mobileDeviceStore,
    profileExists: id => {
      try { profileMcpRouter.runtimeForProfile(id); return true; } catch { return false; }
    },
    dispatch: async (method, params, ctx) => {
      const result = await localhostMcpServer.dispatchForPeer(method, asRecord(params), ctx);
      // A phone action that changed something is the user working (docs/time-tracking.md).
      const runtime = profileMcpRouter.runtimeForCaller(ctx);
      const target = phoneActivityTarget(method, params, id => runtime.planManager.getItem(id)?.dirPath ?? null, result);
      if (target && 'sessionId' in target) runtime.timeTracker.recordUser(SUBMIT_WEIGHT, target.sessionId);
      else if (target) runtime.timeTracker.recordUserAt(SUBMIT_WEIGHT, whereIsDir(target.dirPath));
      return result;
    },
    rateLimiter: createDefaultMobileRateLimiter(),
    pcStats: pcStats.get,
    sessionLookup: sessionManager,
    sessionLookupForProfile: id => profileComposition.getRequiredRuntime(id).sessionManager,
    restartHelm: (resume, profileId) => profileMcpServiceFactory.forProfile(profileId).service.restartHelm(resume),
    ringAnswered: (sessionId, deviceId) => ringAnsweredForBoundDevice({ sessionId, deviceId, devices: mobileDeviceStore, profiles: userProfileStore, registry, services: profileMcpServiceFactory }),
    timesheet: (params, profileId) => {
      const runtime = profileComposition.getRequiredRuntime(profileId ?? '1');
      return statisticsQuery(runtime.timeTracker, params, runtime.configLoader.getCliTypes(),
        id => runtime.configLoader.getCliTypeLabel(id), runtime.etaTracker,
        factoryStatsSource(runtime.planHistory, runtime.factoryManager));
    },
  });

  // The bridge is the phone chat surface; all inbound tool calls use the gate.
  const mobileChatBridge = new MobileChatBridge({
    walkthrough: {
      manager: walkthroughManager,
      issues: walkthroughIssues,
      snapshot: snapshotWalkthrough,
      image: path => nativeImage.createFromPath(path),
      send: (id, text, options) => profileComposition.sendTextToSession(id, text, options),
    },
    links: mobileLinkManager,
    // A deleted bubble of an API session also leaves the model's history.
    onMessagesDeleted: (sessionId, removed) => apiSessionHost.forgetMessages(
      sessionId,
      removed.map((entry) => ({ text: entry.record.text, fromUser: entry.record.originId !== undefined })),
    ),
    deviceStore: mobileDeviceStore,
    gate: () => getMobileGate(),
    uploads: artifactUploadService,
    uploadsForDevice: deviceId => {
      const profileId = mobileDeviceStore.get(deviceId)?.userProfileId;
      return profileId ? profileMcpServiceFactory.forProfile(profileId).uploads : undefined;
    },
    negotiatedProtocol: (machineId) => mobileLinkManager.negotiatedProtocol(machineId),
    sessionFeeds: () => profileMcpServiceFactory.sessionFeeds(),
    sessionFeedForProfile: profileId => profileMcpServiceFactory.forProfile(profileId).service.sessionChangeFeed,
    profileForSession: sessionId => profileMcpRouter.profileForSession(sessionId),
    sessions: {
      getSession: (sessionId) => {
        const owner = registry.findSessionOwner(sessionId);
        const session = owner?.sessionManager.getSession(sessionId);
        return session
          ? { id: session.id, name: session.name, interactionChannel: session.interactionChannel }
          : null;
      },
      // A phone message moves the conversation off the desktop.
      updateSession: (sessionId, patch) => {
        const owner = registry.findSessionOwner(sessionId);
        return owner?.sessionManager.updateSession(sessionId, patch);
      },
    },
    journal: mobileChatJournal,
  });
  profileDomain.bindMobileChatBridge(mobileChatBridge);
  mobileChatBridge.setChatMessageObserver(sessionId => mobileAlertNotifier.recordChatMessage(sessionId));

  registerComfyUiSessionHost(new ComfyUiSessionHost({
    tempDir: getTempDir(dirname ?? process.cwd()),
    storesForProfile: userProfileId => profileComposition.storesForProfile(userProfileId),
    onAttachmentDeleted: (sessionId, artifactId, attachmentId) =>
      mobileChatBridge.deleteAttachmentMessages(sessionId, artifactId, attachmentId),
    postChat: async (sessionId, text, attachment) => {
      await chatBroker.send({
        sessionId,
        text,
        ...(attachment?.filePath ? { filePath: attachment.filePath } : {}),
        ...(attachment ? { attachment } : {}),
      });
    },
    recordPrompt: (sessionId, text) => mobileChatBridge.recordDesktopTurn(sessionId, text, randomUUID()),
    notifyRequester: async (requesterSessionId, comfySessionId, text) => {
      const senderOwner = registry.findSessionOwner(comfySessionId);
      // No Enter after it: the delivery submits and retries itself, and a bare one could answer an open prompt.
      await profileComposition.sendTextToSession(requesterSessionId, text, {
        senderSessionId: comfySessionId,
        senderSessionName: senderOwner?.sessionManager.getSession(comfySessionId)?.name ?? 'ComfyUI',
        notice: true,
      });
    },
  }));
  mobileChatBridge.start();
  chatBroker.register(mobileChatBridge);
  // Desktop voice uses configured OpenWhispr/Piper tools and shares chat replies.
  setupAdminVoiceSurface({
    adminRuntime,
    ptyManager,
    operatorSessionManager,
    chatBroker,
    mobileChatBridge,
    mobileChatJournal,
    windowManager,
    tempDir: getTempDir(dirname ?? process.cwd()),
  });
  setupChatHandlers({
    history: sessionId => sessionManager.getSession(sessionId)
      ? mobileChatJournal.sessionEntries(sessionId)
      : [],
    deliver: async ({ sessionId, text, filePath }) => {
      const target = sessionManager.getSession(sessionId);
      if (!target) throw new Error(`Session not found: ${sessionId}`);
      if (target.comfyUiTool) {
        if (text.trim() === '/cancel') {
          if (filePath) throw new Error('Remove the attached file before cancelling a ComfyUI generation');
          if (!await getComfyUiSessionHost().cancel(target.id)) throw new Error('No ComfyUI generation is running');
        } else {
          getComfyUiSessionHost().submit(target.id, text, undefined, undefined, undefined, filePath);
        }
        const submittedAt = Date.now();
        sessionManager.updateSession(target.id, {
          lastPromptAt: submittedAt,
          lastUserPromptAt: submittedAt,
          lastUserPromptSource: 'chat',
        });
        return;
      }
      const prompt = filePath ? `${text}\r\n\r\n[Attached file: ${filePath}]` : text;
      await sendDesktopChatToSessionOwner({
        registry,
        serviceForProfile: id => profileMcpServiceFactory.forProfile(id).service,
        sessionId: target.id,
        text: prompt,
      });
    },
    fanOut: async message => { await chatBroker.send(message); },
  });

  // Advertise the default-route address so phones avoid virtual adapters and
  // retain a reachable endpoint when DHCP changes (P-0752).
  const mobileAddressAdvertiser = new MobileAddressAdvertiser({
    links: mobileLinkManager,
    refresh: () => primaryLanAddress.refresh(),
    addresses: () => {
      const boundPort = mobileLanTransport.boundPort;
      // An empty address list tells phones to stop dialing.
      return sandbox
        ? sandboxMobileAddresses(sandbox, boundPort, p => primaryLanAddress.addresses(p))
        : boundPort === null ? [] : primaryLanAddress.addresses(boundPort);
    },
    linkedMachines: () => mobileDeviceStore.list()
      .filter((device) => device.enabled !== false && mobileLinkManager.isOnline(device.machineId))
      .map((device) => device.machineId),
  });
  mobileAddressAdvertiser.start();

  // State changes and notify_user alerts reach phones over the open link.
  notificationManager.setMobileNotifier(mobileAlertNotifier);

  // Apply the persisted config now (starts the stack iff enabled).
  if (isServiceAllowed('fleet')) {
    void fleetController.start()
      .catch((err) => logger.error(`[fleet] Failed to start peer transport: ${err}`));
  } else {
    logger.info('[fleet] Sandbox: peer transport not started');
  }

  // Artifact and attachment-index writes are async: wait for the one in flight, write the rest.
  const drainArtifactStores = async (): Promise<void> => {
    await Promise.allSettled(registry.all().flatMap(runtime => [
      runtime.artifactManager.flushPersist(),
      runtime.artifactAttachmentManager.drain(),
    ]));
  };
  // A compaction snapshot still streaming gets a moment to land before anything is torn down.
  const settleArtifactWork = async (): Promise<void> => {
    const landed = await settleWithin([...hookTrackers.values()].map(tracker => tracker.settled()), SNAPSHOT_SETTLE_MS);
    if (!landed) logger.warn('[IPC] A compaction snapshot was still streaming at quit; it is dropped');
    await drainArtifactStores();
  };

  return {
    cleanup: async () => {
      walkthroughManager.off('walkthrough:changed', forwardWalkthrough);
      // Latch shutdown before PTY cleanup so exits are not treated as closed sessions.
      ptyManager.beginShutdown();
      // Artifact data first, before any disposal below can throw and skip it.
      await settleArtifactWork();
      let terminalsClosed: Promise<void> | undefined;
      try {
        if (mcpStartTimer) clearTimeout(mcpStartTimer);
        cleanupSession();
        cleanupProfiles();
        cancelAllPrompts();
        clearInterval(timeTrackerTimer);
        clearInterval(subagentSweepTimer);
        clearInterval(etaSweepTimer);
        disposeRecycleBinHandlers();
        recycleBinPurgeMaintenance.dispose();
        sessionTempCleanup.dispose();
        setDeliveryObserver(null);
        sweepSubagents();
        cleanupTimeTracking();
        cleanupHandover();
        cleanupPushHeartbeat();
        pcStats.dispose();
        operatorSessionManager.dispose();
        mobileChatBridge.stop();
        chatBroker.unregister(mobileChatBridge.provider);
        profileMcpServiceFactory.dispose();
        for (const notifier of mobileNotifiers) notifier.dispose();
        planChatNotifier.dispose();
        profileComposition.dispose();
        stateDetector.dispose();
        notificationManager.dispose();
        terminalsClosed = ptyManager.killAll();
        for (const runtime of registry.all()) runtime.sessionManager.flushPersist();
        await incomingWatcher.close();
        // Await the socket close so the next instance can bind the fixed port.
        await localhostMcpServer.close();
        disposePairing();
        disposePeerManagement();
        disposeMobile();
        mobileAddressAdvertiser.dispose();
        await mobileLinkManager.stop();
        await fleetController?.stop();
        logger.info('[IPC] Cleanup complete');
      } finally {
        forgetOwnHelmProcess();
        // Whatever the disposals above changed (or failed before reaching), the artifact data still lands.
        await drainArtifactStores();
        // Last, so no save waits for a terminal. An exit reported after the quit crashes Helm (see killAll).
        await terminalsClosed;
      }
    },
    sessionManager,
    ptyManager,
    startMaintenance,
    incomingWatcher,
    windowManager,
    helmControlService,
    runtimeGroupManager,
  };
}
