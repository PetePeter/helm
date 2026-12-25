/**
 * Shared renderer state types.
 *
 * Runtime state is owned by the Pinia app store. The `state` export is a
 * compatibility alias for non-Vue modules still being migrated.
 */

import type { PlanClaims } from './plans/plan-team.js';
import type { ActivityLevel, ContextUsageSample, SessionContextUsageSnapshot, SessionEta, SessionQuotaUsageSnapshot, UserPromptSource } from '../src/types/session.js';

export interface Session {
  id: string;
  name: string;
  cliType: string;
  processId: number;
  contextUsage?: SessionContextUsageSnapshot;
  /** Current activity dot level; main keeps it in sync and every window's record carries it. */
  activityLevel?: ActivityLevel;
  /** Estimated finish time the session reported. */
  eta?: SessionEta;
  /** CLI hooks are installed, so the dot follows hook-reported activity. */
  hooked?: boolean;
  quotaUsage?: SessionQuotaUsageSnapshot | null;
  contextHistory?: ContextUsageSample[];
  workingDir?: string;
  projectId?: string;
  projectPath?: string;
  title?: string;
  cliSessionName?: string;
  currentPlanId?: string;
  /** A factory worker's own branch, and the branch it joined a huddle on (session/huddle-members.ts). */
  factoryBranch?: string;
  factoryLeadBranch?: string;
  lastOutputAt?: number;
  windowId?: number;
  state?: string;
  /** Wall-clock epoch ms when this hub session was first spawned. */
  createdAt?: number;
  /** Wall-clock epoch ms of when the activity dot last left green. */
  lastActiveAt?: number;
  /** Epoch ms of the last prompt — the row timer counts from it. */
  lastPromptAt?: number;
  /** Epoch ms and source of the last actual user-submitted prompt. */
  lastUserPromptAt?: number;
  lastUserPromptSource?: UserPromptSource;
  /** Keep-warm is on until switched off (KeepWarmer pings the session). */
  keepWarm?: boolean;
  /** Remote Fleet peer that created this session, when spawned over the peer proxy. */
  createdByPeerId?: string;
  /** Remote row (`peer_attach`): this terminal views `sessionId` running on `peerId`. */
  remote?: { peerId: string; sessionId: string };
  /** True when deliberate closure is blocked until unlocked. */
  locked?: boolean;
  /** Hide from the local Session List while keeping the session alive. */
  hidden?: boolean;
  /** The CLI sits on a startup choice someone must answer. */
  blockedOn?: 'startup-prompt' | 'choice-prompt';
  frozen?: boolean;
  /** The session's mission TL;DR (docs/mission-statement.md). Untrusted when setBy is 'ai'. */
  mission?: { text: string; setBy: 'user' | 'ai'; setAt: number };
  /** Persisted mission-bar height in px. */
  missionBarHeight?: number;
  /** 'operator' marks the router-only "Helm" session (docs/voice-operator.md). */
  role?: 'operator';
  /** An API-tool session (Helm-hosted agent loop); its pane defaults to chat. */
  apiTool?: boolean;
  /** A ComfyUI session; its pane defaults to chat, with these composer choices. */
  comfyUiTool?: boolean;
  comfyUiProfiles?: Array<{ id: string; name: string; kind: 'image' | 'video'; supportsImageSize: boolean; maxReferenceImages: number }>;
  comfyUiImageSizes?: Array<{ id: string; name: string; width: number; height: number }>;
  /** A subagent session: hidden from the lists; its parent shows a 🔥 count. */
  subagentOf?: string;
  /** Subagents this session is waiting on (the 🔥 badge). */
  pendingSubagents?: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  canonicalPath: string;
  alternatePaths: string[];
}

export interface ButtonEvent {
  button: string;
  gamepadIndex: number;
  timestamp: number;
}

export interface AppState {
  currentScreen: string;
  sessions: Session[];
  activeSessionId: string | null;
  /** Most recent non-null selected session, even if an overlay temporarily deselects terminals. */
  recentSessionId: string | null;
  /** Previously selected session before the current/recent one. */
  lastSelectedSessionId: string | null;
  gamepadCount: number;
  eventLog: Array<{ time: string; event: string }>;
  cliTypes: string[];
  availableSpawnTypes: string[];
  cliBindingsCache: Record<string, Record<string, any>>;
/** Per-CLI tool config (paste mode, commands, etc.) — populated by initConfigCache. */
  cliToolsCache: Record<string, { submitSuffix?: string; [k: string]: any }>;
  /** Project registry shared by sidebar, settings, and planner surfaces. */
  projects: ProjectSummary[];
  settingsTab: string;
  /** Per-session pipeline state (idle, waiting, implementing, etc.) */
  sessionStates: Map<string, string>;
  /** Per-session activity level (active, inactive, idle) */
  sessionActivityLevels: Map<string, string>;
  /** Per-session last output timestamp (for elapsed timer) */
  lastOutputTimes: Map<string, number>;
  /** Per-session draft count cache */
  /** Per-session artifact count cache (version-agnostic — number of artifacts) */
  artifactCounts: Map<string, number>;
  /** Per-session plan coding count cache */
  planCodingCounts: Map<string, number>;
  /** Per-session plan startable count cache */
  planStartableCounts: Map<string, number>;
  /** Per-directory plan startable count (for dirs without active sessions) */
  planDirStartableCounts: Map<string, number>;
  /** Per-directory plan coding count */
  planDirCodingCounts: Map<string, number>;
  /** Per-directory plan blocked count */
  planDirBlockedCounts: Map<string, number>;
  /** Per-directory plan review count */
  planDirReviewCounts: Map<string, number>;
  /** Per-directory plan planning count */
  planDirPlanningCounts: Map<string, number>;
  /** Per-directory suggested plan count */
  planDirSuggestedCounts: Map<string, number>;
  /** Per-session working plan label (e.g. "🗺️ Auth refactor") */
  workingPlanLabels: Map<string, string>;
  /** Per-session working plan tooltip */
  workingPlanTooltips: Map<string, string>;
  /** Everyone on a session's working plan, only when several sessions share it. */
  workingPlanClaims: Map<string, PlanClaims>;
  /** Per-session pending pattern schedule time string (e.g. "9:00 PM") */
  pendingSchedules: Map<string, string>;
  /** Sessions whose terminal is currently in a grid window (the main window shows a placeholder). */
  gridSessions: Set<string>;
  /** Which grid each of those sessions is in, for the "Grid N" pill. */
  gridNumbers: Map<string, number>;
}

export { appState as state } from './stores/app.js';
