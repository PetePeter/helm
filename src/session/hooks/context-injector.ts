/**
 * ContextInjector — hook context, nudges and token-pressure reminders.
 *
 * Its injections are independently optional, SILENT when there is
 * nothing worth saying (null — the common case must be free):
 *
 * A. SessionStart injection — the session's claimed plan and pending
 *    handover note, out-of-band, directory-scoped, size-capped,
 *    logged. Nothing is preloaded wholesale.
 * B. UserPromptSubmit — the inter-session rules as additionalContext instead
 *    of prompt text (prompt with a [HELM_MSG] envelope),
 *    plus the hint-only suggester pointer, plus conditional nudges, plus the
 *    [HELM_MISSION] line on EVERY prompt (the deliberate exception to
 *    "silent when nothing to say": the mission must track the work, so the AI
 *    is asked each turn whether the direction changed).
 * C. Stop — the one-shot nudge. A claimed plan still open blocks the turn
 *    ONCE; the second Stop always passes.
 *    The cap is 1 by decision and is NOT configurable.
 * D. SubagentStart — memory recall for the subagent. The event carries no
 *    task text, so the parent's PreToolUse(Agent) prompt is queued and the
 *    next SubagentStart of that agent type is scored against it. In doubt
 *    there is no pointer: none beats a wrong one. Parent-scoped context (mission,
 *    todos, alerts) is withheld: the parent's prompt already sets the task.
 * E. Plan notes — the list after joining a plan or losing the context, then
 *    news, on SessionStart, prompts and PostToolUse. Never on Stop: a note is
 *    no reason to keep a session working.
 *
 *    With PostToolUse also the notes about the file that was read or edited.
 *
 * F. Plan chat — what the user wrote to the session's plan, whole and outside
 *    the total cap, on the same events as the notes. It is an instruction.
 *
 * Context pressure alerts are amber on each prompt and red on each hook
 * except SubagentStart (the subagent has its own context window).
 * Red can accompany StopFailure, but never blocks or retries the failed turn.
 *
 * All deps are injected read functions; this class owns only the
 * once-per-session ledgers. Fail-open lives in the receiver's catch — a
 * throwing dep degrades to no-op, never to a broken session.
 */

import { isAbsolute, resolve } from 'node:path';
import type { SessionInfo, SessionMission } from '../../types/session.js';
import { escalationOf, renderRolePrompt, renderRoleStart, TRASH_ROLE_LINE, type RoleContextInput } from './role-context.js';
import { encodeAdditionalContext, encodeStopBlock } from './hook-encoder.js';
import type { HookEvent } from './hook-normaliser.js';
import { touchedFiles } from './hook-tool-input.js';
import {
  resolveReminderDelivery,
  type ReminderDeliveryMode,
  type ReminderId,
} from '../reminder-delivery.js';
import { logger } from '../../utils/logger.js';
import { appendManifestoContext, formatManifestoContext } from '../artifact-context.js';
import type { ManifestoSnapshot } from '../artifact-manager.js';
import { contextLevel, type ContextLimits } from '../context-limits.js';
import { renderHookInjection, renderHookInjectionFor, withDisabledHookInjections, type HookInjectionId, type HookInjectionOverrides } from './hook-injections.js';
import { renderSessionEtaPrompt, renderSessionTodosPrompt, TODO_SOURCE_CAP_CHARS } from '../todo-context.js';
import { cleanText } from '../transcript-strip.js';
import { isUserNotice } from '../intersession-directive.js';
import type { SessionTodo } from '../../types/todo.js';

import type { PlanManager } from '../plan-manager.js';
import type { PlanChatFeed } from '../plan-chat/plan-chat-feed.js';
import type { FileNotes, UsedFile } from '../plan-notes/file-notes.js';
import type { PlanNoteFeed } from '../plan-notes/note-feed.js';
import type { PoolNotice } from '../plan-notes/note-deadlines.js';

type PlanHandovers = ReturnType<PlanManager['getHandovers']>;

/** Copilot drops the output of UserPromptSubmit, which returns before this is asked, and reads UserPromptTransformed. */
const PLAN_CHAT_EVENTS: ReadonlySet<string> = new Set(['SessionStart', 'UserPromptSubmit', 'UserPromptTransformed', 'PostToolUse']);

/** A claimed plan reduced to what a nudge names. */
export interface ClaimedPlanSummary {
  humanId?: string;
  title: string;
  status: string;
  /** The first claimant, which alone may settle a shared plan on Stop. */
  leadSessionId?: string;
}

export interface PlanCompletionSummary {
  humanId?: string;
  title: string;
}

export interface ContextInjectorDeps {
  /** Session lookup; null means the hook was uncorrelated — never nudge it. */
  getSession(helmSessionId: string): SessionInfo | null;
  getPlanHandovers?(sessionId: string): PlanHandovers;
  /** The notes shared between the sessions on a plan (docs/memory.md). */
  getPlanNotes?(sessionId: string): PlanNoteFeed | undefined;
  /** The notes about the files a session uses (docs/memory.md). */
  getFileNotes?(sessionId: string): FileNotes | undefined;
  /** What the user wrote to the session's plan (docs/plan-chat.md). */
  getPlanChat?(sessionId: string): PlanChatFeed | undefined;
  /** Notes the session holds too long, or lost for that (docs/memory.md). */
  getPoolNotices?(sessionId: string): PoolNotice[];
  /** The session's claimed plan, when one is claimed and not done. */
  getClaimedPlan(sessionId: string): ClaimedPlanSummary | null;
  /** A completed plan still awaiting this session's one-time completion notice. */
  getPlanCompletion?(sessionId: string, planId: string): PlanCompletionSummary | null;
  /** Resolve a notice after it was delivered or its plan was reopened/deleted. */
  onPlanCompletionNoticeResolved?(sessionId: string, planId: string): void;
  /** Startable (unclaimed, unblocked) plans in a directory. */
  getStartablePlans(dirPath: string, sessionId?: string): ClaimedPlanSummary[];
  /** Persistent artifact context; every selected manifesto is included. */
  getManifestos?(sessionId: string): ManifestoSnapshot[];
  /** Handover text pending across a compaction, when armed. */
  getHandover(sessionId: string): string | undefined;
  /** The handover just went out in SessionStart context; no paste needed. */
  onHandoverInjected?(sessionId: string): void;
  /**
   * The session's mission TL;DR. Absent dep = mission feature not wired (the
   * injector stays byte-identical to before); present and returning undefined
   * = no mission yet, and the AI is asked to set one.
   */
  getMission?(sessionId: string): SessionMission | undefined;
  /** The session's persistent checklist. Present even when empty so it survives context resets. */
  getTodos?(sessionId: string): SessionTodo[];
  /**
   * The operator's pending "call me when…" requests — the tldrs of its
   * `RING_ME_PREFIX` memories. Asked only for the operator, the one session
   * allowed to ring; SessionStart fires after every compaction, so the watch
   * survives the context it was made in.
   */
  getRingRequests?(sessionId: string): string[];
  /** The user spoke to an operator-started session directly: it now answers the user. */
  clearReportsTo?(sessionId: string): void;
  /** The operator's open task plans, one line each. Asked for the operator only. */
  getOpenTasks?(sessionId: string): string[];
  /** The hint-only suggester: tuple payload or null. Promise = the worker seam. */
  suggest(sessionId: string, prompt: string, projectId: string | null): Promise<string | null>;
  /** Reset no-repeat hints after a context reset. */
  resetSuggestions?(sessionId: string): void;
  /** Directory → project id, for pre-filtering suggester candidates. */
  getProjectIdForDirectory(dirPath: string, sessionId?: string): string | null;
  /**
   * G9: the user's per-reminder delivery mode from settings. Absent means
   * every reminder keeps its default — inject, as G4 already did. The hook
   * FIRING is the capability proof, so capability is always true here; mode
   * 'pty' means the prepend path owns the reminder and nothing is injected.
   */
  getReminderMode?(reminder: ReminderId): ReminderDeliveryMode | undefined;
  /** Last known token thresholds and editable injection templates. */
  getContextLimits?(session: SessionInfo): ContextLimits | undefined;
  getHookInjectionOverrides?(): HookInjectionOverrides;
  /**
   * What a factory session is told about its role (docs/software-factory.md). Null for an ad hoc
   * session and anything outside a factory: they get nothing new.
   */
  getRoleContext?(session: SessionInfo): RoleContextInput | null;
  /** The session's own temp folder, or null when it is not there (docs/session-temp-folder.md). */
  getSessionTempDir?(sessionId: string): string | null;
  /** The user's trash folder, made safe for a prompt; null when none is set (docs/trash-folder.md). */
  getTrashFolder?(): string | null;
  /** Injection ids the session's CLI type has switched off (cli-types.yaml disabledHookInjections). */
  getDisabledHookInjections?(session: SessionInfo): readonly string[];
}

