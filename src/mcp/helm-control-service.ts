import { HelmWalkthroughService } from './services/helm-walkthrough-service.js';
import type { WalkthroughManager } from '../session/walkthrough-manager.js';
import type { SessionEtaInput } from '../session/session-eta.js';
import { memberName } from '../session/member-name.js';
import { artifactKindLabel, type ArtifactKindLabel } from '../session/artifact-kind-label.js';
import { assertBodyReadable } from '../session/artifact-lazy-version.js';
import { expireAfterMs } from '../session/prompt-staleness.js';
import type { ChatTurnUsage } from '../session/chat/chat-bridge.js';
import { EventEmitter } from 'node:events';
import { getPlanCleanupCounts, clearCompletedWithCounts, clearEmptySequences, type PlanCleanupCounts } from '../session/plan-cleanup.js';
import type { ConfigLoader } from '../config/loader.js';
import type { PlanManager } from '../session/plan-manager.js';
import type { SessionManager } from '../session/manager.js';
import type { HelperReport, SessionEta, SessionInfo } from '../types/session.js';
import type { SessionQuotaUsageSnapshot, SessionQuotaWindowSnapshot } from '../session/quota-usage.js';
import { SessionChangeFeed, type SessionFeedCursor } from '../session/session-change-feed.js';
import type { PtyManager } from '../session/pty-manager.js';
import type { TerminalReadMode } from '../session/terminal-output-buffer.js';
import type { PlanFilter, PlanItem, PlanSequence, PlanStatus, SettablePlanStatus, PlanTask, PlanType, PlanSize } from '../types/plan.js';
import { SuggestedPlanService } from '../session/suggested-plan-service.js';
import { nextCheckAt } from '../session/operator-tasks.js';
import type { PlanAttachment, PlanAttachmentTempFile } from '../types/plan-attachment.js';
import type { ReminderDeliveryFn } from '../session/reminder-delivery.js';
import type { Artifact, ArtifactIntent, ArtifactKind } from '../types/artifact.js';
import { PlanAttachmentManager } from '../session/plan-attachment-manager.js';
import type { NotificationManager } from '../session/notification-manager.js';
import { HelmSessionDeliveryService, type HandoverArming } from './services/helm-session-delivery-service.js';
import { HelmSessionService } from './services/helm-session-service.js';
import { HelmPlanService } from './services/helm-plan-service.js';
import { HelmPlanSequenceService, type PlanSequenceMemberFields } from './services/helm-plan-sequence-service.js';
import { HelmPlanAttachmentService } from './services/helm-plan-attachment-service.js';
import { HelmChatService } from './services/helm-chat-service.js';
import { HelmSchedulerService } from './services/helm-scheduler-service.js';
import { attachFactoryWorkerChecks } from '../session/factory-worker-check.js';
import { keepWarmAfterMs } from '../session/keep-warmer.js';
import { HELPER_CHECK_MS, HelperCloser } from '../session/factory-helper-close.js';
import { HUDDLE_LEAD_CHECK_MS } from '../session/huddle-lead-watch.js';
import { unsentInput } from '../session/unsent-input.js';
import { attachIdleSequenceManagerReaper } from '../session/factory-idle-sm.js';
import { resolveWorkingDirectory } from './services/working-dir-gate.js';
import { isMobileSessionId } from '../mobile/mobile-identity.js';
import { isFleetSessionId } from './peer/fleet-session-id.js';
import type { MqttTriggerManager } from '../session/mqtt-trigger-manager.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID, INVESTIGATOR_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID, type RoleManager } from '../session/role-manager.js';
import { sessionCreateRoleBlock } from '../session/role-enforcement.js';
import { canDeliver, type MessagingParty } from '../session/factory-messaging.js';
import { inferCliProvider, isShellCliType } from '../session/hooks/hook-providers.js';
import { isInvestigator, type InvestigateInput } from '../session/factory-investigations.js';
import { huddleRecords } from '../session/plan-huddle.js';
import type { FactoryManager, CreateFactoryParams, UpdateFactoryParams, FactoryKeepWarmChange } from '../session/factory-manager.js';
import { applyKeepWarmChange } from '../session/factory-keep-warm.js';
import { FACTORY_POOL_ROLES, type FactoryContextLimits, type FactoryPoolRole, type FactoryToolPools } from '../types/factory.js';
import type { Factory, FactoryStatus, FactorySummary, HuddleRecord, QuotaAccountView, RoleDefinition, RoleUsage } from '../types/factory.js';
import { quotaCapVerdict } from '../session/quota-cap.js';
import type { TrashFolder } from '../session/trash-folder.js';
import { HelmFactoryService, type CancelInput, type FactoryCancelResult, type FactoryMergeResult, type FactorySyncResult, type FactorySpawnParams, type FactorySpawnResult } from './services/helm-factory-service.js';
import type { HuddleDeclineGround, HuddleRequestInput } from '../session/huddle-requests.js';
import { UNTRUSTED_PAYLOAD_NOTE } from '../session/mqtt-trigger.js';
import type { CreateMqttRuleParams, MqttRule, MqttTopicInfo, UpdateMqttRuleParams } from '../types/mqtt-trigger.js';
import { HelmProjectService } from './services/helm-project-service.js';
import { HelmDirectoryService } from './services/helm-directory-service.js';
import { HelmPeerService } from './services/helm-peer-service.js';
import { HelmMobileService, type MobileDeps } from './services/helm-mobile-service.js';
import { logger } from '../utils/logger.js';
import type { ScheduledTaskManager } from '../session/scheduled-task-manager.js';
import { scheduledSessionIds } from '../session/scheduled-task-indicator.js';
import type { RingRetry } from '../session/ring-retry.js';
import type { CreateScheduledTaskParams, ScheduledTask, UpdateScheduledTaskParams } from '../types/scheduled-task.js';
import type { ApiSessionContextSize, SessionContextSize } from '../session/context-size.js';
import { isValidContextLimits, type ContextLevel, type ContextLimits } from '../session/context-limits.js';
import type { Skill, SkillCreateInput, SkillReview, SkillSummary, SkillUpdateInput } from '../types/skill.js';
import { SkillManager } from '../session/skill-manager.js';
import { SkillAnalyticsManager } from '../session/skill-analytics-manager.js';
import { getSessionInfo } from './guides/session-info-guide.js';
import { buildWalkthroughPresenterGuide } from './guides/walkthrough-presenter-guide.js';
import { buildSessionSendTextGuide } from './guides/session-send-text-guide.js';
import { buildAgentPlanGuide } from './guides/agent-plan-guide.js';
import { buildNotificationGuide } from './guides/notification-guide.js';
import { buildStartupGuide } from './guides/startup-guide.js';
import { buildMemoriseGuide } from './guides/memorise-guide.js';
import { buildRecallGuide } from './guides/recall-guide.js';
import type { ProjectStore } from '../session/project-store.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTempDir } from '../utils/app-paths.js';
import { sanitizeFilename } from '../session/artifact-temp-file.js';
import { createArtifactFromBytes, updateArtifactFromBytes } from '../session/artifact-file-import.js';
import {
  buildArtifactDownload,
  buildArtifactRead,
  type ArtifactDownload,
  type ArtifactDownloadBinary,
  type ArtifactRead,
} from '../session/artifact-download.js';
import type { ArtifactAttachmentManager } from '../session/artifact-attachment-manager.js';
import type { ArtifactAttachment } from '../types/artifact-attachment.js';
import type { DraftManager } from '../session/draft-manager.js';
import { DRAFT_MAX_BYTES, draftBytes, type Draft, type DraftRefusal, type DraftWriteResult } from '../types/draft.js';
import type { CompletedSessionTodo, SessionTodo } from '../types/todo.js';
import type { TodoManager } from '../session/todo-manager.js';
import { HelmMemoryService, type MemoryExportResult, type WrittenMemory } from './services/helm-memory-service.js';
import { HelmUserTaskService } from './services/helm-user-task-service.js';
import type { UserTaskManager } from '../session/user-task-manager.js';
import type { MemoryAttachmentManager } from '../session/memory-attachment-manager.js';
import type { PlanChat } from '../session/plan-chat/plan-chat.js';
import type { NotePool, TakeResult } from '../session/plan-notes/note-pool.js';
import type { CreateMemoryInput, MemoryManager, UpdateMemoryInput } from '../session/memory-manager.js';
import type { RecycleBinManager } from '../session/recycle-bin-manager.js';
import type { CloseReadiness, SequenceRemovalQuestion, SequenceRemovalResult, SequenceRemovalTold } from '../session/factory-close.js';
import type {
  MemoryAttachment,
  MemoryAttachmentTempFile,
  MemoryExportFormat,
  MemoryListOptions,
  MemoryRecord,
  MemorySummary,
  MemoryEdgeType,
  MemorySearchOptions,
  MemorySearchResult,
  MemoryTraversal,
  MemoryView,
} from '../types/memory.js';
import type { RecycleBinRestorer } from '../types/recycle-bin.js';
import {
  HelmRecycleBinService,
  type RecycleBinRestoreInput,
  type RecycleBinSearchOptions,
} from './services/helm-recycle-bin-service.js';

/** What session_create passes on to the spawn: who asked, where it lands, and the role it works as. */
export interface SpawnCliOptions {
  creatorSessionId?: string;
  runtimeGroupId?: string;
  initialPrompt?: string;
  expectsResponse?: boolean;
  roleId?: string;
  factoryId?: string;
  roleEnforcement?: 'partial' | 'none';
}

export { parseSubmitSuffix } from './submit-suffix.js';

/**
 * Ratings are only useful if they discriminate, so the footer explicitly licenses a low score.
 * Left to its own instincts an LLM rates almost everything 4-5, which makes the average noise.
 */
const SKILL_FEEDBACK_FOOTER = [
  '---',
  'Skill applied. Rate it honestly via skill_submit_feedback("{skillId}", stars, summary, improvement?).',
  'Give 1 star if it was useless, wrong, or got in your way; 5 only if it genuinely did the job.',
  'Do not be polite — inflated ratings make every rating worthless.',
  'Put the concrete failure or missing step in `improvement`.',
].join('\n');

/** `session_list` answered as a delta; see HelmControlService.listSessionChanges. */
export interface SessionListChanges {
  /** Identifies the sequence `seq` belongs to; changes when Helm restarts. */
  epoch: string;
  /** The cursor to pass as `since` next time. */
  seq: number;
  /** True when `sessions` is the whole list and the caller must replace, not merge. */
  full: boolean;
  /** The rows that changed — or every row, when `full`. */
  sessions: SessionSummary[];
  /** Ids that went away since the cursor. Always empty when `full`. */
  removed: string[];
}

/** A session's quota as sent to the phone and MCP clients. */
export type SessionQuotaSummary = Omit<SessionQuotaUsageSnapshot, 'fiveHour' | 'weekly'> & {
  fiveHour: SessionQuotaWindowSnapshot | null;
  weekly: SessionQuotaWindowSnapshot | null;
  stale?: true;
};

export interface SessionSummary {
  id: string;
  name: string;
  /** UUID identity — pass it back verbatim; it is not meant to be shown to a human. */
  cliType: string;
  /** Human label for cliType. Use this in anything a person reads. */
  cliTypeName: string;
  workingDir?: string;
  /** Compact current context for mobile rows; omitted when usage is unknown. */
  context?: SessionContextSummary;
  /**
   * Last known subscription quota for the session's account. `stale` marks a
   * reading older than the freshness limit (still the best value known). A
   * window that has reset is null, since its old percent would be wrong; both
   * reset means no quota at all.
   */
  quotaUsage?: SessionQuotaSummary | null;
  /** Current local git branch; omitted for main/master and non-repositories. */
  gitBranch?: string;
  projectId?: string;
  projectPath?: string;
  state?: string;
  cliSessionName?: string;
  currentPlanId?: string;
  windowId?: number;
  /** Epoch MILLISECONDS when the session was first spawned. */
  createdAtEpochMs?: number;
  /** Epoch MILLISECONDS of when the activity dot last left green; reports "now" while currently active. */
  lastActiveAtEpochMs?: number;
  /**
   * Activity-dot level, derived purely from PTY I/O timing (invariant 8).
   * This is what a status dot must be drawn from — `state` is pipeline state and
   * means something else entirely. Exposed for remote surfaces (the paired
   * phone) that cannot see the renderer's own activity mirror.
   */
  activityLevel?: 'active' | 'inactive' | 'idle';
  /** Set while the CLI sits on a startup choice (folder trust, sign-in): someone must answer it. */
  blockedOn?: 'startup-prompt' | 'choice-prompt';
  /** Remote Fleet peer that created this session, when spawned over the peer proxy. */
  createdByPeerId?: string;
  /** Set on a Remote row (`peer_attach`): the peer and ITS session id this row views. */
  remote?: { peerId: string; sessionId: string; machineName?: string };
  /** True when the session refuses all input (docs/session-freeze.md). */
  frozen?: boolean;
  /** Last prompt (epoch ms) — the clock the cache thresholds count from. */
  lastPromptAtEpochMs?: number;
  /** The CLI type's one prompt-cache timer in minutes; 0 = Off. */
  cacheExpireMinutes?: number;
  /** Legacy phone key: mirrors cacheExpireMinutes for phone builds already installed. */
  cacheWarnMinutes?: number;
  /** Set when the timer is Off (legacy phone key): never stale. */
  noPromptCache?: boolean;
  /** True when deliberate session closure is blocked. */
  locked?: boolean;
  /** Keep-warm is on (absent when off). */
  keepWarm?: boolean;
  /** A pending direct scheduled task targets this session (absent when none). */
  scheduled?: boolean;
  /** The session's mission TL;DR, who set it, and when (epoch ms). */
  mission?: { text: string; setBy: 'user' | 'ai'; setAt: number };
  /** The LLM's expected completion time, in epoch milliseconds. */
  eta?: SessionEta;
  /** 'operator' marks the router-only "Helm" session. Voice clients (the
   *  phone's CallTarget) find the operator by this exact string. */
  role?: 'operator';
  /** An API-tool session (Helm-hosted agent loop). */
  apiTool?: boolean;
  comfyUiTool?: boolean;
  comfyUiProfiles?: Array<{ id: string; name: string; kind: 'image' | 'video'; supportsImageSize: boolean; maxReferenceImages: number }>;
  comfyUiImageSizes?: Array<{ id: string; name: string; width: number; height: number }>;
  /** A subagent: the session whose Agent call spawned it. Clients hide these rows. */
  subagentOf?: string;
  /** Subagents this session is waiting on — clients show a 🔥 count. */
  pendingSubagents?: number;
  /** Open and waiting todos, included only when at least one remains. */
  todos?: Array<{ id: string; text: string; waiting: boolean }>;
  /** Software Factory membership (docs/software-factory.md); all absent for a session in no factory. */
  factoryId?: string;
  factoryName?: string;
  /** Absent = adhoc. */
  factoryRoleId?: string;
  /** The member that spawned this one, only when it is in the same factory (else this is a root). */
  parentSessionId?: string;
  roleEnforcement?: 'partial' | 'none';
  /** A manager with a question to the user open. */
  surfaced?: boolean;
  /** The huddle this worker is in, the same record on every worker of it. Absent without one, and from an older Helm. */
  huddle?: HuddleRecord;
}

/** What a session reference resolves to, for callers that need no more than its identity. */
export type SessionLookup = Pick<SessionSummary, 'id' | 'name' | 'remote'>;

export interface SessionContextSummary {
  tokens: number;
  window?: number;
  level?: ContextLevel;
}

/** session_get keeps its detailed context metadata while sharing summary fields. */
export type SessionDetails = Omit<SessionSummary, 'context'> & { context: SessionContextSize };

/** One `tool_list` row: just enough to pick a type. Details come from `tool_get`. */
export interface CliSummary {
  cliType: string;
  name: string;
  kind: 'cli' | 'api' | 'comfyui';
  model?: string;
}

export interface CliDetails extends CliSummary {
  command: string;
  supportsResume: boolean;
}

export interface McpToolSummary {
  name: string;
  title: string;
  description: string;
}

export interface DirectorySummary {
  dirPath: string;
  projectId?: string;
  /** True when this is the owning project's canonical folder. */
  isCanonical?: boolean;
  name: string;
  /**
   * The owning project's name, when this directory belongs to one.
   *
   * Distinct from `name`: an ALTERNATE folder of a project carries its own name
   * (the folder) while sharing the project. A client that shows only `name`
   * cannot tell which project an alternate belongs to — which is exactly what
   * the phone's spawn form needs in order to say "project ▸ folder".
   */
  projectName?: string;
  source: Array<'config' | 'plans' | 'sessions'>;
  planCount: number;
  sessionCount: number;
}

export interface SessionTerminalTailResponse {
  sessionId: string;
  name: string;
  cliType: string;
  cliTypeName: string;
  workingDir?: string;
  returnedLines: number;
  ptyRunning: boolean;
  lastOutputAt?: number;
  raw?: string[];
  stripped?: string[];
  screen?: string[];
  /** With `screen`: the index of the cursor's row in it; absent while the cursor is hidden. */
  cursorRow?: number;
}

