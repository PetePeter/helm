/**
 * Software Factory types — roles layered on CLI types, and factory instances.
 * See docs/software-factory.md.
 */
import type { ContextLimits } from '../session/context-limits.js';
import type { FactoryCap, QuotaCapVerdict } from '../session/quota-cap.js';
import type { QuotaUsageReading } from '../session/quota-usage.js';

/** How far a role may write: nowhere, only inside its own worktree, or anywhere. */
export const ROLE_WRITE_SCOPES = ['none', 'worktree', 'any'] as const;
export type RoleWriteScope = typeof ROLE_WRITE_SCOPES[number];

/** A role id: lowercase, starts with a letter, at most 32 characters. */
export const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const MAX_ROLE_BRIEF_CHARS = 4000;
/** The shipped roles: restored on every load, so never deletable. `adhoc` is also never editable. */
export const BUILTIN_ROLE_IDS: readonly string[] = ['adhoc', 'factory-manager', 'sequence-manager', 'worker', 'reviewer', 'investigator'];

export interface RoleDefinition {
  /** Stable lowercase id; what a session's `factoryRoleId` stores. */
  id: string;
  name: string;
  /** Skill ids the role's brief points the session at. */
  skills: string[];
  write: RoleWriteScope;
  /** May this role create further sessions (session_create / factory_spawn)? */
  canSpawn: boolean;
  /** Text injected at the start of every session spawned with the role. */
  brief: string;
  /**
   * Foreign MCP tools (another server than Helm) a restricted role may call, as exact names or `prefix*`
   * patterns over `mcp__<server>__<tool>`. Default: none. Helm's own tools are never listed here.
   */
  mcpAllow?: string[];
  /** Absolute folders outside its worktree a `write: worktree` role may also write (a desktop staging dir, an evidence archive). Default none. */
  extraWriteRoots?: string[];
  /** A built-in the user changed: stored and kept over the shipped one until reset. Never set on custom roles. */
  customised?: true;
}

/**
 * A Factory is an INSTANCE: one manager with its workers, working a project toward
 * a target branch. A project can run many at once. A session belongs to at most
 * one (`SessionInfo.factoryId`); adhoc sessions belong to none.
 */
export interface Factory {
  id: string;
  projectId: string;
  name: string;
  /** The git repository the factory works in, fixed at creation (session/factory-repos.ts). Absent = the project's folder. */
  repoPath?: string;
  /** Branch workers' worktrees are cut from and merged back onto. */
  targetBranch: string;
  /** Cap on workers running at once in this factory. */
  maxWorkers: number;
  /** After a successful merge, Helm pushes targetBranch upstream. Only Helm ever pushes. */
  pushToRemote: boolean;
  /** The push URL of targetBranch's remote, recorded before any member exists. Helm pushes only to this URL: a remote repointed since is not pushed to. Cleared when targetBranch or pushToRemote changes. */
  pushUrl?: string;
  /** Open questions to the user (factory_ask): at most one per manager, oldest first. */
  asks?: FactoryPending[];
  /** The last few settled asks, oldest first (capped; see SETTLED_ASKS_KEPT). */
  settledAsks?: FactorySettledAsk[];
  /** Workers waiting for their manager to add workers to their plan, at most one per plan, oldest first (session/huddle-requests.ts). */
  huddleRequests?: FactoryHuddleRequest[];
  /** Blocked plans whose worker was closed while its worktree waits for the next one, at most one per plan, oldest first (factory_park). */
  parked?: FactoryParkedPlan[];
  /** Paused by the user: factory_spawn and factory_merge are refused; running workers carry on. Separate from the quota cap. */
  paused?: boolean;
  /** The last few merges Helm made (factory_merge), oldest first (capped; see MERGES_KEPT). */
  merges?: FactoryMerge[];
  /** Floor events with no other home (spawn, pause, push retry, refusals), oldest first (capped; see EVENTS_KEPT). */
  events?: FactoryEvent[];
  /** Sequences handed to the factory (factory_add_sequence, or a member spawned on one), de-duplicated. Counted after their members close (session/factory-sequences.ts). */
  sequenceIds?: string[];
  /** Keep the factory manager and sequence managers warm (session.keepWarm). Absent = off. */
  keepWarmManagers?: boolean;
  /** Keep every other member (workers, reviewers) warm. Absent = off. */
  keepWarmWorkers?: boolean;
  /** Per spawned role, the tools it may run, each with its own cap; set by the user (session/factory-tool-pools.ts). */
  toolPools?: FactoryToolPools;
  /** Per role, per tool: amber/red context limits that override the CLI type's own for this factory's members. Set only in the desktop UI. */
  contextLimits?: FactoryContextLimits;
  /** Plans landed per sequence between UAT rounds (session/factory-uat.ts); absent = DEFAULT_UAT_EVERY, 0 = no rounds. */
  uatEvery?: number;
  /** The user's project-specific UAT instructions, added to Helm's own round brief. */
  uatPrompt?: string;
  /** Per sequence id: plans landed since its last UAT round, and the plan its sequence manager marked as the round. */
  uatRounds?: Record<string, FactoryUatRound>;
}