/** One hook reply: 200 with a body the CLI reads, or null (send nothing). */
export type InjectorResponse = { statusCode: 200; body: Record<string, unknown> } | null;

// CLIs whose UserPromptSubmit command-hook output reaches the model. Copilot
// drops that event's output, so it keeps prepended rules; its separate
// userPromptTransformed event is used only for prompt-specific additions.
// Shared with hook-capability.ts: the delivery side must consult the SAME set
// before deciding the prepended rules header is redundant.
export const PROMPT_INJECTION_PROVIDERS = new Set(['claude', 'codex']);

/** Per-source cap: a source longer than this is truncated, not dropped. */
const SOURCE_CAP_CHARS = TODO_SOURCE_CAP_CHARS;
/** Whole-payload cap for any one injected context. */
const TOTAL_CAP_CHARS = 2500;
const PLAN_COMPLETION_TITLE_CAP_CHARS = 120;
const PLAN_COMPLETION_NOTICE_CAP_CHARS = 600;
/** A requested compact that never lands stops suspending todo/ETA bookkeeping after this. */
const COMPACT_PENDING_TTL_MS = 10 * 60_000;
/** Prompts between manifesto reminders: often enough to matter, rare enough not to be noise. */
const MANIFESTO_REMINDER_PROMPTS = 10;
/** A non-empty todo list gets a quiet refresh after this many prompts without a compaction signal. */
const TODO_REFRESH_PROMPTS = 10;
/** Stop blocks allowed per session inside the window before Stop passes unblocked: a CLI
 *  that keeps re-stopping is not listening, and blocking it further only wedges it. */
const STOP_BLOCK_LIMIT = 10;
const STOP_BLOCK_WINDOW_MS = 2 * 60_000;
/** Each CLI's subagent-spawning tool. Claude: "Task" is Agent's pre-rename
 *  spelling. Codex documents spawn_agent, but 0.178 sends it with the tool's
 *  namespace joined on. Copilot: task (camelCase hooks). */
const SUBAGENT_TOOLS: Record<HookEvent['cli'], ReadonlySet<string>> = {
  claude: new Set(['Agent', 'Task']),
  codex: new Set(['spawn_agent', 'collaborationspawn_agent']),
  copilot: new Set(['task']),
};
/** Copilot's built-in agent that never sends subagentStart: queued, its task
 *  would wait for an agent that is not coming. */
const COPILOT_SILENT_AGENT = 'general-purpose';
/** Argument keys that may carry the subagent's task text, most specific first.
 *  Codex and Copilot do not document theirs, so take the first non-empty one. */
const SUBAGENT_PROMPT_KEYS = ['prompt', 'message', 'task', 'instructions', 'description'];
/** Argument keys that name the kind of agent: Claude's, then Copilot's. */
const SUBAGENT_TYPE_KEYS = ['subagent_type', 'agent_type'];
/** The type a spawn runs as when it names none. Codex never names one, so its
 *  spawns stay untyped and are matched by order alone. */
const DEFAULT_AGENT_TYPE: Record<HookEvent['cli'], string | null> = {
  claude: 'general-purpose',
  codex: null,
  copilot: 'general-purpose',
};
/** Codex encrypts spawn_agent's message (a Fernet token): no text to search with. */
const ENCRYPTED_TEXT = /^gAAAA[\w-]{40,}={0,2}$/;
/** Queued spawn prompts kept per session — a denied spawn never starts, so bound the leak. */
const SUBAGENT_PROMPT_QUEUE_CAP = 8;

/** One spawn waiting for its SubagentStart. Without text it still takes its
 *  turn, so that its start does not use up the next spawn's task. */
interface QueuedSpawn {
  text: string | null;
  agentType: string | null;
}

function firstText(input: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() && !ENCRYPTED_TEXT.test(value.trim())) return value;
  }
  return null;
}

function truncate(text: string, cap: number): string {
  return text.length <= cap ? text : text.slice(0, cap - 1) + '…';
}

interface TodoPromptPart {
  text: string;
  stamp: string;
  includesGuidance: boolean;
}

interface EtaPromptPart {
  text: string;
  stamp: string;
}

interface PlanNotesPart {
  text: string;
  /** The part went out: only now does the session count as told. */
  sent(): void;
}

interface PromptReminderParts {
  todo?: TodoPromptPart;
  eta?: EtaPromptPart;
}

function todoStamp(todos: readonly SessionTodo[]): string {
  return JSON.stringify(todos.map(todo => [todo.id, todo.text, todo.status]));
}

function todoStopStateStamp(todos: readonly SessionTodo[]): string {
  return JSON.stringify(todos.filter(todo => todo.status === 'open').map(todo => todo.id).sort());
}

function etaStamp(session: SessionInfo, now = Date.now()): string {
  const eta = session.eta;
  return eta ? JSON.stringify({ eta, overdue: now >= eta.at }) : 'none';
}

export class ContextInjector {
  private readonly deps: ContextInjectorDeps;
  /** Per-session ledger of one-shot nudges already delivered. */
  private readonly nudged = new Map<string, Set<string>>();
  /** The one-shot Stop ledger: a session is nudged at most once. CAP = 1. */
  private readonly stopNudged = new Set<string>();
  /** Stop todo and ETA reminders keep their state keys and share one per-message allowance. */
  private readonly stopTodosNudged = new Map<string, string>();
  /** Observed ID/status state, so waiting/open transitions re-arm the last list reminder. */
  private readonly stopTodoStateSeen = new Map<string, string>();
  private readonly stopEtaNudged = new Map<string, number>();
  private readonly stopTodoEtaNudgedPrompt = new Map<string, number>();
  /** Recent Stop-block times per session, epoch ms — the breaker's window. */
  private readonly stopBlocks = new Map<string, number[]>();
  /** Spawns awaiting their SubagentStart, oldest first, per session. */
  private readonly subagentSpawns = new Map<string, QueuedSpawn[]>();
  /** Last context reset (SessionStart compact/clear or PreCompact) per session, epoch ms. */
  private readonly contextResetAt = new Map<string, number>();
  /** Per session: the manifesto versions last seen, and prompts since they changed. */
  private readonly manifestoWatch = new Map<string, { stamp: string; prompts: number }>();
  /** Todo and ETA prompt blocks last fully delivered to the model. */
  private readonly todoPromptSeen = new Map<string, { stamp: string; prompt: number }>();
  private readonly etaPromptSeen = new Map<string, string>();
  /** Todo guidance is useful once per context lifetime, regardless of list changes. */
  private readonly todoGuidanceSeen = new Set<string>();
  /** UserPromptSubmit generations, including Copilot's dropped-output event. */
  private readonly promptGenerations = new Map<string, number>();
  /** A compact hook has been observed; the next context is refreshed by that event. */
  private readonly compactSignalsSeen = new Set<string>();
  /** Expired compact requests that never produced a compact signal, per session. */
  private readonly expiredCompactResetAt = new Map<string, number>();