export interface SessionInfoResponse {
  your_session_id: string;
  your_working_dir: string;
  /** This session's mission TL;DR, or null when none is set (session_mission_set). */
  your_mission: { text: string; setBy: 'user' | 'ai'; setAt: number } | null;
  /** This session's expected completion time, or null when none is set (session_eta_set). */
  your_eta: SessionEta | null;
  /** The caller's measured model context, when its session is known. */
  context?: SessionContextSize;
  /** The user's folder for what cannot be deleted, and how to use it. Absent when none is set. */
  trash_folder?: string;
  helm_workflow: string;
  chat: string;
  artifact_viewer: string;
  durable_memory: {
    ownership: string;
    durability: string;
    recycle_bin: string;
    graph: string;
    search: string;
    attachments: string;
    tools: string[];
  };
  knowledge_model: {
    plan: string;
    sequence: string;
    memory: string;
  };
}

interface McpSkillSummary {
  id: string;
  name: string;
  /** When this skill should be triggered/applied (the skill's description text). */
  triggerCondition: string;
}

/**
 * Thin facade that delegates all MCP tool operations to domain-focused service classes.
 * The constructor signature and public method names are preserved for backward compatibility.
 */
/**
 * What a draft write tells the LLM. A success omits the text (the caller
 * just sent it); a stale refusal carries it, since that is what must be redone.
 */
export type McpDraftWrite =
  | { ok: true; revision: number; bytes: number; maxBytes: number }
  | { ok: false; reason: DraftRefusal; message: string; revision: number; bytes: number; maxBytes: number; text?: string };

function toMcpDraftWrite(result: DraftWriteResult): McpDraftWrite {
  const { text, revision } = result.draft;
  const size = { revision, bytes: draftBytes(text), maxBytes: DRAFT_MAX_BYTES };
  if (result.ok) return { ok: true, ...size };
  return { ok: false, reason: result.reason, message: result.message, ...size, ...(result.reason === 'stale' ? { text } : {}) };
}

/** Helm's own notices to a session: delivery refuses a message with no sender. */
const HELM_SENDER = { senderSessionId: 'helm', senderSessionName: 'Helm', notice: true } as const;

/** What a factory manager may change in its own factory with factory_update. */
const FM_SETTINGS = new Set(['maxWorkers', 'toolPools', 'uatEvery', 'uatPrompt']);

export class HelmControlService extends EventEmitter {
  // Composed services
  private readonly sessionDelivery: HelmSessionDeliveryService;
  /** Stops the idle sequence manager pass (factory-idle-sm.ts), once started. */
  private stopIdleSmReaper: () => void = () => {};
  private readonly sessionService: HelmSessionService;
  /**
   * What changed in the session list, for `session_list` callers that pass a
   * cursor. The orchestrator attaches it to the session manager and hands the
   * same instance to the phone bridge, which announces its moves.
   */
  readonly sessionChangeFeed = new SessionChangeFeed();
  private readonly planService: HelmPlanService;
  private readonly planSequenceService: HelmPlanSequenceService;
  private readonly planAttachmentService: HelmPlanAttachmentService;
  private readonly chatService: HelmChatService;
  private planChat: Pick<PlanChat, 'reply'> | null = null;
  private phoneRinger: ((sessionId: string, reason: string) => boolean) | null = null;
  private callTransferrer: ((fromSessionId: string, toSessionId: string, line: string) => boolean) | null = null;
  private ringRetry: RingRetry | null = null;
  private restartAllowed = true;
  private notificationManager: NotificationManager | null = null;
  private artifactManager?: import('../session/artifact-manager.js').ArtifactManager;
  private draftManager?: DraftManager;
  private todoManager?: TodoManager;
  private helperCloser?: HelperCloser;
  /** Helpers with a prompt on its way, and the report to put back when none of those prompts arrives. */
  private readonly promptedHelpers = new Map<string, { report?: HelperReport; promptAt?: number; sends: number }>();
  /** Reports that did not arrive, with the one before each. */
  private readonly failedReports = new WeakMap<HelperReport, { before?: HelperReport }>();
  private recycleBinService?: HelmRecycleBinService;
  private artifactAttachmentManager?: ArtifactAttachmentManager;
  private artifactAttachmentDeleted?: (sessionId: string, artifactId: string, attachmentId: string) => void;
  private artifactUploadService?: import('../mobile/mobile-artifact-upload.js').MobileArtifactUploadService;
  private memoryService?: HelmMemoryService;
  private memoryManager: MemoryManager | null = null;
  private notePool: NotePool | null = null;
  private readonly suggestedPlanService: SuggestedPlanService;
  private userTaskService?: HelmUserTaskService;
  private readonly schedulerService: HelmSchedulerService | null;
  private readonly projectService: HelmProjectService | null;
  private readonly directoryService: HelmDirectoryService;
  /** Fleet is OFF by default → no manager until setPeerLinkManager wires one. */
  private peerLinkManager?: import('./peer/peer-link-manager.js').PeerLinkManager | null;
  private remoteService: import('../session/remote/remote-service.js').RemoteService | null = null;
  private readonly peerService: HelmPeerService;
  /** Absent until the BLE stack is built and setMobileDeps wires it. */
  private mobileDeps?: MobileDeps | null;
  private readonly mobileService: HelmMobileService;
  private readonly skillManager: SkillManager;
  private mqttTriggerManager: MqttTriggerManager | null = null;
  private roleManager: RoleManager | null = null;
  private quotaLedger: () => import('../session/quota-ledger.js').QuotaLedger | null = () => null;
  private factoryManager: FactoryManager | null = null;
  private readonly factoryService: HelmFactoryService;
  private trashFolder: TrashFolder | null = null;

  /** Wire the machine's trash folder (docs/trash-folder.md). */
  setTrashFolder(trash: TrashFolder): void {
    this.trashFolder = trash;
  }

  /** How long factory_merge waits for an active child to go idle (tests shorten it). */
  setFactoryMergeIdleWait(ms: number): void {
    this.factoryService.mergeIdleWaitMs = ms;
  }

  /** Sweep what earlier merges left behind in every factory's repository. Call once at start, after the sessions are restored. */
  startFactorySweep(): void {
    this.factoryService.sweepAll();
  }

  /** Settles once the factory's background worktree sweeps have finished. */
  factorySwept(): Promise<void> {
    return this.factoryService.whenSwept();
  }
  private hooksInstalled: ((cliTypeId: string) => Promise<boolean>) | null = null;
  private readonly skillAnalyticsManager: SkillAnalyticsManager;

  constructor(
    private readonly planManager: PlanManager,
    private readonly sessionManager: SessionManager,
    private readonly ptyManager: PtyManager,
    private readonly configLoader: ConfigLoader,
    private readonly attachmentManager: PlanAttachmentManager,
    schedulerManager?: ScheduledTaskManager,
    private readonly projectStore?: ProjectStore,
    skillManager?: SkillManager,
    skillAnalyticsManager?: SkillAnalyticsManager,
  ) {
    super();
    const getSkillsPath = (configLoader as ConfigLoader & { getSkillsPath?: () => string }).getSkillsPath;
    const getSkillAnalyticsPath = (configLoader as ConfigLoader & { getSkillAnalyticsPath?: () => string }).getSkillAnalyticsPath;
    this.skillManager = skillManager ?? new SkillManager(getSkillsPath ? getSkillsPath.call(configLoader) : 'src/config/skills.yaml');
    this.skillAnalyticsManager = skillAnalyticsManager ?? new SkillAnalyticsManager(getSkillAnalyticsPath ? getSkillAnalyticsPath.call(configLoader) : 'src/config/skill-analytics.json');

    // Register built-in system skills (detailed guidance fetched just-in-time via skill_get)
    this.skillManager.registerSystemSkill({
      id: 'sys-walkthrough-presenter',
      name: 'Walkthrough presenter',
      description: 'When asked to UAT an epic, present live or saved checks, walk through a design or explain a bug in Helm.',
      body: buildWalkthroughPresenterGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'walkthrough-presenter',
      source: 'system',
    });
    this.skillManager.registerSystemSkill({
      id: 'sys-session-send-text',
      name: 'Session Send Text Guide',
      description: 'Inter-LLM handoff protocol via session_send_text. Fetch with skill_get(type: "session-send-text").',
      body: buildSessionSendTextGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'session-send-text',
      source: 'system',
    });
    this.skillManager.registerSystemSkill({
      id: 'sys-agent-plan',
      name: 'Agent Plan Guide',
      description: 'Plan management workflow guidance. Fetch with skill_get(type: "agent-plan").',
      body: buildAgentPlanGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'agent-plan',
      source: 'system',
    });
    this.skillManager.registerSystemSkill({
      id: 'sys-notification',
      name: 'Notification Guide',
      description: 'Notification routing guidance. Fetch with skill_get(type: "notification").',
      body: buildNotificationGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'notification',
      source: 'system',
    });
    this.skillManager.registerSystemSkill({
      id: 'sys-startup',
      name: 'Helm Startup Rules',
      description: 'Mandatory Helm workflow rules for AI agents. Fetch with skill_get(type: "startup").',
      body: buildStartupGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'startup',
      source: 'system',
    });
    this.skillManager.registerSystemSkill({
      id: 'sys-memorise',
      name: 'Memorising Guide',
      description: 'How to record durable project memories. Fetch with skill_get(type: "memorising").',
      body: buildMemoriseGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'memorising',
      source: 'system',
    });
    this.skillManager.registerSystemSkill({
      id: 'sys-recall',
      name: 'Recalling Guide',
      description: 'How to retrieve durable project memories before starting work. Fetch with skill_get(type: "recalling").',
      body: buildRecallGuide(),
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'recalling',
      source: 'system',
    });

    this.sessionDelivery = new HelmSessionDeliveryService(sessionManager, ptyManager, configLoader);
    this.sessionDelivery.setChatLine((sessionId, text) => this.chatService.sendChat(sessionId, text));
    this.sessionService = new HelmSessionService(sessionManager, ptyManager, configLoader, planManager, projectStore);
    this.factoryService = new HelmFactoryService({
      sessionManager,
      sessionService: this.sessionService,
      planManager,
      projectStore,
      roles: () => this.roleManager,
      factories: () => this.factoryManager,
      resolveCliTypeId: (ref) => configLoader.resolveCliType(ref)?.id ?? null,
      claimPlan: (sessionId, planId) => this.sessionService.claimSessionPlan(sessionId, planId),
      addQuestion: (sessionId, question) => this.createMemory(sessionId, { kind: 'question', tldr: question, content: question }).id,
      notebook: () => this.memoryManager && this.notePool ? { memory: this.memoryManager, pool: this.notePool } : null,
      hooksInstalled: (cliTypeId) => this.hooksInstalled?.(cliTypeId) ?? Promise.resolve(false),
      sendChat: (sessionId, text) => this.chatService.sendChat(sessionId, text),
      // A null sender is Helm itself: delivery refuses anonymous messages.
      messageSession: (sessionId, from, text) => this.sessionDelivery.sendTextToSession(sessionId, text, from ? { senderSessionId: from.id, senderSessionName: from.name, notice: true } : HELM_SENDER),
      isShellBare: sessionId => ptyManager.isShellBare(sessionId),
      removedSession: sessionId => this.removedSessionRecord(sessionId),
      quotaLedger: () => this.quotaLedger(),
      trash: () => this.trashFolder,
      providerFor: cliTypeId => {
        const entry = configLoader.getCliTypeEntry(cliTypeId);
        // A Helm-hosted tool has no CLI to hook, whatever it is named.
        return entry && !entry.api && !entry.comfyUi ? inferCliProvider(entry) : null;
      },
      listCliTypes: () => configLoader.getCliTypes().flatMap(ref => {
        const id = configLoader.resolveCliType(ref)?.id;
        return id ? [{ id, name: configLoader.getCliTypeLabel(id) }] : [];
      }),
    });
    this.sessionService.setCloseGate(session => this.factoryService.refuseClose(session));
    (sessionManager as { setCloseGuard?: SessionManager['setCloseGuard'] }).setCloseGuard?.(session => this.factoryService.refuseClose(session));
    this.planService = new HelmPlanService(planManager, configLoader, attachmentManager, projectStore);
    this.suggestedPlanService = new SuggestedPlanService(planManager);
    this.planService.setSuggestedPlanService(this.suggestedPlanService);
    this.planSequenceService = new HelmPlanSequenceService(planManager, configLoader, projectStore);
    this.planAttachmentService = new HelmPlanAttachmentService(planManager, attachmentManager);
    this.chatService = new HelmChatService(configLoader, sessionManager);
    const huddles = () => huddleRecords(sessionManager.getAllSessions(), id => planManager.claimedPlanFor(id));
    this.sessionService.setHuddlesLookup(huddles);
    this.sessionChangeFeed.attachHuddles([planManager, sessionManager], huddles);
    if (schedulerManager) {
      this.sessionService.setScheduledSessionLookup(
        sessionId => scheduledSessionIds(schedulerManager.listTasks()).has(sessionId));
      this.sessionChangeFeed.attachScheduler(schedulerManager);
      attachFactoryWorkerChecks(sessionManager, schedulerManager);
    }
    this.schedulerService = schedulerManager
      ? new HelmSchedulerService(schedulerManager, configLoader, projectStore, (sessionId) => {
        const session = sessionManager.getSession(sessionId);
        if (!session) return undefined;
        const cli = configLoader.getCliTypeEntry(session.cliType);
        const context = this.sessionService.getSessionContextSize(sessionId);
        return {
          // Mirrors AutoFreezer: the operator never freezes; a timer that is Off is Infinity.
          freezeAfterMs: session.role === 'operator' ? Infinity : expireAfterMs(cli),
          ...(context?.known ? { contextLevel: context.level } : {}),
        };
      })
      : null;
    this.projectService = projectStore
      ? new HelmProjectService(projectStore, () => this.memoryManager)
      : null;
    this.directoryService = new HelmDirectoryService(configLoader, sessionManager, planManager, projectStore);
    this.peerService = new HelmPeerService(() => this.peerLinkManager ?? undefined);
    this.mobileService = new HelmMobileService(() => this.mobileDeps ?? undefined);
  }

  /** Release runtime-owned feed listeners and pending ring and leftover-directory retries. */
  dispose(): void {
    this.sessionService.unwatchContext();
    this.sessionChangeFeed.dispose();
    this.ringRetry?.dispose();
    this.factoryService.dispose();
    this.stopIdleSmReaper();
  }

  // ---------------------------------------------------------------------------
  // Chat and notification manager injection
  // ---------------------------------------------------------------------------

  setNotificationManager(nm: NotificationManager): void {
    this.notificationManager = nm;
  }

  /** Wire broker fan-out for chat sends. */
  setChatBroker(broker: import('../session/chat/chat-broker.js').ChatBroker | null): void {
    this.chatService.setChatBroker(broker);
  }

  /**
   * Wire the renderer message-flight gate: every enveloped session_send_text
   * broadcasts a flight and holds the paste until the renderer acks (or the
   * timeout releases it). See src/session/message-flight.ts.
   */
  setMessageFlightSink(sink: (flight: import('../session/message-flight.js').SessionMessageFlight) => Promise<void> | void): void {
    this.sessionDelivery.setMessageFlightSink(sink);
  }

  /** Wire the RuntimeGroupManager so session_create can place into runtime groups. */
  setRuntimeGroupManager(manager: import('../session/runtime-group-manager.js').RuntimeGroupManager): void {
    this.sessionService.setRuntimeGroupManager(manager);
  }

  /** Wire the EtaTracker behind session_eta_set / session_eta_clear. */
  setEtaTracker(tracker: import('../session/eta-tracker.js').EtaTracker): void {
    this.sessionService.setEtaTracker(tracker);
  }

  /** Wire the MqttTriggerManager behind the mqtt_rule_* MCP tools. */
  setMqttTriggerManager(manager: MqttTriggerManager): void {
    this.mqttTriggerManager = manager;
  }

  /** Wire the profile's quota ledger: the factory's spawn cap reads the account's reading from it. */
  setQuotaLedger(ledger: () => import('../session/quota-ledger.js').QuotaLedger | null): void {
    this.quotaLedger = ledger;
  }

  /** Wire the RoleManager behind the role_* MCP tools and role-aware spawns. */
  setRoleManager(manager: RoleManager): void {
    this.roleManager = manager;
    this.sessionService.setRoleManager(manager);
  }

  /** Wire the check that a CLI type's hooks are installed; unset means no factory role can start. */
  setHooksInstalled(check: (cliTypeId: string) => Promise<boolean>): void {
    this.hooksInstalled = check;
  }

