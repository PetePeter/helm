import type { SessionQuotaUsageSnapshot } from '../session/quota-usage.js';
export type { SessionQuotaUsageSnapshot };

/**
 * Pipeline state for an AI CLI session.
 * Updated by explicit UI controls and pipeline machinery.
 */
export type SessionState = 'implementing' | 'waiting' | 'planning' | 'completed' | 'idle';

/** Runtime-safe list of valid SessionState values for input validation. */
export const VALID_SESSION_STATES: readonly SessionState[] = ['implementing', 'waiting', 'planning', 'completed', 'idle'];

/**
 * Output-timing based activity level for the visual dot indicator.
 * Independent of SessionState — purely based on stdout/stderr output timing.
 */
export type ActivityLevel = 'active' | 'inactive' | 'idle';

/** Surface where the user most recently submitted a prompt. */
export type UserPromptSource = 'terminal' | 'phone' | 'chat';

/** Last known current-context usage, cached so session rows need no transcript reads. */
export interface SessionContextUsageSnapshot {
  tokens: number;
  window?: number;
  level?: 'ok' | 'warn' | 'hot';
  measuredAtIso?: string;
  source?: 'transcript' | 'api' | 'statusline';
}

/** One context-size reading, for the token-fill graph. */
export interface ContextUsageSample {
  /** Epoch ms of the measurement. */
  at: number;
  tokens: number;
}

/** Reserved identity for an embedded command shell that has no configured CLI type. */
export const BUILTIN_SHELL_CLI_TYPE = 'shell';

/**
 * CLI session information
 */