  constructor(deps: ContextInjectorDeps) {
    this.deps = deps;
  }

  /** Template overrides for this session, with its CLI's disabled injections blanked. */
  private overrides(session: SessionInfo): HookInjectionOverrides {
    return withDisabledHookInjections(this.deps.getHookInjectionOverrides?.(), this.deps.getDisabledHookInjections?.(session));
  }

  private enabled(session: SessionInfo, id: HookInjectionId): boolean {
    return !this.deps.getDisabledHookInjections?.(session).includes(id);
  }

  /** Who this session asks (null: interactive). Decided once, in role-context's escalationOf. */
  private askWho(session: SessionInfo): string | null {
    return escalationOf(this.deps.getRoleContext?.(session) ?? null);
  }

  private injection(session: SessionInfo, id: HookInjectionId, values: Record<string, string | number | undefined> = {}): string {
    return renderHookInjectionFor(id, this.askWho(session), values, this.overrides(session));
  }

  private nextPromptGeneration(sessionId: string): number {
    const next = (this.promptGenerations.get(sessionId) ?? 0) + 1;
    this.promptGenerations.set(sessionId, next);
    return next;
  }

  private resetPromptReminderState(sessionId: string): void {
    this.todoPromptSeen.delete(sessionId);
    this.etaPromptSeen.delete(sessionId);
    this.todoGuidanceSeen.delete(sessionId);
  }

  private noteStopTodoState(sessionId: string, todos: readonly SessionTodo[]): void {
    const stamp = todoStopStateStamp(todos);
    const previous = this.stopTodoStateSeen.get(sessionId);
    if (previous !== undefined && previous !== stamp) this.stopTodosNudged.delete(sessionId);
    this.stopTodoStateSeen.set(sessionId, stamp);
  }

  /** API reset paths inject todo/ETA context outside the hook response. Mark it only after the host confirms the reset committed. */
  recordApiResetContextDelivered(sessionId: string): void {
    const session = this.deps.getSession(sessionId);
    if (!session) return;
    this.forgetPlanContext(sessionId);
    const overrides = this.overrides(session);
    const todos = this.deps.getTodos?.(sessionId);
    if (todos) {
      const prompt = renderSessionTodosPrompt(todos, overrides, this.askWho(session), true, SOURCE_CAP_CHARS);
      if (prompt) {
        this.todoPromptSeen.set(sessionId, {
          stamp: todoStamp(todos),
          prompt: this.promptGenerations.get(sessionId) ?? 0,
        });
        this.todoGuidanceSeen.add(sessionId);
      }
    }
    if (renderSessionEtaPrompt(overrides)) this.etaPromptSeen.set(sessionId, etaStamp(session));
  }

  /** A closed session takes its ledgers with it. */
  forgetSession(sessionId: string): void {
    this.nudged.delete(sessionId);
    this.stopNudged.delete(sessionId);
    this.stopTodosNudged.delete(sessionId);
    this.stopTodoStateSeen.delete(sessionId);
    this.stopEtaNudged.delete(sessionId);
    this.stopTodoEtaNudgedPrompt.delete(sessionId);
    this.stopBlocks.delete(sessionId);
    this.contextResetAt.delete(sessionId);
    this.manifestoWatch.delete(sessionId);
    this.resetPromptReminderState(sessionId);
    this.promptGenerations.delete(sessionId);
    this.compactSignalsSeen.delete(sessionId);
    this.expiredCompactResetAt.delete(sessionId);
    this.subagentSpawns.delete(sessionId);
  }

  /** Route one normalised hook event, or null when there is nothing to say. */
  async respond(event: HookEvent): Promise<InjectorResponse> {
    if (!event.helmSessionId) return null;
    const session = this.deps.getSession(event.helmSessionId);
    if (!session) return null;

    const startSource = event.source?.toLowerCase();
    const isFreshContextStart = event.event === 'SessionStart'
      && ['startup', 'clear', 'compact'].includes(startSource ?? '');
    const isCompactionSignal = event.event === 'PreCompact'
      || (event.event === 'SessionStart' && startSource === 'compact');
    if (event.event === 'PreCompact' || isFreshContextStart) {
      this.deps.resetSuggestions?.(session.id);
      this.contextResetAt.set(session.id, Date.now());
      this.resetPromptReminderState(session.id);
      this.expiredCompactResetAt.delete(session.id);
    }
    // Only a resume keeps what was said before; an unknown source must not cost the session its notes.
    if (event.event === 'PreCompact' || (event.event === 'SessionStart' && startSource !== 'resume')) {
      this.forgetPlanContext(session.id);
    }
    if (isCompactionSignal) this.compactSignalsSeen.add(session.id);

    if (event.event === 'PreToolUse') this.queueSubagentSpawn(event, session.id);
    // A spawn still waiting at the next prompt was denied or failed.
    if (event.event === 'UserPromptSubmit' && !event.agentId) this.subagentSpawns.delete(session.id);
    if (event.event === 'SubagentStart') return this.respondSubagentStart(event, session);

    let response: InjectorResponse;
    switch (event.event) {
      case 'SessionStart':
        response = this.respondSessionStart(event, session);
        break;
      case 'UserPromptSubmit':
        this.nextPromptGeneration(session.id);
        // Copilot discards this event's command output. Its supported
        // userPromptTransformed event carries the per-prompt injection.
        if (event.cli === 'copilot') {
          const alert = this.contextAlert(session, false);
          return alert ? { statusCode: 200, body: encodeAdditionalContext(event, alert) } : null;
        }
        response = await this.respondUserPrompt(event, session, this.promptGenerations.get(session.id) ?? 0);
        break;
      case 'UserPromptTransformed':
        response = await this.respondUserPrompt(event, session, this.promptGenerations.get(session.id) ?? 0);
        break;
      case 'PostToolUse':
        response = await this.respondToolUse(event, session);
        break;
      case 'Stop':
        response = this.respondStop(event, session);
        break;
      default:
        response = null;
        break;
    }
    // The reply to a subagent's hook goes to the subagent.
    if (PLAN_CHAT_EVENTS.has(event.event) && !event.agentId) {
      const chat = this.planChatPart(session.id);
      if (chat) response = this.attachAlert(event, response, chat);
    }
    const alert = event.event === 'UserPromptSubmit' || event.event === 'UserPromptTransformed'
      ? null
      : this.contextAlert(session, false);
    return alert ? this.attachAlert(event, response, alert) : response;
  }