  /**
   * For session_create with a factory role: how much of the role this CLI type can enforce, as the
   * level to record on the session (undefined = fully enforced). Never refuses: the UI warns instead.
   */
  async roleEnforcementFor(cliType: string, roleId: string | undefined): Promise<{ level: 'partial' | 'none'; warning: string } | undefined> {
    if (!roleId || roleId === ADHOC_ROLE_ID) return undefined;
    const cliTypeId = this.configLoader.resolveCliType(cliType)?.id;
    if (!cliTypeId) return undefined; // the spawn reports the unknown CLI type itself
    return this.factoryService.enforcementToRecord(cliTypeId, this.requireRoles().resolve(roleId), 'session_create');
  }

  /** The replacement process may sit on a CLI that enforces the role differently: re-derive its level without holding the call up. */
  private refreshedEnforcement<T extends { newSessionId?: string }>(result: T): T {
    if (result.newSessionId) {
      void this.refreshRoleEnforcement(result.newSessionId).catch(error => logger.warn(`[Factory] Could not refresh role enforcement: ${error}`));
    }
    return result;
  }

  /** Per CLI type and restricted role: the enforcement level and a one-line reason (factory:enforcement). */
  roleEnforcementTable() {
    return this.factoryService.enforcementTable();
  }

  /** Every subscription account of the profile with its reading and the factory's cap verdict (factory:accounts). */
  quotaAccounts(): QuotaAccountView[] {
    const ledger = this.quotaLedger();
    if (!ledger) return [];
    return ledger.accounts()
      .filter(account => account.cliTypes.length > 0)
      .map(account => ({
        ...(account.provider ? { provider: account.provider } : {}),
        cliTypes: account.cliTypes,
        reading: account.reading,
        cap: quotaCapVerdict(account.reading),
      }));
  }

  /** How many of the profile's sessions run under each role (factory:role-usage). */
  roleUsage(): RoleUsage {
    const usage: RoleUsage = {};
    for (const session of this.sessionManager.getAllSessions()) {
      if (session.factoryRoleId) usage[session.factoryRoleId] = (usage[session.factoryRoleId] ?? 0) + 1;
    }
    return usage;
  }

  /** Re-derive and record a session's role enforcement (after a clone or CLI switch moved it to another CLI). */
  async refreshRoleEnforcement(sessionId: string): Promise<void> {
    const session = this.sessionManager.getSession(sessionId);
    if (!session?.factoryRoleId || session.factoryRoleId === ADHOC_ROLE_ID) return;
    const role = this.roleManager?.get(session.factoryRoleId);
    const cliTypeId = this.configLoader.resolveCliType(session.cliType)?.id;
    if (!role || !cliTypeId) return;
    const recorded = await this.factoryService.enforcementToRecord(cliTypeId, role, `session ${session.name}`);
    this.sessionManager.updateSession(sessionId, { roleEnforcement: recorded?.level });
  }

  /** Wire the FactoryManager behind the factory_* MCP tools. */
  setFactoryManager(manager: FactoryManager): void {
    this.factoryManager = manager;
    manager.on('keep-warm', (change: FactoryKeepWarmChange) => applyKeepWarmChange(this.sessionManager, change));
    this.sessionService.setFactoryLookup(id => manager.get(id));
    this.chatService.setFactoryLookup(id => manager.get(id));
    this.sessionDelivery.setFactoryLookup(id => manager.get(id));
    this.sessionService.setFactoryNameLookup(id => manager.get(id)?.name);
    this.sessionService.setPendingMover((from, to) => { manager.movePending(from, to); });
    // A session that asked the user a question and then closes can never settle it; the factory's one slot would stay taken.
    (this.sessionManager as Partial<EventEmitter>).on?.('session:removed', (event: { sessionId?: string; reason?: string }) => {
      if (event?.sessionId && !event.reason) manager.clearPendingForSession(event.sessionId);
    });
    // The user answered in the asker's terminal or chat and it acted without factory_settle: the floor must not keep a
    // stale question. lastUserPromptAt is stamped only for human-sent prompts (terminal keys, desktop chat, phone),
    // never for what Helm delivers itself (inter-LLM envelopes, scheduler, plan/sequence delivery, initial prompts, nudges).
    (this.sessionManager as Partial<EventEmitter>).on?.('session:updated', (event: { id?: string; lastUserPromptAt?: number }) => {
      if (!event?.id || event.lastUserPromptAt === undefined) return;
      if (manager.settleAnsweredOutside(event.id, event.lastUserPromptAt)) this.sessionManager.updateSession(event.id, { surfaced: false });
    });
  }

  /** Wire the DraftManager behind the session_draft_* MCP tools. */
  setDraftManager(manager: DraftManager): void {
    this.draftManager = manager;
    this.sessionService.setSessionDraftCopier((fromSessionId, toSessionId) => manager.copySession(fromSessionId, toSessionId));
  }

  /** Wire the TodoManager behind the caller-scoped session_todo_* MCP tools. */
  private walkthroughService?: HelmWalkthroughService;

  setWalkthroughManager(manager: WalkthroughManager): void {
    this.walkthroughService = new HelmWalkthroughService(manager, () => ({
      planManager: this.planManager,
      planAttachmentManager: this.attachmentManager,
      artifacts: this.requireArtifactManager(),
      attachments: this.requireArtifactAttachmentManager(),
    }));
  }

  get walkthrough(): HelmWalkthroughService {
    if (!this.walkthroughService) throw new Error('Walkthroughs are unavailable');
    return this.walkthroughService;
  }

  setTodoManager(manager: TodoManager): void {
    if (this.todoManager && this.todoManager !== manager) this.sessionChangeFeed.detachTodos(this.todoManager);
    this.todoManager = manager;
    this.sessionService.setSessionTodosLookup(sessionId => manager.list(sessionId));
    this.sessionService.setSessionTodoCopier((fromSessionId, toSessionId) => manager.copySession(fromSessionId, toSessionId));
    this.sessionChangeFeed.attachTodos(manager);
  }

  /** Wire the profile's User Tasks board behind the user_task_* MCP tools. */
  setUserTaskManager(manager: UserTaskManager): void {
    this.userTaskService = new HelmUserTaskService({
      manager,
      getSession: (id) => {
        const session = this.sessionManager.getSession(id);
        return session ? {
          id: session.id,
          name: session.name,
          cliType: session.cliType,
          workingDir: session.workingDir,
          projectId: session.projectId,
        } : undefined;
      },
      findProjectIdByPath: (dir) => this.projectStore?.findByPath(dir)?.id,
      projectExists: (projectId) => Boolean(this.projectStore?.getById(projectId)),
      getArtifact: (id) => this.artifactManager?.get(id) ?? null,
      getPlan: (id) => this.planManager.getItem(id),
    });
  }

  userTasks(): HelmUserTaskService {
    if (!this.userTaskService) throw new Error('User tasks are not available: UserTaskManager is not configured.');
    return this.userTaskService;
  }

  /** Wire this profile's recycle-bin search and the shared main-process restorer. */
  setRecycleBinService(
    manager: Pick<RecycleBinManager, 'list' | 'peek' | 'empty'>,
    profileId: string,
    restoreEntry: RecycleBinRestorer,
  ): void {
    this.recycleBinService = new HelmRecycleBinService(manager, profileId, restoreEntry);
    this.recycleBin = manager;
  }

  private recycleBin?: Pick<RecycleBinManager, 'list' | 'peek'>;

  /** The newest recycle-bin record of a closed session: where its worktree and branch were, for factory_cleanup. */
  private removedSessionRecord(sessionId: string) {
    const entries = (this.recycleBin?.list() ?? []).filter(entry => entry.sessionId === sessionId);
    const latest = entries.sort((left, right) => right.closedAt - left.closedAt)[0];
    return latest ? {
      sessionId: latest.sessionId, name: latest.name, workingDir: latest.workingDir,
      ...(latest.factoryId ? { factoryId: latest.factoryId } : {}),
      ...(latest.factoryBranch ? { factoryBranch: latest.factoryBranch } : {}),
      ...(latest.factoryLeadBranch ? { factoryLeadBranch: latest.factoryLeadBranch } : {}),
      ...(latest.factoryBaseSha ? { factoryBaseSha: latest.factoryBaseSha } : {}),
      ...(latest.createdBySessionId ? { createdBySessionId: latest.createdBySessionId } : {}),
    } : null;
  }

  searchRecycleBin(options?: RecycleBinSearchOptions): ReturnType<HelmRecycleBinService['search']> {
    if (!this.recycleBinService) throw new Error('Recycle bin is unavailable');
    return this.recycleBinService.search(options);
  }

  emptyRecycleBin(confirm?: string) {
    if (!this.recycleBinService) throw new Error('Recycle bin is unavailable');
    return this.recycleBinService.empty(confirm);
  }

  restoreRecycleBin(input: RecycleBinRestoreInput): ReturnType<HelmRecycleBinService['restore']> {
    if (!this.recycleBinService) throw new Error('Recycle bin is unavailable');
    return this.recycleBinService.restore(input);
  }

  /** Wire the ArtifactManager so the artifact_* MCP tools can produce session reports. */
  setArtifactManager(
    manager: import('../session/artifact-manager.js').ArtifactManager,
    attachmentManager?: ArtifactAttachmentManager,
  ): void {
    this.artifactManager = manager;
    this.artifactAttachmentManager = attachmentManager;
    this.sessionService.setSessionArtifactCopier((fromSessionId, toSessionId) => {
      const copies = manager.copySession(fromSessionId, toSessionId);
      try {
        for (const { from, to } of copies) attachmentManager?.copyForArtifact(from, to);
      } catch (error) {
        for (const { to } of copies) attachmentManager?.deleteForArtifact(to);
        manager.clearSession(toSessionId);
        throw error;
      }
      return () => {
        for (const { to } of copies) attachmentManager?.deleteForArtifact(to);
        manager.clearSession(toSessionId);
      };
    });
  }

  /** Wire chat-journal cleanup after an artifact attachment is permanently deleted. */
  setArtifactAttachmentDeletedHandler(
    handler: ((sessionId: string, artifactId: string, attachmentId: string) => void) | null,
  ): void {
    this.artifactAttachmentDeleted = handler ?? undefined;
  }

  /**
   * Wire the phone-upload reassembler so the session-addressed attachment tools
   * can open and commit upload slots. Separate from the managers above because
   * it is stateful per upload, and only the phone ever speaks to it.
   */
  setArtifactUploadService(service: import('../mobile/mobile-artifact-upload.js').MobileArtifactUploadService): void {
    this.artifactUploadService = service;
  }

  /** Sessions can only answer through it: nothing here writes as the user. */
  setPlanChat(chat: Pick<PlanChat, 'reply'>): void {
    this.planChat = chat;
  }

  replyToPlanMessage(sessionId: string, message: string, messageId?: string): { planId: string; entryId: string } {
    if (!this.planChat) throw new Error('The plan conversation is not available');
    return this.planChat.reply(sessionId, message, messageId);
  }

  /** Wire the durable, authenticated-session-scoped memory MCP facade. */
  setMemoryManager(
    manager: MemoryManager,
    attachmentManager: MemoryAttachmentManager,
    tempRegistry?: import('../session/artifact-temp-registry.js').ArtifactTempRegistry,
    notePool?: NotePool,
  ): void {
    this.memoryManager = manager;
    this.notePool = notePool ?? null;
    this.memoryService = new HelmMemoryService(
      manager,
      attachmentManager,
      tempRegistry,
      notePool,
    );
  }

  getSuggestedPlanService(): SuggestedPlanService {
    return this.suggestedPlanService;
  }

  /**
   * Wire (or CLEAR, with null) the PeerLinkManager so the peer_* fleet tools
   * can reach remote peers. Passing a manager enables the tools; passing null (on a
   * live fleet disable, P-0658) reverts them to 'Fleet is not enabled'.
   */
  setPeerLinkManager(manager: import('./peer/peer-link-manager.js').PeerLinkManager | null): void {
    this.peerLinkManager = manager;
  }

  // ---------------------------------------------------------------------------
  // Fleet — remote peer tool invocation (peer_list / peer_tools / peer_call)
  // ---------------------------------------------------------------------------

  peerList() {
    return this.peerService.list();
  }

  peerTools(peer: string) {
    return this.peerService.tools(peer);
  }

  peerCall(peer: string, tool: string, args: Record<string, unknown>) {
    return this.peerService.call(peer, tool, args);
  }

  /** Wire the Remote service (viewer side of `peer_attach`). */
  setRemoteService(service: import('../session/remote/remote-service.js').RemoteService): void {
    this.remoteService = service;
  }

  peerAttach(peer: string, sessionId: string) {
    if (!this.remoteService) throw new Error('Remote is not available');
    return this.remoteService.open(peer, sessionId);
  }

  peerSpawn(peer: string, args: import('../session/remote/remote-service.js').RemoteSpawnArgs) {
    if (!this.remoteService) throw new Error('Remote is not available');
    return this.remoteService.spawn(peer, args);
  }

  // ---------------------------------------------------------------------------
  // Mobile — phone pairing and per-device grants (mobile_*). LOCAL AI ONLY: every
  // one of these is hard-denied to phones and peers, so a paired device can never
  // pair another or widen its own allow-list.
  // ---------------------------------------------------------------------------

  /**
   * Wire (or CLEAR, with null) the mobile stack so the mobile_* tools can drive
   * pairing. The BLE stack is built long after this service, hence a setter.
   */
  setMobileDeps(deps: MobileDeps | null): void {
    this.mobileDeps = deps;
  }

  mobilePairStart() {
    return this.mobileService.pairStart();
  }

  mobilePairStatus() {
    return this.mobileService.pairStatus();
  }

  mobilePairConfirm(accepted: boolean) {
    return this.mobileService.pairConfirm(accepted);
  }

  mobilePairCancel(reason?: string) {
    return this.mobileService.pairCancel(reason);
  }

  mobileDeviceList() {
    return this.mobileService.deviceList();
  }

  mobileDeviceAllow(deviceId: string, allow: string[]) {
    return this.mobileService.deviceAllow(deviceId, allow);
  }

  // ---------------------------------------------------------------------------
  // Artifacts (AI-authored, session-scoped renderable reports)
  // ---------------------------------------------------------------------------

  private requireArtifactManager(): import('../session/artifact-manager.js').ArtifactManager {
    if (!this.artifactManager) {
      throw new Error('Artifacts are not available: ArtifactManager is not configured.');
    }
    return this.artifactManager;
  }

  createArtifact(sessionId: string, title: string, kind: ArtifactKind, content: string, intent: ArtifactIntent = 'normal'): Artifact {
    return this.requireArtifactManager().create(sessionId, title, kind, content, undefined, undefined, intent);
  }

  createArtifactFromFile(
    sessionId: string,
    filePath: string,
    title?: string,
    contentType?: string,
    intent: ArtifactIntent = 'normal',
  ): ReturnType<typeof createArtifactFromBytes> {
    const input = readArtifactInputFile(filePath, contentType);
    return createArtifactFromBytes(
      this.requireArtifactManager(),
      this.requireArtifactAttachmentManager(),
      sessionId,
      input,
      title,
      'ai',
      true,
      intent,
    );
  }

  /**
   * Resolve an artifact and assert it belongs to the calling session. Artifacts
   * are session-scoped: a session must never read or mutate another session's
   * artifact by id-guessing, so a mismatch surfaces the same "not found" error
   * as a genuinely missing id (no cross-session existence leak).
   */
  private requireOwnedArtifact(callerSessionId: string, id: string): Artifact {
    const artifact = this.requireArtifactManager().get(id);
    if (!artifact || artifact.sessionId !== callerSessionId) {
      throw new Error(`Artifact not found: ${id}`);
    }
    return artifact;
  }

  /**
   * Revise an owned artifact: an optional rename and/or a new content version.
   * A title-only call renames WITHOUT appending a version — versions record
   * body history, and a rename is metadata. The rename is validated before any
   * mutation so a blank title never leaves a half-applied revision behind.
   */
  updateArtifact(callerSessionId: string, id: string, content: string | undefined, title?: string, intent?: ArtifactIntent): Artifact {
    this.requireOwnedArtifact(callerSessionId, id);
    const newTitle = title === undefined ? undefined : title.trim();
    if (newTitle === '') throw new Error('title must not be blank');
    if (content === undefined && newTitle === undefined && intent === undefined) throw new Error('content, title, or intent is required');
    const manager = this.requireArtifactManager();
    if (newTitle !== undefined) manager.rename(id, newTitle);
    if (content !== undefined) manager.update(id, content, intent);
    else if (intent !== undefined) manager.setIntent(id, intent);
    return this.requireOwnedArtifact(callerSessionId, id);
  }

  setArtifactIntent(callerSessionId: string, id: string, intent: ArtifactIntent): Artifact {
    this.requireOwnedArtifact(callerSessionId, id);
    this.requireArtifactManager().setIntent(id, intent);
    return this.requireOwnedArtifact(callerSessionId, id);
  }

  updateArtifactFromFile(
    callerSessionId: string,
    id: string,
    filePath: string,
    contentType?: string,
    intent?: ArtifactIntent,
  ): ReturnType<typeof updateArtifactFromBytes> {
    const artifact = this.requireOwnedArtifact(callerSessionId, id);
    const result = updateArtifactFromBytes(
      this.requireArtifactManager(),
      this.requireArtifactAttachmentManager(),
      artifact,
      readArtifactInputFile(filePath, contentType),
      intent,
    );
    return result;
  }