export interface FactoryUatRound {
  landed: number;
  planId?: string;
}

/** role id → CLI type id → limits. Separate from toolPools: the FM has no pool, and an FM's pool edit must not touch the user's limits. */
export type FactoryContextLimits = Partial<Record<string, Partial<Record<string, ContextLimits>>>>;

/** Roles whose tools the user sets per factory; the factory manager's is chosen when it is started. */
export const FACTORY_POOL_ROLES = ['sequence-manager', 'worker', 'reviewer', 'investigator'] as const;
export type FactoryPoolRole = typeof FACTORY_POOL_ROLES[number];
export interface FactoryPoolTool {
  cliType: string;
  /** Live members of the role on this tool at most; 0 parks the tool. */
  max: number;
  /** When to use this tool for the role, written by the user; the spawner reads it before choosing (cliTypeId). */
  prompt?: string;
}
export type FactoryToolPools = Partial<Record<FactoryPoolRole, FactoryPoolTool[]>>;

/**
 * What the floor's event log shows. merge / conflict / ask / settle are derived from the merge and ask
 * lists (session/factory-event-log.ts); the rest are recorded in `Factory.events`, one point each.
 */
export const FACTORY_EVENT_KINDS = ['spawn', 'merge', 'conflict', 'ask', 'settle', 'pause', 'resume', 'pushRetry', 'sealBlock', 'closeRefused', 'trust', 'park', 'cancel'] as const;
export type FactoryEventKind = typeof FACTORY_EVENT_KINDS[number];

/** One line of the floor's event log. */
export interface FactoryEvent {
  at: number;
  kind: FactoryEventKind;
  /** One short line for the ticker. */
  text: string;
  /** The longer story (a refusal's reason, a push error), shown on hover. */
  detail?: string;
  sessionId?: string;
  planId?: string;
}

/** What happened to the push after a merge: pushed, failed, not the target branch (local), or pushToRemote off. */
export const FACTORY_PUSH_STATES = ['ok', 'failed', 'local', 'off'] as const;
export type FactoryPushState = typeof FACTORY_PUSH_STATES[number];

/** One merge factory_merge landed: the floor's "Recent merges" rail and push state. */
export interface FactoryMergeLanded {
  state: 'merged';
  from: string;
  into: string;
  /** Merge commit; empty when the branch had already landed and the merge only finished its cleanup. */
  sha: string;
  push: FactoryPushState;
  at: number;
  planId?: string;
  /** Why the push failed (failed), or why it was skipped (local). */
  error?: string;
}

/** A merge that stopped on a conflict: aborted, nothing changed. The parent's next landing of `from` replaces it. */
export interface FactoryMergeConflict {
  state: 'conflict';
  from: string;
  into: string;
  files: string[];
  at: number;
  planId?: string;
}

/** An entry of the factory's merge log: landed, or stopped on a conflict. */
export type FactoryMerge = FactoryMergeLanded | FactoryMergeConflict;