  // -- A. SessionStart: plan + handover ---------------------------

  private respondSessionStart(event: HookEvent, session: SessionInfo): InjectorResponse {
    // Manifesto context and any already-pending handover travel together, but
    // keep the whole persistent section ahead of capped incidental context.
    const parts: string[] = session.role === 'operator' ? [this.injection(session, 'operatorMantra')] : [];
    // Standing instructions lead: the total cap drops trailing sources first.
    const roleContext = this.deps.getRoleContext?.(session);
    const instructions = this.injection(session, 'sessionInstructions').trim();
    // User-authored rules, so only the whole-payload cap applies.
    if (instructions) parts.push(truncate(instructions, TOTAL_CAP_CHARS));
    // A factory session's role: brief and place in the tree, again after every compaction and clear.
    // It is the session's whole job, so like a manifesto it is reserved space, never cut.
    const trashPath = this.deps.getTrashFolder?.();
    const trashText = trashPath ? this.injection(session, 'trashFolder', { path: trashPath }).trim() : '';
    const roleText = roleContext ? [renderRoleStart(roleContext), trashText && TRASH_ROLE_LINE].filter(Boolean).join('\n') : '';
    if (roleText) parts.push(roleText);
    const tempDir = this.deps.getSessionTempDir?.(session.id);
    const tempText = tempDir ? this.injection(session, 'sessionTemp', { path: tempDir }).trim() : '';
    if (tempText) parts.push(tempText);
    if (trashText) parts.push(trashText);
    const formattedManifesto = formatManifestoContext(this.deps.getManifestos?.(session.id) ?? []);
    const manifestoContext = formattedManifesto ? this.injection(session, 'manifestoContext', { content: formattedManifesto }) : '';
    const plan = this.deps.getClaimedPlan(session.id);
    if (plan) {
      parts.push(
        truncate(
          this.injection(session, 'workingPlan', { humanId: plan.humanId ?? 'P-?', title: plan.title, status: plan.status }),
          SOURCE_CAP_CHARS,
        ),
      );
    }
    const afterPlan = parts.filter(Boolean).length;
    // Open tasks lead: the total cap drops trailing sources first, and a
    // dropped task is an ask the operator silently stops chasing.
    const tasks = session.role === 'operator' ? this.deps.getOpenTasks?.(session.id) ?? [] : [];
    if (tasks.length > 0) {
      parts.push(truncate(
        this.injection(session, 'openTasks', { tasks: tasks.join('; ') }),
        SOURCE_CAP_CHARS,
      ));
    }
    // Leads the non-operator sources: without it the session answers a user
    // who is not watching instead of the operator that is waiting.
    if (session.reportsTo) {
      parts.push(
        this.injection(session, 'reportsTo', { sessionId: session.reportsTo }),
      );
    }
    const mission = this.deps.getMission?.(session.id);
    if (mission) parts.push(truncate(this.injection(session, 'missionStart', { text: mission.text }), SOURCE_CAP_CHARS));
    const todos = this.deps.getTodos?.(session.id);
    const startPrompt = this.promptGenerations.get(session.id) ?? 0;
    let startReminderParts: PromptReminderParts = {};
    if (todos && !this.compactPending(session)) {
      startReminderParts = this.promptReminderParts(session, startPrompt, todos);
      if (startReminderParts.todo) parts.push(startReminderParts.todo.text);
      if (startReminderParts.eta) parts.push(truncate(startReminderParts.eta.text, SOURCE_CAP_CHARS));
    }
    const rings = session.role === 'operator' ? this.deps.getRingRequests?.(session.id) ?? [] : [];
    if (rings.length > 0) {
      parts.push(truncate(
        this.injection(session, 'ringRequests', { requests: rings.join('; ') }),
        SOURCE_CAP_CHARS,
      ));
    }
    const planNotes = this.planNotesPart(session);
    if (planNotes) parts.push(planNotes.text);
    const completionNotices = this.planCompletionNotices(session);
    parts.push(...completionNotices.map(notice => notice.text));
    const handover = this.deps.getHandover(session.id);
    // A disabled handover renders '' and stays pending rather than being marked delivered.
    const handoverText = handover ? this.injection(session, 'handover', { content: handover }) : '';
    const persistentContext = appendManifestoContext(
      handoverText || undefined,
      manifestoContext,
    );
    const persistentPart = persistentContext
      ? (manifestoContext ? persistentContext : truncate(persistentContext, SOURCE_CAP_CHARS))
      : '';
    if (persistentPart) parts.unshift(persistentPart);
    const kept = parts.filter(Boolean);
    // Persistent context (manifesto and pending handover), the role block and the two folder
    // notes get their own budget, leaving the ordinary allowance intact for other context sources.
    const protectedLength = persistentPart.length + (persistentPart ? 1 : 0) + (roleText ? roleText.length + 1 : 0) + (tempText ? tempText.length + 1 : 0) + (trashText ? trashText.length + 1 : 0);
    // Select exactly the same prefix before spending the separate handover budget.
    const selected = cappedParts(kept, protectedLength + TOTAL_CAP_CHARS);
    let planHandoverInserted = false;
    if (this.deps.getPlanHandovers && this.enabled(session, 'planHandovers')) {
      let notes = '';
      try {
        notes = formatPlanHandovers(this.deps.getPlanHandovers(session.id), this.overrides(session));
      } catch (error) {
        logger.warn('[HookInject] Could not load plan handovers', { sessionId: session.id, error });
      }
      if (notes) {
        selected.splice(afterPlan + (persistentPart ? 1 : 0), 0, notes);
        planHandoverInserted = true;
      }
    }
    this.markPromptReminderParts(session.id, startPrompt, startReminderParts, selected);
    const completionNoticeStart = kept.length - completionNotices.length + (planHandoverInserted ? 1 : 0);
    this.resolvePlanCompletionNotices(session, completionNotices, selected, completionNoticeStart);
    if (planNotes && selected.includes(planNotes.text)) planNotes.sent();
    if (!selected.length) return null;
    const context = selected.join('\n');
    if (handoverText && selected.includes(persistentPart)) this.deps.onHandoverInjected?.(session.id);
    logger.info(
      `[HookInject] SessionStart session=${session.id} (${session.name}): ` +
        `${selected.length} source(s), ${context.length} chars`,
    );
    return { statusCode: 200, body: encodeAdditionalContext(event, context) };
  }

  // -- D. SubagentStart: memory recall from the parent's Agent prompt -------

  private queueSubagentSpawn(event: HookEvent, sessionId: string): void {
    if (!event.toolName || !SUBAGENT_TOOLS[event.cli]?.has(event.toolName)) return;
    const input = event.toolInput ?? {};
    const agentType = firstText(input, SUBAGENT_TYPE_KEYS) ?? DEFAULT_AGENT_TYPE[event.cli];
    if (event.cli === 'copilot' && agentType === COPILOT_SILENT_AGENT) return;
    const text = firstText(input, SUBAGENT_PROMPT_KEYS)
      ?? firstText(input, ['task_name'])?.replace(/_/g, ' ')
      ?? null;
    const queue = this.subagentSpawns.get(sessionId) ?? [];
    queue.push({ text, agentType });
    if (queue.length > SUBAGENT_PROMPT_QUEUE_CAP) queue.shift();
    this.subagentSpawns.set(sessionId, queue);
  }