  showArtifact(callerSessionId: string, id: string): { id: string; revealed: true } {
    this.requireOwnedArtifact(callerSessionId, id);
    if (!this.requireArtifactManager().reveal(id)) {
      throw new Error(`Artifact not found: ${id}`);
    }
    return { id, revealed: true };
  }

  deleteArtifact(callerSessionId: string, id: string): { id: string; deleted: boolean } {
    this.requireOwnedArtifact(callerSessionId, id);
    return { id, deleted: this.requireArtifactManager().delete(id) };
  }

  /**
   * Delete ONE attachment without touching the artifact that holds it.
   *
   * The whole-artifact delete already removes every attachment with it; this is
   * the finer cut a chat file needs — binning one photo out of a thread should
   * not bin the thread's artifact. Same ownership rule as every artifact call:
   * an id belonging to another session answers not-found, and an unknown
   * attachment answers `deleted: false` rather than throwing, so a phone that
   * taps delete twice sees the second tap as "already gone", not an error.
   */
  deleteArtifactAttachment(
    callerSessionId: string,
    artifactId: string,
    attachmentId: string,
  ): { artifactId: string; attachmentId: string; deleted: boolean } {
    const artifact = this.requireOwnedArtifact(callerSessionId, artifactId);
    const deleted = this.requireArtifactAttachmentManager().delete(artifact.id, attachmentId);
    if (deleted) {
      try {
        this.artifactAttachmentDeleted?.(artifact.sessionId, artifact.id, attachmentId);
      } catch (error) {
        logger.warn(`[Artifact] Deleted attachment ${attachmentId}, but chat-history cleanup failed: ${error}`);
      }
    }
    return { artifactId: artifact.id, attachmentId, deleted };
  }

  /**
   * Move 1 of a phone upload: open a slot on an artifact this caller owns.
   *
   * The ownership rule is the one every artifact call makes — a cross-session
   * artifact id answers not-found — and the slot is then bound to the DEVICE
   * that opened it, so only that phone's slices may fill it and only that
   * phone's commit may finish it.
   */
  openArtifactAttachmentUpload(
    callerSessionId: string,
    deviceId: string,
    input: import('../mobile/mobile-artifact-upload.js').ArtifactUploadOpenInput,
  ): import('../mobile/mobile-artifact-upload.js').ArtifactUploadOffer {
    const artifact = this.requireOwnedArtifact(callerSessionId, input.artifactId);
    return this.requireArtifactUploadService().open(deviceId, { ...input, artifactId: artifact.id });
  }

  /**
   * Move 3 of a phone upload: verify the bytes and commit the attachment.
   * Throws unless every declared byte arrived and matched the sha256 the phone
   * declared at open time; the slot is dropped either way, so a retry starts
   * clean. No second ownership check: the slot was opened against an artifact
   * THIS caller already owned, and it is bound to the same device — a proxy
   * identity is stable per device, so the open-time check is the commit-time
   * check.
   */
  commitArtifactAttachmentUpload(
    callerSessionId: string,
    deviceId: string,
    uploadId: string,
  ): { artifactId: string; attachment: ArtifactAttachment } {
    void callerSessionId;
    const attachment = this.requireArtifactUploadService().commit(deviceId, uploadId);
    return { artifactId: attachment.artifactId, attachment };
  }

  /**
   * Move 1 of a phone SHARE: open a slot whose file will be handed to the
   * named session. The session must exist; the slot is bound to the device.
   */
  openShareUpload(
    targetSessionId: string,
    deviceId: string,
    input: Omit<import('../mobile/mobile-artifact-upload.js').ShareUploadOpenInput, 'sessionId'>,
  ): import('../mobile/mobile-artifact-upload.js').ArtifactUploadOffer {
    return this.requireArtifactUploadService().openShare(deviceId, { ...input, sessionId: targetSessionId });
  }

  /** Move 3 of a phone SHARE: verify and write to the inbox. */
  commitShareUpload(deviceId: string, uploadId: string): { receipt: import('../mobile/mobile-artifact-upload.js').ShareReceipt; delivered: boolean } {
    return this.requireArtifactUploadService().commitShare(deviceId, uploadId);
  }

  markShareUploadDelivered(deviceId: string, uploadId: string): void {
    this.requireArtifactUploadService().markShareDelivered(deviceId, uploadId);
  }

  cancelShareUpload(deviceId: string, uploadId: string): import('../mobile/mobile-artifact-upload.js').ShareCancelResult {
    return this.requireArtifactUploadService().cancelShare(deviceId, uploadId);
  }

  private requireArtifactUploadService(): import('../mobile/mobile-artifact-upload.js').MobileArtifactUploadService {
    if (!this.artifactUploadService) {
      throw new Error('Artifact uploads are not available: the upload service is not configured.');
    }
    return this.artifactUploadService;
  }

  /** Summaries of this session's artifacts (no content) so the LLM can see its own. */
  listArtifacts(sessionId: string): Array<{
    id: string;
    title: string;
    kind: ArtifactKind;
    intent: ArtifactIntent;
    label: ArtifactKindLabel;
    versionCount: number;
    createdAt: number;
    updatedAt: number;
    attachments: Array<Pick<ArtifactAttachment, 'id' | 'filename' | 'contentType' | 'sizeBytes' | 'createdAt'>>;
  }> {
    const attachmentManager = this.requireArtifactAttachmentManager();
    return this.requireArtifactManager().getForSession(sessionId).map(a => ({
      id: a.id,
      title: a.title,
      kind: a.kind,
      intent: a.intent ?? 'normal',
      label: artifactKindLabel(a),
      versionCount: a.versions.length,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      attachments: attachmentManager.list(a.id).map(({ id, filename, contentType, sizeBytes, createdAt }) => ({
        id,
        filename,
        ...(contentType ? { contentType } : {}),
        sizeBytes,
        createdAt,
      })),
    }));
  }

  /** Full artifact inline, or a managed temp path when requested. */
  getArtifact(
    callerSessionId: string,
    id: string,
    version?: number,
    options?: { asFile?: boolean; attachmentId?: string },
  ): (Artifact & { requestedVersionContent?: string }) | { artifactId: string; version: number; tempPath: string } | { artifactId: string; attachment: ArtifactAttachment; tempPath: string } {
    const artifact = this.requireOwnedArtifact(callerSessionId, id);
    if (options?.attachmentId) {
      if (options.asFile) throw new Error('attachmentId and asFile cannot be used together');
      return this.copyArtifactAttachmentToTemp(artifact, options.attachmentId);
    }
    if (options?.asFile) {
      const shown = artifact.versions.find(v => v.version === version);
      if (version !== undefined && !shown) throw new Error(`Artifact ${id} has no version ${version}`);
      const selected = shown ?? artifact.versions[artifact.versions.length - 1];
      assertBodyReadable(artifact, selected);
      return {
        artifactId: artifact.id,
        version: selected.version,
        tempPath: this.writeArtifactVersionToTemp(artifact, selected.version, selected.content),
      };
    }
    if (version === undefined) {
      // The whole artifact goes back to the caller. Its newest body is what callers act on, so a blank
      // one is refused; an older one that is gone for good must not lock the artifact out forever
      // (it is still refused when asked for by version).
      assertBodyReadable(artifact, artifact.versions[artifact.versions.length - 1]);
      return artifact;
    }
    const match = artifact.versions.find(v => v.version === version);
    if (!match) throw new Error(`Artifact ${id} has no version ${version}`);
    assertBodyReadable(artifact, match);
    return { ...artifact, requestedVersionContent: match.content };
  }

  /**
   * The file-download envelope for a session-addressed artifact call (a paired
   * phone saving a report). Same ownership rule as every other artifact read:
   * an id belonging to another session answers not-found. The size cap lives in
   * buildArtifactDownload, which throws caller-facing errors.
   */
  downloadArtifact(
    sessionId: string,
    id: string,
    version?: number,
    options?: { attachmentId?: string; offset?: number; length?: number },
  ): ArtifactDownload {
    const binary = this.downloadArtifactBinary(sessionId, id, version, options);
    return {
      filename: binary.filename,
      mimeType: binary.mimeType,
      base64: binary.bytes.toString('base64'),
      size: binary.bytes.byteLength,
      ...(binary.version !== undefined ? { version: binary.version } : {}),
      ...(binary.offset !== undefined ? { offset: binary.offset } : {}),
      ...(binary.total !== undefined ? { total: binary.total } : {}),
      ...(binary.eof !== undefined ? { eof: binary.eof } : {}),
    };
  }

  /**
   * The SAME envelope with the body left raw, for a transport that can carry
   * bytes — the paired phone, whose download replies ride the binary `blob`
   * record instead of a JSON result. Base64 exists to survive JSON, and a link
   * that does not need JSON should not spend a third of its bandwidth on it.
   *
   * This is the ONE reader: `downloadArtifact` is now a base64 view over it, so
   * the ownership check, the slice rules and the size caps cannot drift between
   * the two callers.
   */
  downloadArtifactBinary(
    sessionId: string,
    id: string,
    version?: number,
    options?: { attachmentId?: string; offset?: number; length?: number },
  ): ArtifactDownloadBinary {
    const artifact = this.requireOwnedArtifact(sessionId, id);
    if (options?.attachmentId) {
      if (version !== undefined) throw new Error('attachmentId cannot be combined with version');
      const attachments = this.requireArtifactAttachmentManager();
      const attachment = attachments.get(artifact.id, options.attachmentId);
      if (!attachment) throw new Error(`Attachment not found: ${options.attachmentId}`);
      // Always sliced, even when the caller asked for no window: one path means
      // a 40KiB note and a 4MB photo are fetched by the same loop, and the
      // caller never has to know in advance which one it is holding.
      const { bytes, window, total } = attachments.readSlice(
        artifact.id,
        attachment.id,
        options.offset,
        options.length,
      );
      return {
        filename: attachment.filename,
        mimeType: attachment.contentType ?? 'application/octet-stream',
        bytes,
        offset: window.offset,
        total,
        eof: window.eof,
      };
    }

    // An artifact BODY, not a slice: still capped on its base64 length, because
    // the local MCP contract encodes it and that is the bigger of the two forms.
    const envelope = buildArtifactDownload(artifact, version);
    return {
      filename: envelope.filename,
      mimeType: envelope.mimeType,
      bytes: Buffer.from(envelope.base64, 'base64'),
      ...(envelope.version !== undefined ? { version: envelope.version } : {}),
    };
  }

  /**
   * The inline-read envelope for a session-addressed artifact call: metadata
   * plus ONE version's content — never the whole versions array, which grows
   * without bound and rides the same wire frame budget as a download. Same
   * ownership rule: an id belonging to another session answers not-found.
   */
  readArtifact(sessionId: string, id: string, version?: number): ArtifactRead {
    const artifact = this.requireOwnedArtifact(sessionId, id);
    return buildArtifactRead(artifact, version);
  }

  // ---------------------------------------------------------------------------
  // Memories (durable, authenticated-session-scoped MCP records)
  // ---------------------------------------------------------------------------

  private requireMemoryService(): HelmMemoryService {
    if (!this.memoryService) {
      throw new Error('Memories are not available: MemoryManager is not configured.');
    }
    return this.memoryService;
  }

  /** Summaries only — a list of full bodies runs to tens of KB; memory_get reads one. */
  listMemorySummaries(sessionId: string, options: MemoryListOptions = {}): MemorySummary[] {
    return this.requireMemoryService().listMemorySummaries(sessionId, options);
  }

  countOpenGuesses(planId: string): number {
    return this.requireMemoryService().countOpenGuesses(planId);
  }

  getMemory(sessionId: string, id: string, graphDepth?: number): MemoryTraversal | null {
    return this.requireMemoryService().getMemory(sessionId, id, graphDepth);
  }

  createMemory(sessionId: string, input: CreateMemoryInput): MemoryRecord {
    return this.requireMemoryService().createMemory(sessionId, input);
  }

  createLinkableMemory(sessionId: string, input: CreateMemoryInput): WrittenMemory {
    return this.requireMemoryService().createLinkableMemory(sessionId, input);
  }

  takeNote(sessionId: string, id: string): TakeResult {
    return this.requireMemoryService().takeNote(sessionId, id);
  }

  releaseNote(sessionId: string, id: string, outcome: { tried: string } | { answeredBy: string }): MemoryView {
    return this.requireMemoryService().releaseNote(sessionId, id, outcome);
  }

  setMemoryDormant(sessionId: string, id: string, dormant: boolean): boolean {
    return this.requireMemoryService().setMemoryDormant(sessionId, id, dormant);
  }

  updateMemory(
    sessionId: string,
    id: string,
    updates: UpdateMemoryInput,
    expectedUpdatedAt?: number,
  ): MemoryView | null {
    return this.requireMemoryService().updateMemory(sessionId, id, updates, expectedUpdatedAt);
  }

  deleteMemory(sessionId: string, id: string): boolean {
    return this.requireMemoryService().deleteMemory(sessionId, id);
  }

  searchMemories(sessionId: string, query: string, options?: MemorySearchOptions): MemorySearchResult {
    return this.requireMemoryService().searchMemories(sessionId, query, options);
  }

  graphMemory(sessionId: string, rootId: string, graphDepth?: number): MemoryTraversal | null {
    return this.requireMemoryService().graphMemory(sessionId, rootId, graphDepth);
  }

  exportMemories(sessionId: string, format: MemoryExportFormat, rootId?: string, graphDepth?: number): MemoryExportResult {
    return this.requireMemoryService().exportMemories(sessionId, format, rootId, graphDepth);
  }

  linkMemory(sessionId: string, fromId: string, toId: string, type?: MemoryEdgeType): boolean {
    return this.requireMemoryService().linkMemory(sessionId, fromId, toId, type);
  }

  unlinkMemory(sessionId: string, fromId: string, toId: string): boolean {
    return this.requireMemoryService().unlinkMemory(sessionId, fromId, toId);
  }

  addMemoryAttachment(
    sessionId: string,
    memoryId: string,
    input: { filePath: string; filename: string; contentType?: string },
  ): MemoryAttachment {
    return this.requireMemoryService().addMemoryAttachment(sessionId, memoryId, input);
  }

  listMemoryAttachments(sessionId: string, memoryId: string): MemoryAttachment[] {
    return this.requireMemoryService().listMemoryAttachments(sessionId, memoryId);
  }

  getMemoryAttachment(sessionId: string, memoryId: string, attachmentId: string): MemoryAttachmentTempFile {
    return this.requireMemoryService().getMemoryAttachment(sessionId, memoryId, attachmentId);
  }

  deleteMemoryAttachment(sessionId: string, memoryId: string, attachmentId: string): boolean {
    return this.requireMemoryService().deleteMemoryAttachment(sessionId, memoryId, attachmentId);
  }

  private requireArtifactAttachmentManager(): ArtifactAttachmentManager {
    if (!this.artifactAttachmentManager) {
      throw new Error('Artifacts are not available: ArtifactAttachmentManager is not configured.');
    }
    return this.artifactAttachmentManager;
  }

  private writeArtifactVersionToTemp(artifact: Artifact, version: number, content: string): string {
    const tempDir = getTempDir(dirname(fileURLToPath(import.meta.url)));
    const tempPath = join(tempDir, `helm-mcp-artifact-${randomUUID()}-${sanitizeFilename(artifact.sessionId)}--${sanitizeFilename(artifact.title)}-${version}.${artifact.kind === 'html' ? 'html' : 'md'}`);
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(tempPath, content, 'utf8');
    return tempPath;
  }

  private copyArtifactAttachmentToTemp(artifact: Artifact, attachmentId: string): { artifactId: string; attachment: ArtifactAttachment; tempPath: string } {
    const attachmentManager = this.requireArtifactAttachmentManager();
    const attachment = attachmentManager.get(artifact.id, attachmentId);
    if (!attachment) throw new Error(`Attachment not found: ${attachmentId}`);
    const sourcePath = attachmentManager.getPath(artifact.id, attachmentId);
    const tempDir = getTempDir(dirname(fileURLToPath(import.meta.url)));
    const tempPath = join(tempDir, `helm-mcp-attachment-${randomUUID()}-${sanitizeFilename(attachment.filename)}`);
    mkdirSync(tempDir, { recursive: true });
    copyFileSync(sourcePath, tempPath);
    return { artifactId: artifact.id, attachment, tempPath };
  }

  /** Wire the handover sink used by session_compact's `handover` argument. */
  setCompactSnapshot(snapshot: (sessionId: string) => void): void {
    this.sessionDelivery.setCompactSnapshot(snapshot);
  }

  setHandoverDelivery(handover: HandoverArming): void {
    this.sessionDelivery.setHandoverDelivery(handover);
  }