export interface SessionInfo {
  /** Unique session identifier */
  id: string;
  /** User profile that owns this session's runtime and persistence. */
  userProfileId?: string;
  /** Display name for the session */
  name: string;
  /** CLI type UUID */
  cliType: string;
  /** Process ID */
  processId: number;
  /** Working directory the session was spawned in */
  workingDir?: string;
  /** First-class project identity for the session's current repo/product context. */
  projectId?: string;
  /** Canonical project path used for shared backlog grouping across worktrees. */
  projectPath?: string;
  /**
   * The CLI's terminal title (OSC 0/2), tracked from PTY output. Lives here, not
   * in an xterm, because a CLI announces it once and a view created later (a
   * session moved to a grid window and back) would never see it. Not persisted:
   * a resumed CLI announces it again.
   */
  title?: string;
  /** Pipeline state for manual/pipeline coordination */
  state?: SessionState;
  /** CLI-internal session name used for resume (UUID v4, e.g., 'a1b2c3d4-e5f6-...'). Set after spawn. */
  cliSessionName?: string;
  /** The CLI's OWN session/thread id, as reported by its hooks (`session_id`).
   *  Distinct from cliSessionName, which Helm mints. Resolves `{cliThreadId}` in
   *  resumeCommand — codex resumes by thread UUID. Newest reported id wins. */
  cliThreadId?: string;
  /** Absolute path of the CLI's own conversation log, as reported by its hooks
   *  (`transcript_path`). Source for quick compact and CLI switch. Newest wins. */
  cliTranscriptPath?: string;
  /** Last known context size, refreshed at turn boundaries and persisted for the session row. */
  contextUsage?: SessionContextUsageSnapshot;
  /** Fresh 5h + weekly subscription quota; runtime-only and never persisted. */
  quotaUsage?: SessionQuotaUsageSnapshot | null;
  /** Recent context readings, oldest first, capped (see context-usage-history.ts). */
  contextHistory?: ContextUsageSample[];
  /** Explicit plan item to show on the session row as the current working plan. */
  currentPlanId?: string;
  /** Completed plans awaiting their one confirmed hook notice. */
  pendingPlanCompletionIds?: string[];
  /** Where this session lives on each chat surface, keyed by provider. Generic
   *  so a third surface is a new key, not a new field; an unrecognised key is
   *  preserved across a load/save round-trip rather than dropped. */
  chatBindings?: Record<string, string | number>;
  /** Last real PTY output or session/input activity timestamp for elapsed timers. */
  lastOutputAt?: number;
  /** Wall-clock epoch MILLISECONDS when this hub session was first spawned. Persists across restarts. */
  createdAt?: number;
  /** Wall-clock epoch MILLISECONDS of when the activity dot last left green (active→inactive).
   *  While the session is currently active, MCP reports this as "now". Persists across restarts. */
  lastActiveAt?: number;
  /** Current activity dot level. Ephemeral — NOT persisted; kept in sync by the pty activity-change listener. */
  activityLevel?: ActivityLevel;
  /**
   * Runtime-only (never saved): the CLI sits on a choice someone must answer. 'startup-prompt' (known or not) also
   * holds deliveries; 'choice-prompt', a prompt in the middle of work, is for display only.
   */
  blockedOn?: 'startup-prompt' | 'choice-prompt';
  /** BrowserWindow ID of the grid window that holds this session's terminal. Undefined means the main window. */
  windowId?: number;
  /** Whether the user last interacted remotely or at the desktop. Ephemeral — not persisted. */
  interactionChannel?: 'remote' | 'desktop';
  /** Id of the remote Fleet peer that created this session, when it was spawned
   *  by an inbound peer proxy call rather than locally. Drives the sidebar's
   *  peer-created card tint. Persists across restarts. */
  createdByPeerId?: string;
  /** Set when this row is a VIEW of a fleet peer's session (Remote): its PTY
   *  lives on `peerId` as `sessionId`, streamed here. Ephemeral — remote rows
   *  are never persisted, recycle-binned or resume-spawned locally. */
  remote?: { peerId: string; sessionId: string };
  /** Id of the paired phone (MobileDevice record id) that created this session,
   *  when it was spawned by an inbound mobile proxy call rather than locally.
   *  Drives the MobileGate ownership rule — a phone may only close its own
   *  sessions. Persists across restarts. */
  createdByMobileDeviceId?: string;
  /** The operator session this one works for: set when the operator creates it,
   *  so it reports progress, results and questions back to the operator rather
   *  than the user. Cleared once the user messages it directly. Persists. */
  reportsTo?: string;
  /** The local session that created this one (session_create), whatever its
   *  role. The ETA overrun watchdog's fallback when there is no `reportsTo`.
   *  Persists. */
  createdBySessionId?: string;
  /** When the session last received a prompt (epoch ms) — the session row's
   *  timer counts from it. Set by the UserPromptSubmit hook and by Enter typed
   *  on the desktop. Persists. */
  lastPromptAt?: number;
  /** When the context was last compacted, epoch ms: by the CLI (PreCompact
   *  hook) or by Helm (session_compact / Quick Compact). A compaction asked for
   *  within 5 minutes of it, with the context still green, is answered as done. */
  lastCliCompactAt?: number;
  /** When Helm was last asked to compact this session (epoch ms).
   *  Runtime only: todo/ETA bookkeeping stands down until the compact lands. */
  compactRequestedAt?: number;
  /** Timestamp and source of the last actual user-submitted prompt. */
  lastUserPromptAt?: number;
  lastUserPromptSource?: UserPromptSource;
  /** Keep-warm is on until switched off: KeepWarmer pings the session 10 s
   *  before its CLI's short prompt cache would lapse, so it never does. Persists. */
  keepWarm?: boolean;
  /** The CLI type's hooks are installed (or a hook event proved them): hook
   *  events alone move the dot and the cache timer, and keep-warm is offered.
   *  Runtime only — re-resolved from disk on every spawn. */
  hooked?: boolean;
  /** Refuse ALL stdin — desktop keys, other sessions, schedules, chat,
   *  pokes — until the user unfreezes it. Persists. */
  frozen?: boolean;
  /** Prevent deliberate user or MCP closure until explicitly cleared. */
  locked?: boolean;
  /** Hide from the local Session List while keeping the session alive. */
  hidden?: boolean;
  /** Hook-reported turn failure (G3, Claude StopFailure — e.g. a usage limit or
   *  API error that killed the turn). Set when the CLI reports the stall,
   *  cleared when work resumes. Persists across restarts so a stall that
   *  happened while you were away is still visible; unlike a silent terminal,
   *  this is fact, not a guess from timing. */
  hookStall?: { at: number; reason: string };
  /** The session's TL;DR — what it is meant to be doing. Set by the user (UI)
   *  or the AI (MCP session_mission_set); current value only, no history.
   *  Persists across restarts and recycle-bin restore. See docs/mission-statement.md. */
  mission?: SessionMission;
  /** The LLM's expected completion time for its current request. Persists across restarts. */
  eta?: SessionEta;
  /** Per-session height (px) of the resizable mission bar. Persists. */
  missionBarHeight?: number;
  /** System role. 'operator' marks the router-only "Helm" singleton voice
   *  clients talk to (docs/voice-operator.md). Persists; clients match the
   *  literal string, so it is a wire contract. */
  role?: SessionRole;
  /** Software Factory role id (docs/software-factory.md): the session's job on top of its CLI type. Absent = adhoc, i.e. unrestricted. Separate from `role` because that one is a wire contract clients match literally. Persists. */
  factoryRoleId?: string;
  /** Set only when the role is NOT fully enforced on this session's CLI (no hooks installed, no sandbox): 'partial' or 'none'. Absent = fully enforced, or adhoc. The UI warns on it. Persists. */
  roleEnforcement?: 'partial' | 'none';
  /** The Factory instance (docs/software-factory.md) this session works in. Absent = in none. Persists. */
  factoryId?: string;
  /** Accounting only. Helpers have normal ad-hoc permissions. */
  helperForFactoryId?: string;
  /** A helper's last message to its manager, until the helper gets a new prompt. Decides when Helm closes it (factory-helper-close.ts). Persists. */
  helperReport?: HelperReport;
  /** Its CLI was started or resumed and has shown no work since, so a green dot only means the start (factory-helper-close.ts). Runtime only. */
  resumedIdle?: boolean;
  /** A helper's checkout when it started, as git status lines: anything beyond them may be its unsaved work. Persists. */
  helperCheckout?: string[];
  /** A factory manager or sequence manager that has put a question to the user (factory_ask) and appears as its own row until factory_settle. Persists. */
  surfaced?: boolean;
  /** The git branch a factory session works on in its Helm worktree (case kept: workingDir is normalised). Persists. */
  factoryBranch?: string;
  /** Set on a worker that joined a huddle: the lead's branch its own was cut from. Such a worker never lands on the target branch. Persists. */
  factoryLeadBranch?: string;
  /** The plan sequence a sequence manager runs. Absent on one started before the trunk model (its factoryBranch names the sequence). Persists. */
  factorySequenceId?: string;
  /** The commit the worktree branch was cut at (spawn time): a branch whose tip is still this has no work of its own. Persists. */
  factoryBaseSha?: string;
  /** The merge commit factory_merge made for this member's branch: proof a merge happened, for a retry after a half-done cleanup. Persists. */
  factoryMergedSha?: string;
  /** An API-tool session: Helm hosts its agent loop (no CLI) and its pane
   *  defaults to the chat view. Ephemeral — re-derived from the CLI type at
   *  every (resume) spawn, so never persisted. */
  apiTool?: boolean;
  /** A first-party ComfyUI chat session hosted by this Helm desktop. */
  comfyUiTool?: boolean;
  /** Safe profile selector data; workflow graphs remain in desktop config. */
  comfyUiProfiles?: Array<{ id: string; name: string; kind: 'image' | 'video'; supportsImageSize: boolean; maxReferenceImages: number }>;
  comfyUiImageSizes?: Array<{ id: string; name: string; width: number; height: number }>;
  /** Set on a subagent session: the session whose Agent call spawned it. Such rows
   *  are hidden from session pickers — the parent shows a 🔥 count instead.
   *  Ephemeral: subagents close when they answer, and are never resumed. */
  subagentOf?: string;
  /** Subagents this session is waiting on right now (the 🔥 badge). Ephemeral. */
  pendingSubagents?: number;
}