  /**
   * Take the oldest spawn of the starting agent's type, else the oldest without
   * a type (Codex only). A spawn of another known type belongs to another agent
   * and is left waiting.
   */
  private takeSubagentSpawn(sessionId: string, agentType: string | undefined): QueuedSpawn | null {
    const queue = this.subagentSpawns.get(sessionId) ?? [];
    let index = agentType ? queue.findIndex((spawn) => spawn.agentType === agentType) : -1;
    if (index < 0) index = queue.findIndex((spawn) => spawn.agentType === null);
    return index < 0 ? null : queue.splice(index, 1)[0];
  }

  private async respondSubagentStart(event: HookEvent, session: SessionInfo): Promise<InjectorResponse> {
    const prompt = this.takeSubagentSpawn(session.id, event.agentType)?.text;
    if (!prompt) return null;
    const projectId = session.workingDir ? this.deps.getProjectIdForDirectory(session.workingDir, session.id) : null;
    const pointer = await this.suggest(session.id, prompt, projectId);
    logger.debug(`[HookInject] SubagentStart session=${session.id} agent=${event.agentType ?? '?'}`);
    return this.pointerResponse(event, session, pointer);
  }

  // -- B/C/E. UserPromptSubmit: rules, suggester pointer, nudges ------------

  private async respondUserPrompt(
    event: HookEvent,
    session: SessionInfo,
    promptGeneration: number,
  ): Promise<InjectorResponse> {
    if (event.event === 'UserPromptTransformed') {
      if (event.cli !== 'copilot' || typeof event.transformedPrompt !== 'string') return null;
      const reminders = this.promptReminderParts(session, promptGeneration);
      const completionNotices = this.planCompletionNotices(session);
      const parts = [
        reminders.todo?.text,
        reminders.eta?.text,
        this.contextAlert(session, true),
      ].filter(
        (part): part is string => !!part,
      );
      const planNotes = this.planNotesPart(session);
      if (planNotes) parts.push(planNotes.text);
      parts.push(...completionNotices.map(notice => notice.text));
      if (!parts.length) return null;
      const completionNoticeStart = parts.length - completionNotices.length;
      const selected = cappedParts(parts, TOTAL_CAP_CHARS);
      this.markPromptReminderParts(session.id, promptGeneration, reminders, selected);
      this.resolvePlanCompletionNotices(session, completionNotices, selected, completionNoticeStart);
      if (planNotes && selected.includes(planNotes.text)) planNotes.sent();
      return { statusCode: 200, body: encodeAdditionalContext(event, selected.join('\n')) };
    }
    if (!PROMPT_INJECTION_PROVIDERS.has(event.cli)) return null;
    const hookCanCarryStandingRules = PROMPT_INJECTION_PROVIDERS.has(event.cli);
    const context = await this.userPromptContext(
      session,
      event.prompt ?? '',
      () => true,
      true,
      hookCanCarryStandingRules,
      promptGeneration,
    );
    return context ? { statusCode: 200, body: encodeAdditionalContext(event, context) } : null;
  }

  /**
   * Hint on what the human wrote. The Helm envelope, injected rule blocks and
   * system reminders are mostly ids and JSON keys: left in, they out-vote the
   * body on partial BM25 matches. Same strip the transcript compactor uses.
   */
  private suggest(sessionId: string, prompt: string, projectId: string | null): Promise<string | null> {
    return this.deps.suggest(sessionId, cleanText(prompt), projectId);
  }

  private pointerResponse(event: HookEvent, session: SessionInfo, pointer: string | null): InjectorResponse {
    const text = pointer ? this.injection(session, 'suggestionPointer', { content: pointer }) : '';
    return text ? { statusCode: 200, body: encodeAdditionalContext(event, text) } : null;
  }

  /**
   * The per-prompt context as plain text — the CLI hook reply encodes it, an
   * API-tool session appends it to its user message. Null = nothing to say.
   * `tools` = what the session can actually call: a hint whose tool it lacks
   * is dropped, because a small model will burn turns hunting for that tool.
   */
  async promptContext(sessionId: string, prompt: string, tools?: ReadonlySet<string>): Promise<string | null> {
    const session = this.deps.getSession(sessionId);
    if (!session) return null;
    const promptGeneration = this.nextPromptGeneration(sessionId);
    const context = await this.userPromptContext(
      session,
      prompt,
      tools ? (tool) => tools.has(tool) : () => true,
      true,
      true,
      promptGeneration,
    );
    return [context, this.planChatPart(sessionId)].filter(Boolean).join('\n\n') || null;
  }

  private async userPromptContext(
    session: SessionInfo,
    prompt: string,
    can: (tool: string) => boolean = () => true,
    includePromptAlert = false,
    hookCanCarryStandingRules = true,
    promptGeneration = this.promptGenerations.get(session.id) ?? 0,
  ): Promise<string | null> {
    const parts: string[] = [];

    // The user reaching an operator-started session themselves on the phone
    // takes it over: from now on it answers them, not the operator.
    // A broadcast notice asks for no reply, so it gets no reply rules and takes nothing over.
    const notice = isUserNotice(prompt);
    if (!notice && session.reportsTo && prompt.includes('"fromSessionId":"mobile:')) {
      this.deps.clearReportsTo?.(session.id);
    }

    // The rules ride along with the message they govern — a prompt that is
    // not an inter-session envelope gets no rules block. G9: only when the
    // reminder's delivery resolves to hook; 'pty' leaves them to the prepend,
    // 'off' suppresses them, so one message never carries both forms.
    const mode = (reminder: ReminderId) => this.deps.getReminderMode?.(reminder);
    if (!notice && prompt.includes('[HELM_MSG')) {
      const mobileOrigin = prompt.includes('"fromSessionId":"mobile:');
      const remoteRulesOnHook = resolveReminderDelivery('remoteChatInstruction', mode('remoteChatInstruction'), hookCanCarryStandingRules).channel === 'hook';
      if (
        mobileOrigin && session.interactionChannel === 'remote' && can('chat_send') && remoteRulesOnHook
      ) {
        parts.push(this.injection(session, 'remoteChatRules'));
      } else if (can('chat_send') && resolveReminderDelivery('helmMsgRules', mode('helmMsgRules'), hookCanCarryStandingRules).channel === 'hook') {
        parts.push(this.injection(session, 'helmMsgRules'));
      }
    }

    // Mission rides on every prompt, right after the rules so the payload cap
    // (which drops trailing parts first) never cuts it. Hook-only by design: it
    // has no prepend twin, so it is not a G9 ReminderId (docs/mission-statement.md).
    // Without session_mission_set the mission is a fact to read, not an instruction.
    if (this.deps.getMission) {
      const mission = this.deps.getMission(session.id);
      if (can('session_mission_set')) {
        parts.push(mission
          ? this.injection(session, 'missionPromptCurrent', { text: mission.text })
          : this.injection(session, 'missionPromptUnset'));
      } else if (mission) parts.push(this.injection(session, 'missionStart', { text: mission.text }));
    }

    const roleContext = this.deps.getRoleContext?.(session);
    if (roleContext) parts.push(renderRolePrompt(roleContext));

    const reminders = this.promptReminderParts(session, promptGeneration);
    if (reminders.todo) parts.push(reminders.todo.text);
    if (reminders.eta) parts.push(reminders.eta.text);

    const manifestoReminder = can('artifact_update') && !this.compactPending(session) ? this.manifestoReminder(session) : null;
    if (manifestoReminder) {
      parts.push(manifestoReminder);
    }

    const projectId = session.workingDir ? this.deps.getProjectIdForDirectory(session.workingDir, session.id) : null;
    const pointer = await this.suggest(session.id, prompt, projectId);
    if (pointer && can('skill_get')) parts.push(this.injection(session, 'suggestionPointer', { content: pointer }));

    const nudge = this.oneShotNudges(session, can);
    if (nudge) parts.push(nudge);

    const alert = this.contextAlert(session, includePromptAlert);
    if (alert) parts.unshift(alert);
    // Another hook may have delivered a note or notice while this one awaited the suggester.
    // Read both immediately before selecting and acknowledging context.
    const planNotes = can('memory_get') ? this.planNotesPart(session) : null;
    if (planNotes) parts.push(planNotes.text);
    const completionNotices = this.planCompletionNotices(session);
    parts.push(...completionNotices.map(notice => notice.text));
    const kept = parts.filter(Boolean);
    if (kept.length === 0) return null;
    const completionNoticeStart = kept.length - completionNotices.length;
    const selected = cappedParts(kept, TOTAL_CAP_CHARS);
    this.markPromptReminderParts(session.id, promptGeneration, reminders, selected);
    this.resolvePlanCompletionNotices(session, completionNotices, selected, completionNoticeStart);
    if (planNotes && selected.includes(planNotes.text)) planNotes.sent();
    const context = selected.join('\n');
    logger.debug(
      `[HookInject] UserPromptSubmit session=${session.id}: ${kept.length} part(s), ${context.length} chars`,
    );
    return context;
  }