  /** Wire the G9 reminder-delivery resolver (see HelmSessionDeliveryService). */
  setReminderDelivery(reminderDelivery: ReminderDeliveryFn): void {
    this.sessionDelivery.setReminderDelivery(reminderDelivery);
  }

  /** Wire who a recipient asks, for the PTY-path message rules (see escalationOf). */
  setEscalation(escalation: (session: SessionInfo) => string | null): void {
    this.sessionDelivery.setEscalation(escalation);
  }

  // ---------------------------------------------------------------------------
  // Plan CRUD
  // ---------------------------------------------------------------------------

  listPlans(dirPath: string, filter: PlanFilter = 'active'): PlanItem[] {
    return this.planService.listPlans(dirPath, filter);
  }

  plansSummary(dirPath: string, filter: PlanFilter = 'active') {
    const timers = this.schedulerService?.listTasks() ?? [];
    return this.planService.plansSummary(
      dirPath,
      filter,
      (id) => this.sessionManager.getSession(id)?.name,
      (planId) => nextCheckAt(planId, timers),
    );
  }

  getPlan(id: string, readerSessionId?: string): (ReturnType<PlanManager['getHandovers']> & Omit<PlanItem, 'sequenceId'> & {
    hasAttachments: boolean;
    sequenceId?: string;
    members: { id: string; name?: string; lead: boolean }[];
    memberCount: number;
  }) | null {
    return this.planService.getPlan(id, sessionId => this.sessionManager.getSession(sessionId)?.name, readerSessionId);
  }

  getPlanIdMapping(humanId: string): { uuid: string; humanId: string } {
    return this.planService.getPlanIdMapping(humanId);
  }

  createPlan(
    dirPath: string,
    title: string,
    description: string,
    type?: PlanType,
    status?: 'suggested',
    size?: PlanSize,
  ): { id: string; humanId: string } {
    return this.planService.createPlan(dirPath, title, description, type, status, size);
  }

  acceptSuggestedPlan(id: string): { ok: true } {
    return this.planService.acceptSuggestedPlan(id);
  }

  rejectSuggestedPlan(id: string, rejectionReason?: string): { ok: true; deleted: boolean } {
    return this.planService.rejectSuggestedPlan(id, rejectionReason);
  }

  updatePlan(id: string, updates: { title?: string; description?: string; type?: PlanType | null; size?: PlanSize | null; task?: PlanTask | null }): { ok: true; updatedAt: number } {
    return this.planService.updatePlan(id, updates);
  }

  deletePlan(id: string): boolean {
    return this.planService.deletePlan(id);
  }

  completePlan(id: string, completionNotes?: string, completedBySessionId?: string): PlanItem | null {
    const by = completedBySessionId ? this.sessionManager.getSession(completedBySessionId) : null;
    if (by?.factoryLeadBranch) throw new Error('You joined a huddle, so you do not complete its plan: it completes when the lead\'s branch lands. Report your findings to your parent; it closes your session.');
    if (by && isInvestigator(by)) throw new Error('An investigator does not complete the plan: answer the worker with factory_investigate_answer.');
    return this.planService.completePlan(id, completionNotes, completedBySessionId);
  }

  reopenPlan(id: string): { ok: true } {
    return this.planService.reopenPlan(id);
  }

  setPlanState(
    id: string,
    status: SettablePlanStatus,
    stateInfo?: string,
  ): { ok: true } {
    return this.planService.setPlanState(id, status, stateInfo);
  }

  linkPlans(fromId: string, toId: string): void {
    return this.planService.linkPlans(fromId, toId);
  }

  unlinkPlans(fromId: string, toId: string): void {
    return this.planService.unlinkPlans(fromId, toId);
  }

  exportDirectory(dirPath: string): { dirPath: string; items: PlanItem[]; dependencies: { fromId: string; toId: string }[] } | null {
    return this.planService.exportDirectory(dirPath);
  }

  exportItem(id: string): { item: PlanItem; dependencies: { fromId: string; toId: string }[] } | null {
    return this.planService.exportItem(id);
  }

  // ---------------------------------------------------------------------------
  // Plan sequences
  // ---------------------------------------------------------------------------

  listPlanSequences(input: { dirPath?: string; planRef?: string }): Array<PlanSequence & PlanSequenceMemberFields & { selectedForPlan?: boolean }> {
    return this.planSequenceService.listPlanSequences(input);
  }

  getPlanSequence(id: string): (PlanSequence & PlanSequenceMemberFields) | null {
    return this.planSequenceService.getPlanSequence(id);
  }

  createPlanSequence(input: { dirPath: string; title: string; missionStatement?: string }): { id: string } {
    return this.planSequenceService.createPlanSequence(input);
  }

  updatePlanSequence(
    id: string,
    updates: { title?: string; missionStatement?: string; order?: number; expectedUpdatedAt?: number },
  ): { ok: true; updatedAt: number } {
    return this.planSequenceService.updatePlanSequence(id, updates);
  }


  deletePlanSequence(id: string): boolean {
    return this.planSequenceService.deletePlanSequence(id);
  }

  /** Cleanup counts for a directory — same numbers the desktop cleanup dialog shows. */
  getPlanCleanupCounts(dirPath: string): PlanCleanupCounts {
    return getPlanCleanupCounts(this.planManager, dirPath);
  }

  /** Small `{ archived }` reply on purpose: large MCP replies have broken the phone link. Clears archive (P-2600). */
  clearCompletedPlans(dirPath: string) {
    return clearCompletedWithCounts(this.planManager, dirPath);
  }

  clearEmptySequences(dirPath: string): { archived: number } {
    return { archived: clearEmptySequences(this.planManager, dirPath) };
  }

  assignPlanSequence(planRef: string, sequenceId: string | null): { ok: true } {
    return this.planSequenceService.assignPlanSequence(planRef, sequenceId);
  }

  // ---------------------------------------------------------------------------
  // Plan attachments
  // ---------------------------------------------------------------------------

  listPlanAttachments(planRef: string): PlanAttachment[] {
    return this.planAttachmentService.listPlanAttachments(planRef);
  }

  addPlanAttachment(
    planRef: string,
    input: { filePath: string; contentType?: string; text?: unknown; contentBase64?: unknown },
  ): { id: string } {
    return this.planAttachmentService.addPlanAttachment(planRef, input);
  }

  deletePlanAttachment(planRef: string, attachmentId: string): boolean {
    return this.planAttachmentService.deletePlanAttachment(planRef, attachmentId);
  }

  getPlanAttachment(planRef: string, attachmentId: string): PlanAttachmentTempFile {
    return this.planAttachmentService.getPlanAttachment(planRef, attachmentId);
  }

  // ---------------------------------------------------------------------------
  // CLI listing
  // ---------------------------------------------------------------------------

  listDirectories() {
    return this.directoryService.listDirectories();
  }

  /** The catalogue stays small: directories live in directory_list, details in getCli. */
  listClis(): CliSummary[] {
    return this.configLoader.getCliTypes().map(cliType => this.cliSummary(cliType, this.configLoader.getCliTypeEntry(cliType)!));
  }

  getCli(cliType: string): CliDetails {
    const entry = this.configLoader.getCliTypeEntry(cliType);
    if (!entry) throw new Error(`Unknown cliType: ${cliType}. Call tool_list for the configured types.`);
    return {
      ...this.cliSummary(cliType, entry),
      command: entry.spawnCommand ?? '',
      supportsResume: Boolean(entry.api || entry.spawnCommand || entry.resumeCommand || entry.continueCommand),
    };
  }