export interface HelperReport {
  /** Epoch ms. */
  at: number;
  /** It asked something: the helper waits for the answer. */
  awaitingReply: boolean;
  /** Its manager was told that unsaved work keeps it open. */
  keptTold?: boolean;
}

/** Known system roles. Only one today; unknown values drop on load. */
export type SessionRole = 'operator';

/** A session's mission statement. Text is trimmed, 1–500 chars (src/session/mission.ts). */
export interface SessionMission {
  text: string;
  setBy: 'user' | 'ai';
  /** Epoch ms of the last change. */
  setAt: number;
}

/** An LLM-set completion estimate, stored as epoch milliseconds. */
export interface SessionEta {
  at: number;
  setAt: number;
  note?: string;
  /** When the estimate first opened; a re-set keeps it. Absent = setAt. */
  startedAt?: number;
  /** The first guess, scored on close; a re-set keeps it. Absent = at. */
  firstAt?: number;
  /** Learned confidence range (P10–P90) for this estimate, epoch ms. */
  range?: { lo: number; hi: number; samples: number };
  /** When the overrun watchdog stopped the session for this estimate (epoch ms).
   *  A re-set builds a fresh estimate without it, which rearms the watchdog. */
  overrunAt?: number;
}

/**
 * Session change event data
 */
export interface SessionChangeEvent {
  /** The session that became active */
  sessionId: string | null;
  /** Previous session ID */
  previousSessionId: string | null;
  /** Timestamp of change */
  timestamp: number;
}

/**
 * Session added event data
 */
export interface SessionAddedEvent extends SessionInfo {
  timestamp: number;
}

/**
 * Session removed event data
 */
export interface SessionRemovedEvent {
  sessionId: string;
  /** Snapshot of the session at removal time (for cleanup handlers). */
  session: SessionInfo;
  timestamp: number;
  /** Why the row was removed, when it was not a user or lifecycle close. */
  reason?: 'restore-rollback';
}

/**
 * Session metadata updated event data
 */
export interface SessionUpdatedEvent extends SessionInfo {
  timestamp: number;
}

/** Session spawn context sent before a CLI PTY launches; creator identity is never persisted. */
export interface SessionStartingEvent {
  sessionId: string;
  cliType: string;
  creatorSessionId?: string;
  timestamp: number;
}

/** Failed CLI spawn signal used to release pre-launch observers. */
export interface SessionSpawnFailedEvent {
  sessionId: string;
}

/**
 * Emitted when a session's pipeline state changes.
 */
export interface SessionStateChangeEvent {
  sessionId: string;
  previousState: SessionState;
  newState: SessionState;
  timestamp: number;
}