  // -- E. Plan notes --------------------------------------------------------

  private async respondToolUse(event: HookEvent, session: SessionInfo): Promise<InjectorResponse> {
    // The reply to a subagent's hook goes to the subagent, so the session would count as told without knowing.
    if (event.agentId) return null;
    const usedFiles = await this.lookUpFiles(event, session);
    // Nothing may be awaited from here on, or two hooks could tell the same.
    const planNotes = this.planNotesPart(session);
    planNotes?.sent();
    const fileNotes = this.fileNotesPart(session, usedFiles, SOURCE_CAP_CHARS - (planNotes ? planNotes.text.length + 1 : 0));
    fileNotes?.sent();
    const text = [planNotes?.text, fileNotes?.text].filter(Boolean).join('\n');
    return text ? { statusCode: 200, body: encodeAdditionalContext(event, text) } : null;
  }

  private async lookUpFiles(event: HookEvent, session: SessionInfo): Promise<UsedFile[]> {
    try {
      const files = touchedFiles(event);
      if (files.length === 0 || !this.enabled(session, 'fileNotes')) return [];
      const base = event.cwd ?? session.workingDir;
      const absolute = files.filter(file => base || isAbsolute(file)).map(file => resolve(base ?? '', file));
      return await this.deps.getFileNotes?.(session.id)?.lookUp(session.id, absolute) ?? [];
    } catch (error) {
      logger.warn('[HookInject] Could not look up the notes about a file', { sessionId: session.id, error });
      return [];
    }
  }

  private fileNotesPart(session: SessionInfo, used: readonly UsedFile[], budget: number): PlanNotesPart | null {
    try {
      const notes = this.deps.getFileNotes?.(session.id);
      if (!notes || (used.length === 0 && !notes.hasWaiting(session.id))) return null;
      const wrapper = this.injection(session, 'fileNotes');
      if (!wrapper.trim()) return null;
      const part = notes.render(session.id, used, budget - wrapper.length);
      return part ? { text: this.injection(session, 'fileNotes', { content: part.text }), sent: () => part.sent() } : null;
    } catch (error) {
      logger.warn('[HookInject] Could not load the notes about a file', { sessionId: session.id, error });
      return null;
    }
  }

  /** The user's messages this session is due. They count as told, so call it only for a reply that goes out. */
  private planChatPart(sessionId: string): string | null {
    try {
      const block = this.deps.getPlanChat?.(sessionId)?.next(sessionId);
      block?.sent();
      return block?.text ?? null;
    } catch (error) {
      logger.warn('[HookInject] Could not load the plan conversation', { sessionId, error });
      return null;
    }
  }

  private forgetPlanContext(sessionId: string): void {
    this.deps.getPlanNotes?.(sessionId)?.forget(sessionId);
    this.deps.getFileNotes?.(sessionId)?.forget(sessionId);
    this.deps.getPlanChat?.(sessionId)?.forget(sessionId);
  }

  /** All a session is due about its plans' notes: first what it has to act on, then the notes. */
  private planNotesPart(session: SessionInfo): PlanNotesPart | null {
    const parts = [this.poolNoticesPart(session), this.planNoteListPart(session)].filter(part => part !== null);
    if (parts.length === 0) return null;
    return { text: parts.map(part => part.text).join('\n'), sent: () => { for (const part of parts) part.sent(); } };
  }

  private poolNoticesPart(session: SessionInfo): PlanNotesPart | null {
    try {
      const chosen: Array<{ text: string; notice: PoolNotice }> = [];
      for (const notice of this.deps.getPoolNotices?.(session.id) ?? []) {
        const text = this.injection(session, notice.id, notice.values).trim();
        // What does not fit is still due at the next hook.
        if (text && [...chosen.map(item => item.text), text].join('\n').length <= SOURCE_CAP_CHARS) chosen.push({ text, notice });
      }
      if (chosen.length === 0) return null;
      return { text: chosen.map(item => item.text).join('\n'), sent: () => { for (const { notice } of chosen) notice.sent(); } };
    } catch (error) {
      logger.warn('[HookInject] Could not load note pool notices', { sessionId: session.id, error });
      return null;
    }
  }

  /** The plan notes this session is due, as one part of at most the per-source cap. */
  private planNoteListPart(session: SessionInfo): PlanNotesPart | null {
    try {
      const feed = this.deps.getPlanNotes?.(session.id);
      let due = feed?.due(session.id);
      if (!feed || !due) return null;
      const values = { humanId: due.plans.map(plan => plan.humanId ?? 'P-?').join(', ') };
      if (due.mode === 'list' && !this.injection(session, 'planNotes', values).trim()) {
        // The list is switched off: what is on the plan now is old, and only what follows is news.
        feed.markTold(session.id, { ...due, cut: due.notes.map(note => note.id) });
        due = feed.due(session.id);
        if (!due) return null;
      }
      const id = due.mode === 'list' ? 'planNotes' : 'planNotesNews';
      const wrapper = this.injection(session, id, values);
      if (!wrapper.trim()) return null;
      let { text: content, sent } = feed.render(due, SOURCE_CAP_CHARS - wrapper.length);
      let text = this.injection(session, id, { ...values, content });
      if (!content) {
        // A custom wrapper left no room for a single note: the shipped one does.
        ({ text: content, sent } = feed.render(due, SOURCE_CAP_CHARS - renderHookInjection(id, values).length));
        text = renderHookInjection(id, { ...values, content });
      }
      return content ? { text, sent: () => feed.markTold(session.id, sent) } : null;
    } catch (error) {
      logger.warn('[HookInject] Could not load plan notes', { sessionId: session.id, error });
      return null;
    }
  }