/** A question a factory manager or sequence manager is waiting on the user for. */
export interface FactoryPending {
  sessionId: string;
  roleId: string;
  question: string;
  at: number;
  why?: string;
  options?: string[];
}

/** A lead worker's open request for a huddle. Ends when answered, or when its plan or worker is gone. */
/** A blocked plan without a worker: its branch and worktree are kept as the worker left them. */
export interface FactoryParkedPlan {
  planId: string;
  /** The plan's P-id, what factory_spawn is called with. */
  plan: string;
  branch: string;
  /** What it is blocked on. */
  reason: string;
  at: number;
}

export interface FactoryHuddleRequest {
  planId: string;
  /** The plan's P-id, what factory_spawn is called with. */
  plan: string;
  /** The worker that asked. */
  sessionId: string;
  /** How many workers it still waits for. */
  workers: number;
  why: string;
  /** What there is to find out: notes in the plan's notebook. */
  noteIds: string[];
  at: number;
}

/**
 * A huddle as a session list shows it: one item for all its workers. The desktop has it in the factory
 * status, the phone on each worker's session row. It exists only while two or more workers are on the plan.
 */
export interface HuddleRecord {
  planId: string;
  /** The plan's P-id. */
  plan: string;
  /** The plan's title. */
  title: string;
  /** Its workers, the lead first. */
  sessionIds: string[];
}

/** A plan several workers are on. `askedBy` and `why` are absent when the manager started it unasked. */
export interface FactoryHuddle extends HuddleRecord {
  /** Name of the worker that leads. */
  lead: string;
  /** The lead included. */
  workers: number;
  askedBy?: string;
  why?: string;
}

/** A settled ask: when, and the manager's note of the answer, if it gave one. */
export interface FactorySettledAsk extends FactoryPending {
  settledAt: number;
  answer?: string;
}

/** A plan in the factory's intake: startable, and no sequence, session or operator task owns it yet. */
export interface FactoryIntakeItem {
  /** The P-id when the plan has one, else its UUID. */
  planId: string;
  title: string;
  /** The plans directory, so the floor can open it in plan mode. */
  dirPath: string;
  /** When the plan last changed state (it became startable), else when it was created. */
  queuedAt: number;
}

/**
 * What factory_status (MCP) and factory:status (IPC) return. Live state (activity dot,
 * mission, ETA, preview) is NOT repeated here: the UI joins on `sessionId` with the
 * session store.
 */
export interface FactoryStatus {
  factories: FactoryNode[];
}

/** One factory as the phone's Factory view shows it (factory_summary). */
export interface FactorySummary {
  factoryId: string;
  name: string;
  /** Paused by the user. Always sent: a phone reads its absence as a desktop too old to say, and offers no switch. */
  paused: boolean;
  /** The factory manager's session, when one is live: tapping the factory opens its chat. */
  fmSessionId?: string;
  sequencesDone: number;
  sequencesTotal: number;
  /** Each sequence's plans done / total (the per-sequence progress bar). */
  sequences: Array<{ id: string; title: string; done: number; total: number }>;
  /** Every live member (FM, SMs, workers, reviewers) with its plan and ETA window (epoch ms) for the phone's floor view. */
  members: FactorySummaryMember[];
  /** Open asks, oldest first. One per manager, so askId is the asker's session id; answering = a send to it. */
  asks: Array<{ askId: string; fromSessionId: string; fromRole: string; text: string; at: number }>;
}

export interface FactorySummaryMember {
  sessionId: string;
  name: string;
  roleId: string;
  /** The P-id when the plan has one, else its UUID. */
  planId?: string;
  planTitle?: string;
  /** A sequence manager's sequence (an id in `sequences`): the phone's SM progress bar. */
  sequenceId?: string;
  /** The activity dot's level (invariant 8: activity, not pipeline state). */
  activityLevel?: string;
  lastActiveAt?: number;
  /** The estimate's window: elapsed = now - etaStartedAt against etaAt - etaStartedAt. */
  etaStartedAt?: number;
  etaAt?: number;
}