  private cliSummary(cliType: string, entry: NonNullable<ReturnType<ConfigLoader['getCliTypeEntry']>>): CliSummary {
    return {
      cliType,
      name: entry.displayName ?? entry.name,
      // Helm-hosted tools have no CLI process; ComfyUI sessions use the local media host.
      kind: entry.api ? 'api' : entry.comfyUi ? 'comfyui' : 'cli',
      ...(entry.api ? { model: entry.api.model } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Project management
  // ---------------------------------------------------------------------------

  createProject(dirPath: string, name?: string) {
    return this.requireProjectService().createProject(dirPath, name);
  }

  renameProject(projectId: string, name: string) {
    return this.requireProjectService().renameProject(projectId, name);
  }

  setProjectMemoryPrivate(projectId: string, memoryPrivate: boolean) {
    return this.requireProjectService().setProjectMemoryPrivate(projectId, memoryPrivate);
  }

  deleteProject(projectId: string) {
    return this.requireProjectService().deleteProject(projectId);
  }

  listProjects() {
    return this.requireProjectService().listProjects();
  }

  listProjectDirs(projectId: string) {
    return this.requireProjectService().listProjectDirs(projectId);
  }

  addProjectDir(projectId: string, dirPath: string) {
    return this.requireProjectService().addProjectDir(projectId, dirPath);
  }

  removeProjectDir(projectId: string, dirPath: string) {
    return this.requireProjectService().removeProjectDir(projectId, dirPath);
  }

  pruneMissingProjectDirs(projectId: string) {
    return this.requireProjectService().pruneMissingProjectDirs(projectId);
  }

  // ---------------------------------------------------------------------------
  // Session lifecycle
  // ---------------------------------------------------------------------------

  listSessions(dirPath?: string, projectId?: string) {
    return this.nameRemoteMachines(this.sessionService.listSessions(dirPath, projectId));
  }

  /**
   * The session list as a DELTA: only the rows that moved after `cursor`, plus
   * the ids that went away. A cursor the feed cannot honour is answered with
   * the whole list and `full: true`, which tells the caller to replace rather
   * than merge. See SessionChangeFeed.
   */
  listSessionChanges(
    cursor: SessionFeedCursor | null,
    dirPath?: string,
    projectId?: string,
  ): SessionListChanges {
    const feed = this.sessionChangeFeed;
    const delta = feed.since(cursor);
    const sessions = this.listSessions(dirPath, projectId);
    if (delta.full) return { epoch: feed.epoch, seq: feed.seq, full: true, sessions, removed: [] };
    const changed = new Set(delta.changed);
    return {
      epoch: feed.epoch,
      seq: feed.seq,
      full: false,
      sessions: sessions.filter((session) => changed.has(session.id)),
      removed: delta.removed,
    };
  }

  /**
   * Stamp each Remote row with its owner machine's name, so remote surfaces
   * (the phone) can group rows by machine without their own peer registry.
   */
  private nameRemoteMachines(sessions: SessionSummary[]): SessionSummary[] {
    if (!sessions.some((s) => s.remote)) return sessions;
    const aliases = new Map((this.peerLinkManager?.list() ?? []).map((p) => [p.id, p.alias]));
    return sessions.map((s) => s.remote
      ? { ...s, remote: { ...s.remote, machineName: aliases.get(s.remote.peerId) ?? s.remote.peerId } }
      : s);
  }

  getSession(sessionRef: string) {
    return this.sessionService.getSession(sessionRef);
  }

  /** `getSession` without the row: resolves a reference to its id and remote link without reading anything. */
  lookupSession(sessionRef: string): SessionLookup | null {
    return this.sessionService.lookupSession(sessionRef);
  }

  /** Ask idle sequence managers to close (factory-idle-sm.ts), close finished helpers (factory-helper-close.ts) and watch the leads of huddles (huddle-lead-watch.ts). ProfileMcpServiceFactory starts it for every profile. */
  startIdleSequenceManagerReaper(): void {
    this.stopIdleSmReaper();
    const stopManagers = attachIdleSequenceManagerReaper({
      sessions: () => this.sessionManager.getAllSessions(),
      notify: (sessionId, text) => this.sessionDelivery.sendTextToSession(sessionId, text, HELM_SENDER),
      now: Date.now,
    });
    const closer = this.helperCloser = new HelperCloser({
      sessions: () => this.sessionManager.getAllSessions(),
      getSession: id => this.sessionManager.getSession(id),
      updateSession: (id, patch) => this.sessionManager.updateSession(id, patch),
      hasWaitingTodo: id => this.todoManager?.list(id).some(todo => todo.status === 'waiting') ?? false,
      hasUnsentInput: id => unsentInput.has(id),
      readScreen: id => this.ptyManager.getTerminalViewport(id),
      cacheLimitMs: session => keepWarmAfterMs(this.configLoader.getCliTypeEntry(session.cliType)),
      close: id => { this.sessionService.hardCloseSession(id); },
      tellManager: async (helper, text) => {
        if (!helper.reportsTo || !this.sessionManager.hasSession(helper.reportsTo)) return false;
        await this.sessionDelivery.sendTextToSession(helper.reportsTo, text, { senderSessionId: helper.id, senderSessionName: helper.name, notice: true });
        return true;
      },
      now: () => Date.now(),
    });
    const helpers = setInterval(() => void closer.check(), HELPER_CHECK_MS);
    helpers.unref?.();
    const leads = setInterval(() => void this.huddleLeadsChecked(), HUDDLE_LEAD_CHECK_MS);
    leads.unref?.();
    this.stopIdleSmReaper = () => { stopManagers(); clearInterval(helpers); clearInterval(leads); };
  }

  /** Why Helm may not kill and resume this wedged session, or null. A factory member's manager hears it. */
  refuseRestart(sessionId: string): string | null {
    const session = this.sessionManager.getSession(sessionId);
    return session ? this.factoryService.refuseRestart(session) : null;
  }

  /** One look at the leads of huddles, or the one that is running. */
  huddleLeadsChecked(): Promise<void> {
    return this.factoryService.leadWatch.check();
  }

  /** Settles when the running look at the factory helpers is done (tests). */
  helpersChecked(): Promise<void> {
    return this.helperCloser?.check() ?? Promise.resolve();
  }

  /**
   * A prompt for a helper is new work: what it reported before no longer says it is done. Withdrawn before the
   * send, so that Helm cannot close it meanwhile; put back when the send fails and nothing newer came.
   */
  private async promptHelper<T>(session: SessionInfo | null, send: () => Promise<T>): Promise<T> {
    if (!session?.helperForFactoryId) return send();
    const { id } = session;
    const prompted = this.promptedHelpers.get(id) ?? { promptAt: session.lastPromptAt, sends: 0 };
    prompted.report = session.helperReport ?? prompted.report;
    prompted.sends++;
    this.promptedHelpers.set(id, prompted);
    if (session.helperReport) this.sessionManager.updateSession(id, { helperReport: undefined });
    try {
      const sent = await send();
      prompted.report = undefined;
      return sent;
    } finally {
      if (--prompted.sends === 0) {
        this.promptedHelpers.delete(id);
        const report = this.arrivedReport(prompted.report);
        const now = this.sessionManager.getSession(id);
        if (report && now && !now.helperReport && now.lastPromptAt === prompted.promptAt) this.sessionManager.updateSession(id, { helperReport: report });
      }
    }
  }

  /** A helper's message to its manager. Noted before the send, so that a prompt reaching the helper meanwhile still withdraws it. */
  private async reportToManager<T>(helper: SessionInfo, awaitingReply: boolean, send: () => Promise<T>): Promise<T> {
    const before = helper.helperReport;
    const report: HelperReport = { at: Date.now(), awaitingReply };
    // A report is work, also from a CLI without prompt or tool hooks.
    this.sessionManager.updateSession(helper.id, { helperReport: report, resumedIdle: undefined });
    try {
      return await send();
    } catch (error) {
      this.failedReports.set(report, { before });
      if (this.sessionManager.getSession(helper.id)?.helperReport === report) this.sessionManager.updateSession(helper.id, { helperReport: this.arrivedReport(before) });
      throw error;
    }
  }

  /** This report, or the last one before it that did not fail: two sends can overlap. */
  private arrivedReport(report: HelperReport | undefined): HelperReport | undefined {
    let arrived = report;
    while (arrived && this.failedReports.has(arrived)) arrived = this.failedReports.get(arrived)!.before;
    return arrived;
  }

  /** Re-send a row in the change feed when a background transcript read changes its context. */
  watchSessionContext(): void {
    this.sessionService.watchContext((sessionId) => this.sessionChangeFeed.touch(sessionId));
  }

  setApiContextSizeLookup(lookup: (sessionId: string) => ApiSessionContextSize): void {
    this.sessionService.setApiContextSizeLookup(lookup);
  }

  /**
   * session_create and the desktop New session dialog (session:create-with-role): spawn, recording how
   * much of the role the CLI enforces. A weakly enforced role still starts and says so as roleWarning.
   */
  async createSession(
    callerSessionId: string | undefined,
    params: { cliType: string; dirPath: string; name?: string } & Omit<SpawnCliOptions, 'creatorSessionId' | 'roleEnforcement'>,
  ): Promise<ReturnType<HelmControlService['spawnCli']> & { roleWarning?: string }> {
    const { cliType, dirPath, name, ...opts } = params;
    const weakRole = opts.roleId !== undefined ? await this.roleEnforcementFor(cliType, opts.roleId) : undefined;
    const created = this.spawnCli(cliType, dirPath, name, {
      ...(callerSessionId ? { creatorSessionId: callerSessionId } : {}),
      ...opts,
      ...(weakRole ? { roleEnforcement: weakRole.level } : {}),
    });
    return weakRole ? { ...created, roleWarning: weakRole.warning } : created;
  }

  spawnCli(cliType: string, dirPath: string, name: string | undefined, opts: SpawnCliOptions = {}) {
    this.requireCallerMaySpawn(opts.creatorSessionId, { ...opts, cliType });
    if (opts.factoryId) {
      const factory = this.requireFactories().mustGet(opts.factoryId);
      if (!opts.roleId || opts.roleId === ADHOC_ROLE_ID) throw new Error('factoryId needs a factory role (roleId), e.g. "factory-manager"');
      // A member is named after its work, never its role (the badge shows that): a manager after its factory.
      if (name?.trim() || opts.roleId === FACTORY_MANAGER_ROLE_ID) {
        name = memberName(this.requireRoles().resolve(opts.roleId), name, opts.roleId === FACTORY_MANAGER_ROLE_ID ? factory.name : '');
      }
    }
    const block = opts.roleId && opts.roleId !== ADHOC_ROLE_ID ? sessionCreateRoleBlock(this.requireRoles().resolve(opts.roleId)) : null;
    if (block) throw new Error(block.error);
    const created = this.sessionService.spawnCli(cliType, dirPath, name, opts);
    return {
      ...created,
      verifyHint: 'Use session_read_terminal after ~5s; resolve any trust/permission prompt and confirm the CLI is ready.',
    };
  }

  /**
   * session_create makes ordinary sessions. Factory roles and factory membership come only from
   * factory_spawn (a worktree, a parent and the chain of command come with it) or from the user
   * (desktop or phone: no caller session), so a session can never mint an unconfined or foreign
   * member. A factory role also creates nothing through session_create, whatever its canSpawn.
   */
  private requireCallerMaySpawn(callerSessionId: string | undefined, opts: { roleId?: string; factoryId?: string; cliType?: string } = {}): void {
    if (!callerSessionId || isMobileSessionId(callerSessionId)) return;
    if (this.mayStartMissingManager(callerSessionId, opts)) return;
    if ((opts.roleId && opts.roleId !== ADHOC_ROLE_ID) || opts.factoryId) {
      throw new Error('session_create cannot spawn factory roles or place a session in a factory: a factory manager or sequence manager uses factory_spawn; the user starts a factory manager from the app.');
    }
    const roleId = this.sessionManager.getSession(callerSessionId)?.factoryRoleId;
    // Any member may open a shell (no LLM): it is a tool, not a team member (the user's call).
    if (roleId && roleId !== ADHOC_ROLE_ID && !(opts.cliType && isShellCliType(opts.cliType, this.configLoader.getCliTypeEntry(opts.cliType)))) {
      throw new Error(`Your role "${roleId}" creates team members with factory_spawn (a role that cannot spawn: ask the session that spawned you); session_create is not available to it.`);
    }
  }

  /**
   * The one factory role a session may start with session_create: the factory manager of a factory
   * that has none running, by a session outside every factory (factory_add_sequence's rule). It is
   * the root, so no worktree or chain of command is skipped; a second manager is still refused.
   */
  private mayStartMissingManager(callerSessionId: string, opts: { roleId?: string; factoryId?: string }): boolean {
    if (opts.roleId !== FACTORY_MANAGER_ROLE_ID || !opts.factoryId) return false;
    if (this.sessionManager.getSession(callerSessionId)?.factoryId) return false;
    if (!this.factoryManager?.get(opts.factoryId)) return false;
    return !this.sessionManager.getAllSessions().some(s => s.factoryId === opts.factoryId && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
  }

  /** The party a send, schedule or rule acts as: null for the user (no session, a phone), else the calling session. */
  private partyFor(callerSessionId: string | undefined): MessagingParty | null {
    if (!callerSessionId || isMobileSessionId(callerSessionId)) return null;
    return this.sessionManager.getSession(callerSessionId) ?? { id: callerSessionId, name: callerSessionId };
  }

  /** The profile this service serves (its session table's), or undefined when none is configured. */
  private profileId(): string | undefined {
    return (this.sessionManager as Partial<SessionManager>).getUserProfileId?.();
  }

  private factoryNameOf = (id: string): string => this.factoryManager?.get(id)?.name ?? id;

  /**
   * Resolve a send target ONCE (an id first, then a unique name) and apply the factory messaging
   * boundary to the session that resolved to. The caller delivers to the id returned here, so the
   * session checked is the session reached. A Fleet address or a remote row is outside every
   * factory. Null when nothing local matches: the delivery then reports its own "not found".
   */
  resolveDeliveryTarget(senderSessionId: string | undefined, targetRef: string, options: { message?: boolean } = {}): SessionInfo | null {
    const party = this.partyFor(senderSessionId);
    const profile = this.profileId();
    // A session row that names no profile belongs to this service's.
    const sender = party && !party.userProfileId && profile ? { ...party, userProfileId: profile } : party;
    if (isFleetSessionId(targetRef)) {
      this.assertVerdict(canDeliver(sender, { id: targetRef, name: targetRef }, this.factoryNameOf), sender, { id: targetRef, name: targetRef });
      return null;
    }
    const target = this.sessionManager.getSession(targetRef) ?? this.uniqueSessionByName(targetRef);
    if (!target) return null;
    // This service is one profile's: a row that says it belongs to another profile is never reachable, whoever asks.
    const targetParty = isShellCliType(target.cliType, this.configLoader.getCliTypeEntry(target.cliType)) ? { ...target, shell: true } : target;
    this.assertVerdict(canDeliver(sender, targetParty, this.factoryNameOf, this.profileId(), options), sender, target);
    return target;
  }

  /** The role and factory of a local session making an MCP call, for the factory tool gate; null for a phone, a peer proxy or an unknown id. */
  factoryCallerOf(sessionId: string): { roleId?: string; factoryId?: string; workingDir?: string } | null {
    const session = this.sessionManager?.getSession?.(sessionId);
    return session ? { ...(session.factoryRoleId ? { roleId: session.factoryRoleId } : {}), ...(session.factoryId ? { factoryId: session.factoryId } : {}), ...(session.workingDir ? { workingDir: session.workingDir } : {}) } : null;
  }

  /** The messaging boundary for one send (docs/software-factory.md); see resolveDeliveryTarget. `message` opens the outside<->factory-manager door. */
  assertMayDeliver(senderSessionId: string | undefined, targetRef: string, options: { message?: boolean } = {}): void {
    this.resolveDeliveryTarget(senderSessionId, targetRef, options);
  }

  private uniqueSessionByName(name: string): SessionInfo | null {
    const matches = this.sessionManager.getAllSessions().filter(session => session.name === name);
    if (matches.length > 1) throw new Error(`Multiple sessions found with name: ${name}. Use sessionId instead.`);
    return matches[0] ?? null;
  }

  /**
   * A refused send is an error back to the sender, never a silent drop, and it leaves a trace in the log
   * and on the floor's event log of the factory it touched (the sender's, else the target's).
   */
  private assertVerdict(verdict: ReturnType<typeof canDeliver>, sender: MessagingParty | null, target: MessagingParty): void {
    if (!verdict.allowed) {
      logger.warn(`[Factory] Send refused by the messaging boundary: ${verdict.reason}`);
      const factoryId = sender?.factoryId ?? target.factoryId;
      if (factoryId && this.factoryManager?.get(factoryId)) {
        this.factoryManager.recordEvent(factoryId, {
          at: Date.now(), kind: 'sealBlock', text: `Send ${sender?.name ?? 'the user'} → ${target.name} refused by the seal`,
          detail: verdict.reason, ...(sender ? { sessionId: sender.id } : {}),
        });
      }
      throw new Error(verdict.reason);
    }
  }

  private isFactoryMember(session: SessionInfo | undefined | null): boolean {
    return Boolean(session && (session.factoryId || (session.factoryRoleId && session.factoryRoleId !== ADHOC_ROLE_ID)));
  }

  /**
   * Clone and CLI switch copy a session's role, branch and place onto a new process, and a clone
   * is a second member the parent never spawned. Only the user does that to a factory member, and
   * a member never does it to anything.
   */
  private requireUserForFactoryCopy(callerSessionId: string | undefined, sessionRef: string, tool: string): void {
    const caller = this.partyFor(callerSessionId);
    if (!caller) return;
    const target = this.sessionManager.getSession(sessionRef) ?? this.uniqueSessionByName(sessionRef);
    const callerSession = this.sessionManager.getSession(caller.id);
    if (this.isFactoryMember(target) || this.isFactoryMember(callerSession)) {
      throw new Error(`${tool} on a factory member, or by one, is done by the user: it would copy a role and its confinement onto another process. A factory member is created with factory_spawn.`);
    }
  }

  /**
   * A name is how sessions address each other, and a member's is part of the boundary: only the
   * user or the member itself renames a factory member.
   */
  private requireMayRename(callerSessionId: string | undefined, sessionRef: string): void {
    if (!this.partyFor(callerSessionId)) return;
    const target = this.sessionManager.getSession(sessionRef) ?? this.uniqueSessionByName(sessionRef);
    if (this.isFactoryMember(target) && target!.id !== callerSessionId) {
      throw new Error(`"${target!.name}" is a factory member: only the user, or the member itself, renames it.`);
    }
  }

  /**
   * A scheduled task or MQTT rule a SESSION creates delivers as that session, not as the user: a
   * direct target must pass the same messaging boundary as a send, and a member may not make a
   * delivery that spawns a session (it would be unconfined and outside the factory) or respawns.
   */
  private requireDeliveryAllowed(callerSessionId: string | undefined, delivery: { spawns: boolean; targetSessionId?: string }): void {
    const caller = this.partyFor(callerSessionId);
    if (!caller) return;
    if (delivery.spawns) {
      if (this.isFactoryMember(this.sessionManager.getSession(caller.id))) {
        throw new Error('A factory member cannot schedule or trigger a delivery that spawns a session: the spawned session would be unconfined and outside the factory. Ask your superior, or target an existing session of your factory.');
      }
      return;
    }
    if (delivery.targetSessionId) this.resolveDeliveryTarget(caller.id, delivery.targetSessionId);
  }

  /**
   * Attach an ad hoc session to a factory so the user can talk to its managers from a
   * normal session: factoryId only. It keeps full write access, gets no worktree and no
   * close gate, and cannot spawn factory roles. `callerSessionId` is absent for the
   * desktop UI; a session holding a factory role may not attach, and nothing attaches itself.
   */
  factoryAttach(callerSessionId: string | undefined, sessionRef: string, factoryId: string): { ok: true; sessionId: string; factoryId: string } {
    const factory = this.requireFactories().mustGet(factoryId);
    const session = this.sessionManager.getSession(sessionRef)
      ?? this.sessionManager.getAllSessions().find(s => s.name === sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    if (session.factoryId) throw new Error(`"${session.name}" already belongs to a factory`);
    if (session.factoryRoleId && session.factoryRoleId !== ADHOC_ROLE_ID) throw new Error(`"${session.name}" works under the role ${session.factoryRoleId}; only an ad hoc session can be attached`);
    this.requireNoFactoryRole(callerSessionId, 'factory_attach');
    // Nothing joins a factory by itself: the seal is only opened by the user, or by a session that is not part of one.
    if (callerSessionId && callerSessionId === session.id) throw new Error('A session cannot attach itself to a factory');
    this.sessionManager.updateSession(session.id, { factoryId: factory.id });
    return { ok: true, sessionId: session.id, factoryId: factory.id };
  }

  /**
   * Roles and factories are the confinement itself: a session working under a factory role must
   * not be able to edit them (a worker could otherwise give itself write:any). Only the user, a
   * session outside any factory or an attached ad hoc one may.
   */
  private requireNoFactoryRole(callerSessionId: string | undefined, tool: string): void {
    const caller = callerSessionId ? this.sessionManager.getSession(callerSessionId) : undefined;
    const roleId = caller?.factoryRoleId;
    if (roleId && roleId !== ADHOC_ROLE_ID) throw new Error(`${tool} is not available under the factory role "${roleId}": roles and factories are changed by the user.`);
    // An ad hoc session attached to a factory has no role but is inside the seal, and a role or a factory setting is the confinement.
    if (caller?.factoryId && (tool === 'role_set' || tool === 'factory_update' || tool === 'factory_set_paused')) {
      throw new Error(`${tool} is not available to a session that belongs to a factory (an attached ad hoc session included): roles and factories are changed by the user.`);
    }
  }

  listRoles(): RoleDefinition[] {
    return this.requireRoles().list();
  }

  getRole(id: string): RoleDefinition {
    const role = this.requireRoles().get(id);
    if (!role) throw new Error(`Role not found: ${id}`);
    return role;
  }

  setRole(callerSessionId: string | undefined, input: Partial<RoleDefinition> & { id: string }): RoleDefinition {
    this.requireNoFactoryRole(callerSessionId, 'role_set');
    return this.requireRoles().set(input);
  }

  listFactories(projectId?: string): Factory[] {
    return this.requireFactories().list(projectId);
  }

  getFactory(id: string): Factory {
    return this.requireFactories().mustGet(id);
  }

  createFactory(callerSessionId: string | undefined, params: CreateFactoryParams): Factory {
    this.requireNoFactoryRole(callerSessionId, 'factory_create');
    return this.requireFactories().create({
      ...params, ...(params.contextLimits ? { contextLimits: this.patchedContextLimits({}, params.contextLimits) } : {}),
    });
  }

  updateFactory(callerSessionId: string | undefined, id: string, update: UpdateFactoryParams): Factory {
    const caller = callerSessionId ? this.sessionManager.getSession(callerSessionId) : undefined;
    const fields = Object.keys(update);
    const ownSettings = caller?.factoryRoleId === FACTORY_MANAGER_ROLE_ID && caller.factoryId === id
      && fields.length > 0 && fields.every(field => FM_SETTINGS.has(field));
    if (!ownSettings) this.requireNoFactoryRole(callerSessionId, 'factory_update');
    // Listing a tool there is the user's permission to spend it, so no manager gives it to itself.
    if (ownSettings && update.toolPools && INVESTIGATOR_ROLE_ID in update.toolPools) throw new Error('Only the user sets the investigator tools (Settings, Investigators): ask with factory_ask.');
    return this.requireFactories().update(id, {
      ...update, ...(update.toolPools ? { toolPools: this.patchedToolPools(id, update.toolPools) } : {}),
      ...(update.contextLimits ? { contextLimits: this.patchedContextLimits(this.requireFactories().mustGet(id).contextLimits ?? {}, update.contextLimits) } : {}),
    });
  }

  /** A context-limits patch over stored limits: a role given replaces its limits ({} clears them), the others stay. Tools are stored by id; a bad entry is refused, not dropped. */
  private patchedContextLimits(base: FactoryContextLimits, patch: FactoryContextLimits): FactoryContextLimits {
    const limits: FactoryContextLimits = { ...base };
    for (const [role, tools] of Object.entries(patch)) {
      if (role !== FACTORY_MANAGER_ROLE_ID && !(FACTORY_POOL_ROLES as readonly string[]).includes(role)) {
        throw new Error(`contextLimits: unknown role "${role}"; roles are ${[FACTORY_MANAGER_ROLE_ID, ...FACTORY_POOL_ROLES].join(', ')}`);
      }
      if (!tools || typeof tools !== 'object') throw new Error(`contextLimits.${role} must be { cliType: { amber, red } }`);
      const kept: Record<string, ContextLimits> = {};
      for (const [name, value] of Object.entries(tools)) {
        const cliType = this.configLoader.resolveCliType(name)?.id;
        if (!cliType) throw new Error(`contextLimits.${role}: unknown CLI type ${JSON.stringify(name)} (see tool_list)`);
        if (!isValidContextLimits(value as ContextLimits)) throw new Error(`contextLimits.${role}.${name}: amber must be above 0 and below red`);
        const { amber, red } = value as ContextLimits;
        kept[cliType] = { amber, red };
      }
      limits[role] = kept;
    }
    return limits;
  }

  /** A tool-pool patch over the stored pools: a role given replaces its pool (empty clears it), the others stay. Tools are stored by id; a bad row is refused, not dropped. */
  private patchedToolPools(id: string, patch: FactoryToolPools): FactoryToolPools {
    const pools: FactoryToolPools = { ...this.requireFactories().mustGet(id).toolPools };
    for (const [role, tools] of Object.entries(patch)) {
      if (!(FACTORY_POOL_ROLES as readonly string[]).includes(role)) throw new Error(`toolPools: "${role}" has no pool; roles are ${FACTORY_POOL_ROLES.join(', ')}`);
      if (!Array.isArray(tools)) throw new Error(`toolPools.${role} must be a list of { cliType, max }`);
      pools[role as FactoryPoolRole] = tools.map(tool => {
        const cliType = typeof tool?.cliType === 'string' ? this.configLoader.resolveCliType(tool.cliType)?.id : undefined;
        if (!cliType) throw new Error(`toolPools.${role}: unknown CLI type ${JSON.stringify(tool?.cliType)} (see tool_list)`);
        if (!Number.isInteger(tool.max) || tool.max < 0) throw new Error(`toolPools.${role}: max for "${tool.cliType}" must be a whole number, 0 or more`);
        const prompt = typeof tool.prompt === 'string' ? tool.prompt.trim() : '';
        return { cliType, max: tool.max, ...(prompt ? { prompt } : {}) };
      });
    }
    return pools;
  }

  /** Close a factory when the shared close rule passes (docs/software-factory.md#closing-a-factory). */
  deleteFactory(callerSessionId: string | undefined, id: string): Promise<{ ok: true; closedSessionIds: string[] }> {
    return this.factoryService.close(callerSessionId, id);
  }

  /** Force close, no checks: desktop IPC only, deliberately not an MCP tool. */
  forceCloseFactory(id: string, discardWork: boolean): Promise<{ ok: true; closedSessionIds: string[]; resetPlans: string[]; leftBehind: string[] }> {
    return this.factoryService.forceClose(id, { discardWork });
  }

  /** The close checklist, read-only: what factory_delete would decide now. */
  factoryCloseCheck(id: string, sequenceId?: string): Promise<CloseReadiness> {
    return this.factoryService.closeCheck(id, sequenceId);
  }

  factorySpawn(callerSessionId: string | undefined, params: FactorySpawnParams): Promise<FactorySpawnResult> {
    return this.factoryService.spawn(callerSessionId, params);
  }

  /** Why a session may not be closed right now (a factory session with a live worktree), or null. */
  closeBlockFor(session: SessionInfo): string | null {
    return this.factoryService.closeBlock(session);
  }

  factoryStatus(filter: { projectId?: string; factoryId?: string } = {}): FactoryStatus {
    return this.factoryService.status(filter);
  }

  factorySummary(): FactorySummary[] {
    return this.factoryService.summary();
  }

  factoryAsk(callerSessionId: string | undefined, input: { question: string; why: string; options?: string[] }) {
    return this.factoryService.ask(callerSessionId, input);
  }

  factoryHuddleRequest(callerSessionId: string | undefined, input: HuddleRequestInput) {
    return this.factoryService.huddleRequests.ask(callerSessionId, input);
  }

  factoryInvestigate(callerSessionId: string | undefined, input: InvestigateInput) {
    return this.factoryService.investigate(callerSessionId, input);
  }

  factoryInvestigateAnswer(callerSessionId: string | undefined, input: { answer: string }) {
    return this.factoryService.investigations.answer(callerSessionId, input);
  }

  factoryPark(callerSessionId: string | undefined, sessionRef: string, reason: string) {
    return this.factoryService.park(callerSessionId, sessionRef, reason);
  }

  factoryCancel(callerSessionId: string | undefined, input: CancelInput): Promise<FactoryCancelResult> {
    return this.factoryService.cancel(callerSessionId, input);
  }

  factoryHuddleDecline(callerSessionId: string | undefined, input: { planId: string; because: HuddleDeclineGround; detail: string }) {
    return this.factoryService.huddleRequests.decline(callerSessionId, input);
  }

  factoryAddSequence(callerSessionId: string | undefined, factoryId: string, sequenceId: string) {
    return this.factoryService.addSequence(callerSessionId, factoryId, sequenceId);
  }

  /** Remove a sequence from a factory when the close rule passes for it (docs/software-factory.md). */
  factoryRemoveSequence(callerSessionId: string | undefined, factoryId: string, sequenceId: string) {
    return this.factoryService.removeSequence(callerSessionId, factoryId, sequenceId);
  }

  /** What the X on a sequence's band asks, and the user's answer to it: desktop IPC only, deliberately not MCP tools. */
  factorySequenceRemovalQuestion(factoryId: string, sequenceId: string): Promise<SequenceRemovalQuestion> {
    return this.factoryService.sequenceRemovalQuestion(factoryId, sequenceId);
  }

  factoryRemoveSequenceConfirmed(factoryId: string, sequenceId: string, told: SequenceRemovalTold): Promise<SequenceRemovalResult> {
    return this.factoryService.removeSequenceConfirmed(factoryId, sequenceId, told);
  }

  factoryCommit(callerSessionId: string | undefined, message: string) {
    return this.factoryService.commit(callerSessionId, message);
  }

  factorySettle(callerSessionId: string | undefined, answer?: string) {
    return this.factoryService.settle(callerSessionId, answer);
  }

  /** Pause or resume a factory. The user's switch: no session inside a factory may flip it. */
  setFactoryPaused(callerSessionId: string | undefined, id: string, paused: boolean): Factory {
    this.requireNoFactoryRole(callerSessionId, 'factory_set_paused');
    return this.factoryService.setPaused(id, paused);
  }

  factoryReview(callerId: string, verdict: string, details: string) {
    return this.factoryService.review(callerId, verdict, details);
  }

  factorySync(callerSessionId: string | undefined, sessionRef?: string): Promise<FactorySyncResult> {
    return this.factoryService.sync(callerSessionId, sessionRef);
  }

  factoryMerge(callerSessionId: string | undefined, sessionRef: string, handover?: string): Promise<FactoryMergeResult> {
    return this.factoryService.merge(callerSessionId, sessionRef, handover);
  }

  /** The factory manager's retry of a failed push. */
  factoryPush(callerSessionId: string | undefined): Promise<FactoryMergeResult> {
    return this.factoryService.push(callerSessionId);
  }

  /** Finish a merge or spawn that stopped halfway: the user, or the session's parent. */
  factoryCleanup(callerSessionId: string | undefined, sessionRef: string): Promise<FactoryMergeResult> {
    return this.factoryService.cleanup(callerSessionId, sessionRef);
  }

  /** Reconcile a factory's worktree root and directory entries: the user, or the factory's manager. */
  factoryReconcile(callerSessionId: string | undefined, factoryId: string) {
    return this.factoryService.reconcile(callerSessionId, factoryId);
  }

  private requireFactories(): FactoryManager {
    if (!this.factoryManager) throw new Error('Factories are not available');
    return this.factoryManager;
  }

  private requireRoles(): RoleManager {
    if (!this.roleManager) throw new Error('Roles are not available');
    return this.roleManager;
  }

  // ---------------------------------------------------------------------------
  // Runtime session groups (manageable overlay)
  // ---------------------------------------------------------------------------

  listSessionGroups() {
    return this.sessionService.listSessionGroups();
  }

  createSessionGroup(name: string) {
    return this.sessionService.createSessionGroup(name);
  }

  addSessionToGroup(groupId: string, sessionRef: string) {
    return this.sessionService.addSessionToGroup(groupId, sessionRef);
  }

  removeSessionFromGroups(sessionRef: string) {
    return this.sessionService.removeSessionFromGroups(sessionRef);
  }

  renameSessionGroup(groupId: string, name: string) {
    return this.sessionService.renameSessionGroup(groupId, name);
  }

  closeSessionGroup(groupId: string) {
    return this.sessionService.closeSessionGroup(groupId);
  }

  renameSession(sessionRef: string, name: string, callerSessionId?: string) {
    this.requireMayRename(callerSessionId, sessionRef);
    return this.sessionService.renameSession(sessionRef, name);
  }

  /** Closing the lead of a huddle also says who leads next, and which of its files are not in the branch. */
  async closeSession(sessionRef: string, callerSessionId?: string) {
    const session = this.sessionManager.getSession(sessionRef) ?? this.sessionManager.getAllSessions().find(s => s.name === sessionRef);
    // The user froze it: only the user, or the operator speaking for them, ends that.
    const caller = this.partyFor(callerSessionId);
    if (session?.helperForFactoryId && session.frozen && caller && caller.role !== 'operator') {
      throw new Error(`Helper "${session.name}" is frozen and cannot be closed`);
    }
    const change = session?.factoryId ? await this.factoryService.changeOfLead(session) : null;
    const closed = await this.sessionService.closeSession(sessionRef);
    return change ? { ...closed, changeOfLead: change } : closed;
  }

  setSessionLocked(sessionRef: string, locked: boolean) {
    return this.sessionService.setSessionLocked(sessionRef, locked);
  }

  setSessionFrozen(sessionRef: string, frozen: boolean) {
    return this.sessionService.setSessionFrozen(sessionRef, frozen);
  }

  setSessionKeepWarm(sessionRef: string, on: boolean) {
    return this.sessionService.setSessionKeepWarm(sessionRef, on);
  }

  setSessionMission(sessionRef: string, text: string) {
    return this.sessionService.setSessionMission(sessionRef, text);
  }

  setSessionEta(sessionRef: string, input: SessionEtaInput) {
    return this.sessionService.setSessionEta(sessionRef, input);
  }

  clearSessionEta(sessionRef: string) {
    return this.sessionService.clearSessionEta(sessionRef);
  }

  // ---------------------------------------------------------------------------
  // Session draft (one plain-text pad per session, shared with the user)
  // ---------------------------------------------------------------------------

  private draftOf(sessionRef: string): { manager: DraftManager; sessionId: string } {
    if (!this.draftManager) throw new Error('Drafts are not available: DraftManager is not configured.');
    const session = this.sessionService.getSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    return { manager: this.draftManager, sessionId: session.id };
  }

  getSessionDraft(sessionRef: string): Draft & { bytes: number; maxBytes: number } {
    const { manager, sessionId } = this.draftOf(sessionRef);
    const draft = manager.get(sessionId);
    return { ...draft, bytes: draftBytes(draft.text), maxBytes: DRAFT_MAX_BYTES };
  }

  setSessionDraft(sessionRef: string, text: string, revision: number): McpDraftWrite {
    if (!Number.isInteger(revision) || revision < 0) throw new Error('revision must be a whole number, 0 or more');
    const { manager, sessionId } = this.draftOf(sessionRef);
    return toMcpDraftWrite(manager.set(sessionId, text, 'ai', revision));
  }

  appendSessionDraft(sessionRef: string, text: string): McpDraftWrite {
    const { manager, sessionId } = this.draftOf(sessionRef);
    return toMcpDraftWrite(manager.append(sessionId, text, 'ai'));
  }

  // ---------------------------------------------------------------------------
  // Session todos (LLM-managed checklist; renderer is read-only)
  // ---------------------------------------------------------------------------

  private todosFor(sessionRef: string): { manager: TodoManager; sessionId: string } {
    if (!this.todoManager) throw new Error('Todos are not available: TodoManager is not configured.');
    const session = this.sessionService.getSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    return { manager: this.todoManager, sessionId: session.id };
  }

  listSessionTodos(sessionRef: string): SessionTodo[] {
    const { manager, sessionId } = this.todosFor(sessionRef);
    return manager.list(sessionId);
  }

  addSessionTodo(sessionRef: string, text: string): SessionTodo {
    const { manager, sessionId } = this.todosFor(sessionRef);
    return manager.add(sessionId, text);
  }

  completeSessionTodo(sessionRef: string, id: string): CompletedSessionTodo {
    const { manager, sessionId } = this.todosFor(sessionRef);
    return manager.markDone(sessionId, id);
  }

  setSessionTodoWaiting(sessionRef: string, id: string, waiting: boolean): SessionTodo {
    const { manager, sessionId } = this.todosFor(sessionRef);
    return manager.setWaiting(sessionId, id, waiting);
  }

  clearSessionTodos(sessionRef: string): number {
    const { manager, sessionId } = this.todosFor(sessionRef);
    return manager.clear(sessionId);
  }

  // ---------------------------------------------------------------------------
  // User-managed skills
  // ---------------------------------------------------------------------------

  listSkills(filter?: { projectId?: string; dirPath?: string }, authContext?: { sessionId?: string; sessionName?: string }): McpSkillSummary[] {
    const projectId = filter?.projectId
      ?? this.resolveProjectIdForDirectory(filter?.dirPath)
      ?? this.resolveProjectIdForSession(authContext);
    return this.skillManager.listForProject(projectId).map(toMcpSkillSummary);
  }

  getSkill(id: string): Skill | null {
    return this.prepareSkillForUse(this.skillManager.get(id));
  }

  createSkill(input: SkillCreateInput): { id: string } {
    const skill = this.skillManager.create(input);
    return { id: skill.id };
  }

  updateSkill(id: string, updates: SkillUpdateInput): { ok: true } {
    this.skillManager.update(id, updates, { requireAiAmendable: true });
    return { ok: true };
  }

  resolveSkill(type: string, filter?: { projectId?: string; dirPath?: string }): Skill | null {
    const projectId = filter?.projectId ?? this.resolveProjectIdForDirectory(filter?.dirPath);
    return this.prepareSkillForUse(this.skillManager.resolveEffective(type, projectId ?? undefined));
  }

  activateSkill(skillId: string, _context?: string): Skill | null {
    const byId = this.skillManager.get(skillId);
    if (byId) return this.prepareSkillForUse(byId);
    const byType = this.skillManager.resolveEffective(skillId.toLowerCase(), undefined);
    return this.prepareSkillForUse(byType);
  }

  deleteSkill(id: string): boolean {
    return this.skillManager.delete(id);
  }

  getSkillStats(id: string) {
    return this.skillAnalyticsManager.getStats(id);
  }

  clearSkillReviews(id: string) {
    return this.skillAnalyticsManager.clearReviews(id);
  }

  resetSkillUseCount(id: string) {
    return this.skillAnalyticsManager.resetUseCount(id);
  }

  resetAllSkillUseCounts(): void {
    this.skillAnalyticsManager.resetAllCounts();
  }

  submitSkillFeedback(
    id: string,
    stars: number,
    summary: string,
    improvement: string | undefined,
    authContext?: { sessionId?: string; sessionName?: string },
  ) {
    const skill = this.skillManager.get(id);
    if (!skill) throw new Error(`Skill not found: ${id}`);
    if (!authContext?.sessionId) {
      throw new Error('skill_submit_feedback requires a session-scoped MCP caller');
    }
    const session = this.sessionManager.getSession(authContext.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${authContext.sessionId}`);
    }
    this.skillAnalyticsManager.addReview(id, {
      stars,
      summary,
      ...(improvement ? { improvement } : {}),
      cliName: session.name,
      cliType: session.cliType,
      timestamp: new Date().toISOString(),
    } satisfies SkillReview);
    return { ok: true };
  }

  private prepareSkillForUse(skill: Skill | null): Skill | null {
    if (!skill) return skill;
    this.skillAnalyticsManager.incrementUseCount(skill.id);
    if (skill.source === 'system') return skill;
    return {
      ...skill,
      body: appendSkillFeedbackFooter(skill.body, skill.id),
    };
  }

  /**
   * Restart Helm. By default (`resume === true`) sessions are left intact on disk
   * so the relaunched instance auto-resumes them. Pass `resume === false` to close
   * every session first — a force restart that comes back with no sessions.
   *
   * When `options.resumePrompt` is set, a one-shot direct-mode scheduled task is
   * created BEFORE the restart is triggered, so the relaunched app re-prompts the
   * calling session ~2 minutes later. A restart can then never strand the work
   * that asked for it — the caller hands over its next step as the prompt.
   */
  restartHelm(resume = true, options?: { callerSessionId?: string; resumePrompt?: string }): { sessionsClosed: number; resume: boolean; resumeTaskId?: string } {
    if (!this.restartAllowed) throw new Error('Helm restart is admin only');
    if (options?.resumePrompt) {
      if (!resume) {
        throw new Error('resumePrompt requires resume:true (the default) — with resume:false the calling session is closed and cannot be re-prompted');
      }
      if (!options.callerSessionId) {
        throw new Error('callerSessionId is required to schedule a restart self-resume');
      }
    }
    let sessionsClosed = 0;
    if (!resume) {
      // The operator is locked by design, not by the user, and must survive a
      // restart anyway — so it neither blocks a force-restart nor gets closed.
      const sessions = this.sessionService.listSessions().filter((session) => session.role !== 'operator');
      const locked = sessions.filter((session) => session.locked);
      if (locked.length > 0) {
        throw new Error(`Cannot force-restart while locked sessions exist: ${locked.map((session) => session.name).join(', ')}`);
      }
      for (const session of sessions) {
        try {
          this.sessionService.hardCloseSession(session.id);
          sessionsClosed++;
        } catch (error) {
          logger.warn(`[HelmControl] Failed to close session ${session.id} during restart: ${error}`);
        }
      }
    }
    let resumeTaskId: string | undefined;
    if (options?.resumePrompt) {
      const scheduler = this.requireScheduler();
      const session = this.sessionService.getSession(options.callerSessionId!);
      if (!session) {
        throw new Error(`Session not found: ${options.callerSessionId}`);
      }
      const { workingDir } = session;
      if (!workingDir) {
        throw new Error(`Session ${options.callerSessionId} has no working directory to schedule its self-resume in`);
      }
      resumeTaskId = scheduler.createTask({
        title: 'Restart self-resume',
        initialPrompt: options.resumePrompt,
        // Direct mode derives the CLI type from the target session.
        cliType: '',
        dirPath: workingDir,
        planIds: [],
        scheduledTime: new Date(Date.now() + 2 * 60_000).toISOString(),
        mode: 'direct',
        targetSessionId: options.callerSessionId!,
      }).id;
    }
    this.emit('restart-requested');
    return resumeTaskId !== undefined ? { sessionsClosed, resume, resumeTaskId } : { sessionsClosed, resume };
  }

  /**
   * The MCP-facing restart — a two-phase gate in front of [restartHelm].
   *
   * Phase 1 (no handoverArtifactId) ALWAYS refuses: a restart destroys the
   * caller's own context, so the first call exists to be told the ritual —
   * message teammates, write a handover artifact, come back with its id.
   * Phase 2 proves the handover exists via the same ownership rule as every
   * other artifact read, and the artifact's latest content becomes the
   * self-resume prompt, so the relaunched app re-prompts this session with
   * the handover it left itself.
   */
  restartHelmGated(
    callerSessionId: string,
    handoverArtifactId: string | undefined,
    resume = true,
  ): { sessionsClosed: number; resume: boolean; resumeTaskId?: string } {
    if (!this.restartAllowed) throw new Error('Helm restart is admin only');
    if (!handoverArtifactId) {
      throw new Error(
        'helm_restart refused — this is phase 1 of 2, and a restart destroys your own context. ' +
          'Leave a handover first: (1) use session_send_text to point teammates at your handover doc, ' +
          '(2) artifact_create the handover itself — what was in flight, decisions made, the next concrete step — ' +
          '(3) call helm_restart again with handoverArtifactId set to that artifact id. ' +
          'Nothing has restarted yet.',
      );
    }
    const artifact = this.requireOwnedArtifact(callerSessionId, handoverArtifactId);
    const prompt = artifact.versions[artifact.versions.length - 1]?.content ?? '';
    // resume:false closes the caller too, so there is no session to re-prompt —
    // restartHelm rejects a resumePrompt there, and the artifact has done its
    // job by existing: it is still readable from the next instance.
    return resume
      ? this.restartHelm(true, { callerSessionId, resumePrompt: prompt })
      : this.restartHelm(false);
  }

  readSessionTerminal(sessionRef: string, requestedLines?: number, mode?: TerminalReadMode, stripBlankLines?: boolean, callerSessionId?: string) {
    return this.sessionService.readSessionTerminal(sessionRef, requestedLines, mode, stripBlankLines, callerSessionId);
  }

  claimSessionPlan(sessionRef: string, planId: string, readerSessionId?: string) {
    return this.sessionService.claimSessionPlan(sessionRef, planId, readerSessionId);
  }

  // ---------------------------------------------------------------------------
  // Session text delivery
  // ---------------------------------------------------------------------------

  async sendTextToSession(
    sessionRef: string,
    text: string,
    options?: Parameters<HelmSessionDeliveryService['sendTextToSession']>[2],
  ) {
    const target = this.resolveDeliveryTarget(options?.senderSessionId, sessionRef, { message: true });
    const send = () => this.promptHelper(target, () => this.sessionDelivery.sendTextToSession(target?.id ?? sessionRef, text, options));
    const sender = options?.senderSessionId ? this.sessionManager.getSession(options.senderSessionId) : null;
    if (!sender?.helperForFactoryId || !target || sender.reportsTo !== target.id) return send();
    return this.reportToManager(sender, options?.expectsResponse ?? false, send);
  }

  async sendDesktopChatTextToSession(sessionRef: string, text: string) {
    return this.promptHelper(this.sessionManager.getSession(sessionRef), () => this.sessionDelivery.sendDesktopChatTextToSession(sessionRef, text));
  }

  /** User broadcast only (docs/broadcast.md): never reachable from an MCP tool. */
  async sendNoticeToSession(...args: Parameters<HelmSessionDeliveryService['sendNoticeToSession']>) {
    return this.sessionDelivery.sendNoticeToSession(...args);
  }

  async sendInputToSession(
    sessionRef: string,
    sequence: string,
    options?: { senderSessionId?: string; senderSessionName?: string; impliedSubmit?: boolean; verify?: boolean },
  ) {
    const target = this.resolveDeliveryTarget(options?.senderSessionId, sessionRef, { message: true });
    return this.promptHelper(target, () => this.sessionDelivery.sendInputToSession(target?.id ?? sessionRef, sequence, options));
  }

  async clearSession(
    sessionRef: string,
    options: { senderSessionId?: string; senderSessionName?: string; context?: string },
  ) {
    const target = this.resolveDeliveryTarget(options.senderSessionId, sessionRef);
    return this.sessionDelivery.clearSession(target?.id ?? sessionRef, options);
  }

  async compactSession(sessionRef: string, options?: { instruction?: string; handover?: string; senderSessionId?: string }) {
    const target = this.resolveDeliveryTarget(options?.senderSessionId, sessionRef);
    return this.sessionDelivery.compactSession(target?.id ?? sessionRef, options);
  }

  async quickCompactSession(
    sessionRef: string,
    options: { senderSessionId?: string; senderSessionName?: string; handover?: string },
  ) {
    const target = this.resolveDeliveryTarget(options.senderSessionId, sessionRef);
    return this.sessionDelivery.quickCompactSession(target?.id ?? sessionRef, options);
  }

  cloneSession(sessionRef: string, opts: { cliType?: string; handover?: string; creatorSessionId?: string } = {}) {
    this.requireUserForFactoryCopy(opts.creatorSessionId, sessionRef, 'session_clone');
    return this.refreshedEnforcement(this.sessionService.cloneSession(sessionRef, opts));
  }

  switchSessionCli(
    sessionRef: string,
    cliType: string,
    opts: { handover?: string; closeSource?: boolean; creatorSessionId?: string } = {},
  ) {
    this.requireUserForFactoryCopy(opts.creatorSessionId, sessionRef, 'session_switch_cli');
    return this.refreshedEnforcement(this.sessionService.switchCli(sessionRef, cliType, opts));
  }

  async exportSession(sessionRef: string, options: { path: string }) {
    return this.sessionDelivery.exportSession(sessionRef, options);
  }

  // ---------------------------------------------------------------------------
  // Session info guide
  // ---------------------------------------------------------------------------

  getSessionInfo(authContext?: { sessionId?: string; sessionName?: string }): SessionInfoResponse {
    const context = authContext?.sessionId
      ? this.sessionService.getSessionContextSize(authContext.sessionId)
      : undefined;
    return getSessionInfo(this.sessionManager, authContext, context, this.trashFolder?.promptPath());
  }

  /** Current context size with its alert level, shared by row summaries and session info. */
  getSessionContextSize(sessionId: string): SessionContextSize | undefined {
    return this.sessionService.getSessionContextSize(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Chat & notifications
  // ---------------------------------------------------------------------------

  async sendChat(
    sessionRef: string,
    message: string,
    filePath?: string,
    usage?: ChatTurnUsage,
  ): Promise<{ sent: boolean; reason?: string }> {
    return this.chatService.sendChat(sessionRef, message, filePath, usage);
  }

  notifyUser(
    sessionRef: string,
    title: string,
    content: string,
  ): { delivered: ReturnType<NotificationManager['notifyLlmDirected']> } {
    if (!this.notificationManager) {
      throw new Error('Notification manager is not available');
    }
    const session = this.findNotificationSession(sessionRef);
    if (!session) throw new Error(`Session not found: ${sessionRef}`);
    return { delivered: this.notificationManager.notifyLlmDirected(session.id, title, content) };
  }

  private findNotificationSession(sessionRef: string): SessionInfo | null {
    const nameMatches = this.sessionManager.getAllSessions().filter((session) => session.name === sessionRef);
    if (nameMatches.length > 1) {
      throw new Error(`Multiple sessions found with name: ${sessionRef}. Use sessionId instead.`);
    }
    if (nameMatches.length === 1) return nameMatches[0];
    return this.sessionManager.getSession(sessionRef) ?? null;
  }

  /**
   * Flash a session in the sidebar to grab the user's attention (flash_attention
   * MCP tool). Resolves the session ref to its canonical id, then delegates to
   * NotificationManager which owns accent-colour resolution and renderer broadcast.
   */
  /** Wired to the mobile bridge's sendRing; absent = no phones in this build. */
  setPhoneRinger(ringer: ((sessionId: string, reason: string) => boolean) | null): void {
    this.phoneRinger = ringer;
  }

  /** Wired to the mobile bridge's sendTransfer; absent = no phones in this build. */
  setCallTransferrer(transferrer: ((fromSessionId: string, toSessionId: string, line: string) => boolean) | null): void {
    this.callTransferrer = transferrer;
  }

  /**
   * Hand the phone's live call from the caller to another session
   * (call_transfer). Any session may move ITS OWN call: the phone ignores a
   * transfer whose from-session is not the one it is talking to.
   */
  transferCall(callerSessionId: string, targetRef: string): { transferred: true; to: string } {
    const target = this.sessionService.getSession(targetRef);
    if (!target) throw new Error(`Session not found: ${targetRef}`);
    if (target.id === callerSessionId) throw new Error('The call is already with you.');
    if (!this.callTransferrer?.(callerSessionId, target.id, `Now talking to ${target.name}.`)) {
      throw new Error('No linked phone took the transfer.');
    }
    return { transferred: true, to: target.id };
  }

  /** Retries a ring nobody answered (src/session/ring-retry.ts); absent = no retry. */
  setRingRetry(retry: RingRetry | null): void {
    this.ringRetry = retry;
  }

  /** Keep the process-wide restart control on the designated profile. */
  setRestartAllowed(allowed: boolean): void {
    this.restartAllowed = allowed;
  }

  /** A linked phone picked up `sessionId`'s ring (unnamed: an older phone): no retry. */
  ringAnswered(sessionId?: string): void {
    this.ringRetry?.answered(sessionId);
  }

  /**
   * Ring the user's phone (ring_user) as the calling session: the phone shows
   * its name as caller ID and Accept opens a call straight to it.
   */
  ringUser(callerSessionId: string, reason: string): { rung: true } {
    if (!this.phoneRinger?.(callerSessionId, reason)) {
      throw new Error('No linked phone took the ring. Fall back to chat_send or notify_user.');
    }
    this.ringRetry?.rang(callerSessionId, reason);
    return { rung: true };
  }

  flashAttention(sessionRef: string): { flashed: boolean } {
    if (!this.notificationManager) {
      throw new Error('flash_attention is unavailable — notification manager not initialised.');
    }
    const session = this.getSession(sessionRef);
    if (!session) {
      throw new Error(`Session not found: ${sessionRef}`);
    }
    return this.notificationManager.flashAttention(session.id);
  }

  getAppVisibility(): {
    visibility: 'visible-focused' | 'visible-background' | 'hidden';
    screenLocked: boolean;
    activeSessionId: string | null;
  } {
    if (!this.notificationManager) {
      throw new Error('Notification manager is not available');
    }
    return this.notificationManager.getAppVisibilityDetails();
  }

  // ---------------------------------------------------------------------------
  // Scheduler CRUD
  // ---------------------------------------------------------------------------

  createScheduledTask(
    params: Omit<CreateScheduledTaskParams, 'scheduledTime' | 'endDate'> & { scheduledTime: string; endDate?: string },
    callerSessionId?: string,
  ): { id: string; warnings?: string[] } {
    this.requireDeliveryAllowed(callerSessionId, { spawns: params.mode !== 'direct', targetSessionId: params.targetSessionId });
    return this.requireScheduler().createTask(params);
  }

  listScheduledTasks(): ScheduledTask[] {
    return this.requireScheduler().listTasks();
  }

  getScheduledTask(id: string): ScheduledTask | null {
    return this.requireScheduler().getTask(id);
  }

  updateScheduledTask(
    id: string,
    updates: Omit<UpdateScheduledTaskParams, 'scheduledTime' | 'endDate'> & { scheduledTime?: string; endDate?: string },
    callerSessionId?: string,
  ): { ok: true; warnings?: string[] } {
    if (this.partyFor(callerSessionId)) {
      // What the task would be after the update is what must pass the gate.
      const existing = this.requireScheduler().getTask(id);
      const mode = 'mode' in updates ? updates.mode : existing?.mode;
      const targetSessionId = 'targetSessionId' in updates ? updates.targetSessionId : existing?.targetSessionId;
      this.requireDeliveryAllowed(callerSessionId, { spawns: mode !== 'direct', targetSessionId });
    }
    return this.requireScheduler().updateTask(id, updates);
  }

  cancelScheduledTask(id: string): { ok: true } {
    return this.requireScheduler().cancelTask(id);
  }

  deleteScheduledTask(id: string): { ok: true } {
    return this.requireScheduler().deleteTask(id);
  }

  createMqttRule(params: CreateMqttRuleParams, callerSessionId?: string): MqttRule {
    this.requireMqttTargetAllowed(callerSessionId, params.target);
    return this.requireMqtt().createRule({ ...params, target: this.gatedMqttTarget(params.target) });
  }

  updateMqttRule(id: string, params: UpdateMqttRuleParams, callerSessionId?: string): MqttRule {
    if (params.target) this.requireMqttTargetAllowed(callerSessionId, params.target);
    return this.requireMqtt().updateRule(id, params.target ? { ...params, target: this.gatedMqttTarget(params.target) } : params);
  }

  getMqttRule(id: string): MqttRule | null {
    return this.requireMqtt().getRule(id);
  }

  /** All rules, or only those delivering to `sessionId` (pinned or bound). */
  listMqttRules(sessionId?: string): MqttRule[] {
    const manager = this.requireMqtt();
    return sessionId ? manager.rulesForSession(sessionId) : manager.listRules();
  }

  /** Samples are publisher data, so the result carries the same untrusted-data note as trigger prompts. */
  async discoverMqttTopics(options: { filter?: string; durationMs?: number }): Promise<{ note: string; topics: MqttTopicInfo[] }> {
    return { note: UNTRUSTED_PAYLOAD_NOTE, topics: await this.requireMqtt().discover(options) };
  }

  deleteMqttRule(id: string): { ok: true } {
    if (!this.requireMqtt().deleteRule(id)) throw new Error(`MQTT rule not found: ${id}`);
    return { ok: true };
  }

  private requireMqttTargetAllowed(callerSessionId: string | undefined, target: CreateMqttRuleParams['target']): void {
    const respawns = target.kind === 'session' && target.onClose === 'respawn';
    this.requireDeliveryAllowed(callerSessionId, {
      spawns: target.kind === 'spawn' || respawns,
      ...(target.kind === 'session' ? { targetSessionId: target.sessionId } : {}),
    });
  }

  /** A session target must exist; a spawn folder passes the same gate as every other spawn path. */
  private gatedMqttTarget(target: CreateMqttRuleParams['target']): CreateMqttRuleParams['target'] {
    if (target?.kind === 'session' && !this.sessionManager.getSession(target.sessionId)) {
      throw new Error(`Session not found: ${target.sessionId}`);
    }
    if (target?.kind === 'spawn') {
      return { ...target, dirPath: resolveWorkingDirectory(this.configLoader, this.projectStore, target.dirPath).path };
    }
    return target;
  }

  private requireMqtt(): MqttTriggerManager {
    if (!this.mqttTriggerManager) throw new Error('MQTT triggers are not available');
    return this.mqttTriggerManager;
  }

  private requireScheduler(): HelmSchedulerService {
    if (!this.schedulerService) throw new Error('Scheduler is not available');
    return this.schedulerService;
  }

  private requireProjectService(): HelmProjectService {
    if (!this.projectService) throw new Error('Project service is not available');
    return this.projectService;
  }

  private resolveProjectIdForSession(authContext?: { sessionId?: string; sessionName?: string }): string | null {
    const sessionId = authContext?.sessionId;
    if (!sessionId) return null;
    const session = this.sessionManager.getSession(sessionId);
    return this.resolveProjectIdForDirectory(session?.workingDir);
  }

  private resolveProjectIdForDirectory(dirPath?: string): string | null {
    if (!dirPath || !this.projectStore) return null;
    const match = this.projectStore.findByPath(dirPath);
    return match?.id ?? null;
  }
}

function appendSkillFeedbackFooter(body: string, skillId: string): string {
  const footer = SKILL_FEEDBACK_FOOTER.replace('{skillId}', skillId);
  return `${body.trimEnd()}\n\n${footer}`;
}

function toMcpSkillSummary(skill: SkillSummary): McpSkillSummary {
  return { id: skill.id, name: skill.name, triggerCondition: skill.description };
}

const MCP_FILE_MAX_BYTES = 10 * 1024 * 1024;

function readArtifactInputFile(filePath: string, contentType?: string): {
  filename: string;
  content: Buffer;
  contentType?: string;
} {
  if (!isAbsolute(filePath)) throw new Error('filePath must be an absolute path');
  const fileStat = statSync(filePath);
  if (!fileStat.isFile()) throw new Error('filePath must point to a regular file');
  if (fileStat.size > MCP_FILE_MAX_BYTES) throw new Error('File exceeds 10MB size limit');
  return {
    filename: basename(filePath),
    content: readFileSync(filePath),
    ...(contentType ? { contentType } : {}),
  };
}