  private promptReminderParts(
    session: SessionInfo,
    promptGeneration: number,
    currentTodos = this.deps.getTodos?.(session.id),
  ): PromptReminderParts {
    this.resumeExpiredCompact(session);
    if (this.compactPending(session)) return {};
    const overrides = this.overrides(session);
    const askWho = this.askWho(session);
    const reminders: PromptReminderParts = {};
    const todos = currentTodos;
    if (!todos) return reminders;
    this.noteStopTodoState(session.id, todos);
    const stamp = todoStamp(todos);
    const seen = this.todoPromptSeen.get(session.id);
    const changed = !seen || seen.stamp !== stamp;
    const periodicRefresh = todos.length > 0
      && !!seen
      && !this.compactSignalsSeen.has(session.id)
      && promptGeneration >= seen.prompt + TODO_REFRESH_PROMPTS;
    const includeGuidance = !this.todoGuidanceSeen.has(session.id);
    if ((changed || periodicRefresh) && (todos.length > 0 || includeGuidance)) {
      const text = renderSessionTodosPrompt(
        todos,
        overrides,
        askWho,
        includeGuidance,
        SOURCE_CAP_CHARS,
      );
      if (text) reminders.todo = { text, stamp, includesGuidance: includeGuidance };
    }

    const currentEtaStamp = etaStamp(session);
    if (this.etaPromptSeen.get(session.id) !== currentEtaStamp) {
      const text = renderSessionEtaPrompt(overrides);
      if (text) reminders.eta = { text, stamp: currentEtaStamp };
    }
    return reminders;
  }

  private resumeExpiredCompact(session: SessionInfo): void {
    const requestedAt = session.compactRequestedAt;
    if (requestedAt === undefined) return;
    const resetAt = Math.max(session.lastCliCompactAt ?? 0, this.contextResetAt.get(session.id) ?? 0);
    if (resetAt >= requestedAt) {
      this.expiredCompactResetAt.delete(session.id);
      return;
    }
    if (Date.now() - requestedAt <= COMPACT_PENDING_TTL_MS) return;
    if (this.expiredCompactResetAt.get(session.id) === requestedAt) return;
    this.expiredCompactResetAt.set(session.id, requestedAt);
    this.resetPromptReminderState(session.id);
  }

  private markPromptReminderParts(
    sessionId: string,
    promptGeneration: number,
    reminders: PromptReminderParts,
    deliveredParts: readonly string[],
  ): void {
    if (reminders.todo && deliveredParts.includes(reminders.todo.text)) {
      this.todoPromptSeen.set(sessionId, { stamp: reminders.todo.stamp, prompt: promptGeneration });
      if (reminders.todo.includesGuidance) this.todoGuidanceSeen.add(sessionId);
    }
    if (reminders.eta && deliveredParts.includes(reminders.eta.text)) {
      this.etaPromptSeen.set(sessionId, reminders.eta.stamp);
    }
  }

  /**
   * The manifesto is the session's memory across compactions, so keep it
   * current: ask for one on the first prompt without it, and name it once it
   * goes MANIFESTO_REMINDER_PROMPTS prompts unchanged. Silent in between.
   */
  private manifestoReminder(session: SessionInfo): string | null {
    const sessionId = session.id;
    if (!this.deps.getManifestos) return null;
    const manifestos = this.deps.getManifestos(sessionId);
    const stamp = manifestos.map(m => `${m.id}:${m.version}`).join(',');
    const seen = this.manifestoWatch.get(sessionId);
    const prompts = seen?.stamp === stamp ? seen.prompts + 1 : 0;
    this.manifestoWatch.set(sessionId, { stamp, prompts });
    if (prompts % MANIFESTO_REMINDER_PROMPTS !== 0) return null;
    const latest = manifestos[manifestos.length - 1];
    if (!latest) return this.injection(session, 'manifestoPromptMissing');
    if (prompts === 0) return null;
    return this.injection(session, 'manifestoPromptStale', { title: latest.title, id: latest.id, prompts });
  }

  /** The session asked to be compacted and no compact or clear has landed since. */
  private compactPending(session: SessionInfo): boolean {
    const at = session.compactRequestedAt;
    if (at === undefined || Date.now() - at > COMPACT_PENDING_TTL_MS) return false;
    return Math.max(session.lastCliCompactAt ?? 0, this.contextResetAt.get(session.id) ?? 0) < at;
  }

  private contextAlert(session: SessionInfo, promptEvent: boolean): string | null {
    const tokens = session.contextUsage?.tokens;
    const limits = this.deps.getContextLimits?.(session);
    if (typeof tokens !== 'number' || tokens <= 0 || !limits) return null;
    const level = contextLevel(tokens, limits);
    const values = { tokens, amber: limits.amber, red: limits.red, level: level === 'hot' ? 'red' : 'amber' };
    const overrides = this.overrides(session);
    if (level === 'hot') return renderHookInjection('redContextAlert', values, overrides);
    if (promptEvent && level === 'warn') return renderHookInjection('amberContextAlert', values, overrides);
    return null;
  }

  /** Attach an alert without changing the hook's allow/deny/stop decision. */
  private attachAlert(event: HookEvent, response: InjectorResponse, alert: string): InjectorResponse {
    if (response && event.event === 'Stop') {
      const body = { ...response.body };
      if (body.decision === 'block' && typeof body.reason === 'string') {
        body.reason = `${body.reason}\n\n${alert}`;
        return { ...response, body };
      }
    }
    if (!response) return { statusCode: 200, body: encodeAdditionalContext(event, alert) };
    const body = { ...response.body };
    if (typeof body.modifiedTransformedPrompt === 'string') {
      body.modifiedTransformedPrompt = `${body.modifiedTransformedPrompt}\n\n${alert}`;
      return { ...response, body };
    }
    const specific = body.hookSpecificOutput;
    if (specific && typeof specific === 'object' && !Array.isArray(specific)) {
      const nested = specific as Record<string, unknown>;
      const current = typeof nested.additionalContext === 'string' ? nested.additionalContext : '';
      body.hookSpecificOutput = { ...nested, additionalContext: current ? `${current}\n\n${alert}` : alert };
    } else {
      const current = typeof body.additionalContext === 'string' ? body.additionalContext : '';
      body.additionalContext = current ? `${current}\n\n${alert}` : alert;
    }
    return { ...response, body };
  }

  /**
   * Conditional nudges — only when something is actually outstanding, once
   * per thing per session. Nagging every turn is the failure mode.
   */
  private oneShotNudges(session: SessionInfo, can: (tool: string) => boolean): string | null {
    const lines: string[] = [];
    if (can('session_plan_claim') && !this.deps.getClaimedPlan(session.id)) {
      const dirPath = session.workingDir ?? '';
      for (const plan of this.deps.getStartablePlans(dirPath, session.id)) {
        const key = `startable:${plan.humanId ?? plan.title}`;
        if (!this.markNudged(session.id, key)) continue;
        lines.push(this.injection(session, 'startablePlanNudge', { humanId: plan.humanId ?? '?', title: plan.title }));
        break; // one pointer is a nudge; a list is a nag
      }
    }
    return lines.length > 0 ? lines.join('\n') : null;
  }

  /** True (and record) on first sight of a nudge key; false afterwards. */
  private markNudged(sessionId: string, key: string): boolean {
    let ledger = this.nudged.get(sessionId);
    if (!ledger) {
      ledger = new Set();
      this.nudged.set(sessionId, ledger);
    }
    if (ledger.has(key)) return false;
    ledger.add(key);
    return true;
  }

  // -- D. Stop: the one-shot nudge -----------------------------------------