export interface FactoryNode {
  id: string;
  projectId: string;
  name: string;
  targetBranch: string;
  maxWorkers: number;
  pushToRemote: boolean;
  keepWarmManagers?: boolean;
  keepWarmWorkers?: boolean;
  toolPools?: FactoryToolPools;
  contextLimits?: FactoryContextLimits;
  uatEvery?: number;
  uatPrompt?: string;
  uatRounds?: Record<string, FactoryUatRound>;
  /** Live sessions whose role writes in a worktree. */
  workerCount: number;
  /** Plans of the project that could be started now. */
  readyCount: number;
  /** Plans waiting for the factory manager to allocate them to a sequence (factory-status.ts intakeOf), oldest first. */
  intake: FactoryIntakeItem[];
  /** `intake.length`, for the header chip. */
  intakeCount: number;
  paused: boolean;
  /** The quota cap over the accounts its members bill to (session/quota-cap.ts, the rule factory_spawn obeys). Separate from `paused`. */
  cap: FactoryCap;
  /** Open asks, oldest first; empty when nobody is waiting. */
  asks: FactoryPending[];
  settledAsks: FactorySettledAsk[];
  /** Open huddle requests with the name of who asked, oldest first; absent when there are none. */
  huddleRequests?: Array<FactoryHuddleRequest & { askedBy: string }>;
  /** Parked plans to follow up, oldest first; absent when there are none. */
  parked?: FactoryParkedPlan[];
  /** Plans with a huddle at work; absent when there are none. */
  huddles?: FactoryHuddle[];
  /** Recent merges, oldest first. */
  merges: FactoryMerge[];
  /** The event log, newest first: derived merge/ask events plus the recorded ones (capped; see EVENTS_KEPT). */
  events: FactoryEvent[];
  /** Roots: the factory manager and any attached ad hoc sessions; the rest nest by who spawned whom. */
  members: MemberNode[];
  /** The factory's persisted sequence list (Factory.sequenceIds); with members' sequences it makes the board. */
  sequenceIds: string[];
  /** The project's directory, so the board can mirror its plans when no member holds one. */
  projectDir?: string;
}

/**
 * How much of a restricted role a CLI type can enforce: `full` (hooks installed, so the write/git gate runs),
 * `partial` (some of it, e.g. spawn arguments but no hooks) or `none` (advice only). Reported, never a gate.
 */
export type EnforcementLevel = 'full' | 'partial' | 'none';
export interface RoleEnforcement {
  level: EnforcementLevel;
  /** One line the UI can show beside the warning. */
  reason: string;
}
/** What factory:enforcement (IPC) returns: per CLI type id, per role id. */
export type RoleEnforcementTable = Record<string, { name: string; roles: Record<string, RoleEnforcement> }>;

/**
 * One subscription account as the Tools page shows it (factory:accounts): the provider and
 * login folder a CLI type bills to, its latest reading and the factory's cap verdict for it.
 * CLI types with no subscription quota (an API key, a plain shell) are in no account.
 */
export interface QuotaAccountView {
  provider?: 'claude' | 'codex';
  cliTypes: string[];
  reading: QuotaUsageReading | null;
  cap: QuotaCapVerdict;
}

/** Saved sessions per role id (factory:role-usage), for the "in use" warning before a delete. */
export type RoleUsage = Record<string, number>;

export interface MemberNode {
  sessionId: string;
  name: string;
  roleId: string;
  /** Present only when the session's role is not fully enforced on its CLI: the UI shows a warning. */
  roleEnforcement?: 'partial' | 'none';
  planId?: string;
  /** The sequence a sequence manager runs, when recorded. */
  sequenceId?: string;
  branch?: string;
  children: MemberNode[];
}

export const DEFAULT_MAX_WORKERS = 3;
export const DEFAULT_UAT_EVERY = 5;
export const MAX_UAT_EVERY = 100;
export const MAX_FACTORY_WORKERS = 16;

/** A session started with a role by the user (New session, or a new factory's manager): session_create's path. */
export interface RoleSessionParams {
  cliType: string;
  dirPath: string;
  roleId: string;
  initialPrompt?: string;
  /** Places the session in this factory; needs a factory role, e.g. factory-manager. */
  factoryId?: string;
}