  private respondStop(event: HookEvent, session: SessionInfo): InjectorResponse {
    // A requested compact asked the turn to end: nothing may hold it open.
    if (this.compactPending(session)) return null;
    const now = Date.now();
    const recent = (this.stopBlocks.get(session.id) ?? []).filter(at => now - at < STOP_BLOCK_WINDOW_MS);
    if (recent.length >= STOP_BLOCK_LIMIT) {
      this.stopBlocks.set(session.id, recent);
      logger.info(`[HookInject] Stop breaker session=${session.id} (${session.name}): ${recent.length} blocks in window, passing`);
      return null;
    }
    const response = this.stopBlock(event, session);
    if (response) this.stopBlocks.set(session.id, [...recent, now]);
    return response;
  }

  private stopBlock(event: HookEvent, session: SessionInfo): InjectorResponse {
    const plan = this.deps.getClaimedPlan(session.id);
    // The plan nudge fires once per session. Todo and ETA each re-arm only when their own state
    // changes, and share a one-block allowance for each user-message generation.
    const nudge = plan && (plan.leadSessionId ?? session.id) === session.id
      && this.enabled(session, 'stopPlanNudge') && !this.stopNudged.has(session.id);
    const promptGeneration = this.promptGenerations.get(session.id) ?? 0;
    const alreadyNudgedTodoOrEta = this.stopTodoEtaNudgedPrompt.get(session.id) === promptGeneration;
    const todos = this.deps.getTodos?.(session.id) ?? [];
    this.noteStopTodoState(session.id, todos);
    const allOpen = this.enabled(session, 'stopTodosNudge')
      ? todos.filter(todo => todo.status === 'open')
      : [];
    const todosKey = allOpen.map(todo => todo.id).sort().join('\n');
    const openTodos = !alreadyNudgedTodoOrEta && allOpen.length > 0 && this.stopTodosNudged.get(session.id) !== todosKey
      ? allOpen
      : [];
    const openEta = !alreadyNudgedTodoOrEta && session.eta !== undefined && this.enabled(session, 'stopEtaNudge')
      && this.stopEtaNudged.get(session.id) !== session.eta.setAt;
    if (!nudge && openTodos.length === 0 && !openEta) return null;

    const lines: string[] = [];
    let todoOrEtaNudged = false;
    if (nudge) {
      this.stopNudged.add(session.id);
      lines.push(this.injection(session, 'stopPlanNudge', { humanId: plan.humanId ?? '?', title: plan.title }));
    }
    if (openTodos.length) {
      const reminder = this.injection(session, 'stopTodosNudge', { todos: openTodos.map(todo => `- ${todo.text}`).join('\n') });
      if (reminder) {
        lines.push(reminder);
        todoOrEtaNudged = true;
        this.stopTodosNudged.set(session.id, todosKey);
      }
    }
    if (openEta) {
      const reminder = this.injection(session, 'stopEtaNudge');
      if (reminder) {
        lines.push(reminder);
        todoOrEtaNudged = true;
        this.stopEtaNudged.set(session.id, session.eta!.setAt);
      }
    }
    if (todoOrEtaNudged) this.stopTodoEtaNudgedPrompt.set(session.id, promptGeneration);
    logger.info(`[HookInject] Stop nudge session=${session.id} (${session.name}): blocked once`);
    return { statusCode: 200, body: encodeStopBlock(event, lines.join('\n')) };
  }

  private planCompletionNotices(session: SessionInfo): Array<{ planId: string; text: string }> {
    if (!this.deps.getPlanCompletion || !session.pendingPlanCompletionIds?.length) return [];
    const notices: Array<{ planId: string; text: string }> = [];
    for (const planId of new Set(session.pendingPlanCompletionIds)) {
      let plan: PlanCompletionSummary | null;
      try {
        plan = this.deps.getPlanCompletion(session.id, planId);
      } catch (error) {
        logger.warn('[HookInject] Could not load plan completion notice', { sessionId: session.id, planId, error });
        continue;
      }
      if (!plan) {
        this.deps.onPlanCompletionNoticeResolved?.(session.id, planId);
        continue;
      }
      if (!this.enabled(session, 'planCompletionNotice')) continue;
      const text = this.injection(session, 'planCompletionNotice', {
        humanId: plan.humanId ?? 'P-?',
        title: truncate(plan.title, PLAN_COMPLETION_TITLE_CAP_CHARS),
      });
      if (text) notices.push({ planId, text: truncate(text, PLAN_COMPLETION_NOTICE_CAP_CHARS) });
    }
    return notices;
  }

  private resolvePlanCompletionNotices(
    session: SessionInfo,
    notices: Array<{ planId: string; text: string }>,
    selected: readonly string[],
    firstNoticeIndex: number,
  ): void {
    const selectedNoticeCount = Math.max(0, Math.min(notices.length, selected.length - firstNoticeIndex));
    for (const notice of notices.slice(0, selectedNoticeCount)) {
      this.deps.onPlanCompletionNoticeResolved?.(session.id, notice.planId);
    }
  }
}

function cappedParts(parts: string[], cap: number): string[] {
  if (!parts.length) return [];
  const kept = [truncate(parts[0], cap)];
  let length = kept[0].length;
  for (const part of parts.slice(1)) {
    length += 1 + part.length;
    if (length > cap) break;
    kept.push(part);
  }
  return kept;
}

const PLAN_HANDOVER_CAP = 1500;

function formatPlanHandovers({ handovers, handoverNotice }: PlanHandovers, overrides: HookInjectionOverrides): string {
  if (!handovers?.length) return '';
  // Reserve the wrapper before allocating notes. Never truncate the assembled warning or pointers.
  const template = renderHookInjection('planHandovers', { content: '{{content}}' }, overrides);
  if (!template.trim()) return '';
  const [before, after, duplicate] = template.split('{{content}}');
  let prefix = before;
  let suffix = after ?? '';
  if (after === undefined) prefix += '\n';
  const available = PLAN_HANDOVER_CAP - handoverNotice.length;
  // Choose visible sources first. A wrapper may use spare space but cannot displace one.
  const rows = [];
  let spare = available;
  for (const { humanId, title, notes } of handovers) {
    const label = '\n' + truncate(humanId ?? title, 40) + ': ';
    const quoted = notes.replace(/\r\n|[\r\n\u2028\u2029]/g, '\n> ');
    const reserve = Math.min(120, label.length + quoted.length);
    if (reserve > spare) break;
    rows.push({ label, notes: quoted, reserve });
    spare -= reserve;
  }
  let more = '';
  while (rows.length < handovers.length) {
    more = '\n' + (handovers.length - rows.length) + ' more (see plan_get)';
    if (more.length <= spare) break;
    spare += rows.pop()!.reserve;
  }
  spare -= more.length;
  if (duplicate !== undefined || prefix.length + suffix.length > spare) {
    prefix = suffix = '';
  }
  const budget = available - prefix.length - suffix.length;
  let remaining = budget - more.length - rows.reduce((sum, row) => sum + row.label.length, 0);
  // Allocate shortest first so unused shares flow to longer notes. Render in dependency order.
  const cut = '… [cut, see plan_get]';
  [...rows].sort((a, b) => a.notes.length - b.notes.length).forEach((row, i) => {
    const share = Math.floor(remaining / (rows.length - i));
    if (row.notes.length > share) row.notes = row.notes.slice(0, share - cut.length) + cut;
    remaining -= row.notes.length;
  });
  const content = handoverNotice + rows.map(row => row.label + row.notes).join('') + more;
  return prefix + content + suffix;
}
