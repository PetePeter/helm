import { OPERATOR_MANTRA } from '../../mcp/guides/operator-guide.js';
import {
  HELM_MSG_HOOK_RULES,
  HELM_REMOTE_HOOK_RULES,
} from '../intersession-directive.js';

export const HOOK_INJECTION_DEFINITIONS = [
  {
    id: 'operatorMantra',
    label: 'Operator mantra',
    group: 'Session start',
    description:
      'Repeated for the Helm operator after session start and compaction.',
    defaultTemplate: OPERATOR_MANTRA,
  },
  {
    id: 'sessionInstructions',
    label: 'Session instructions',
    group: 'Session start',
    description:
      'Standing instructions for every hooked session, given at start and after compaction or clear. Replaces the per-CLI initial prompt for CLIs with hooks.',
    defaultTemplate: 'Call session_info to get Helm MCP initial information.',
  },
  {
    id: 'workingPlan',
    label: 'Working plan',
    group: 'Session start',
    description:
      'The claimed plan and completion guidance. Values: {{humanId}}, {{title}}, {{status}}.',
    defaultTemplate:
      'Working plan: {{humanId}} "{{title}}" ({{status}}). Complete it with plan_complete when done; session_plan_claim to put it down or take another.',
  },
  {
    id: 'openTasks',
    label: 'Open tasks',
    group: 'Session start',
    description: 'The operator’s in-flight tasks. Value: {{tasks}}.',
    defaultTemplate:
      'Your open tasks: {{tasks}}. Keep following each until done; when one is, plan_complete it (Helm cancels its timer).',
  },
  {
    id: 'reportsTo',
    label: 'Reports to',
    group: 'Session start',
    description:
      'Routing instructions for a session started by another Helm session. Value: {{sessionId}}.',
    defaultTemplate:
      'You were started by the Helm operator (session "{{sessionId}}") and work for it. Report progress, results and ANY questions to it with session_send_text (sessionId "{{sessionId}}"; expectsResponse=true for questions) — not to the user — until the user messages you directly.',
  },
  {
    id: 'missionStart',
    label: 'Mission at session start',
    group: 'Session start',
    description:
      'The session mission shown after start and compaction. Value: {{text}}.',
    defaultTemplate: '[HELM_MISSION] Current mission: "{{text}}".',
  },
  {
    id: 'ringRequests',
    label: 'Ring-me requests',
    group: 'Session start',
    description: 'Pending operator call-me reminders. Value: {{requests}}.',
    defaultTemplate:
      'Pending ring-me requests (your [RING-ME] memories): {{requests}}. Check each; when one is met, ring_user with a short reason, then memory_delete it.',
  },
  {
    id: 'handover',
    label: 'Handover note',
    group: 'Session start',
    description: 'The one-shot note carried across compaction.',
    defaultTemplate:
      'One-shot Handover note carried across your last compaction:\n{{content}}',
  },
  {
    id: 'manifestoContext',
    label: 'Manifesto context',
    group: 'Session start',
    description:
      'Persistent manifesto text. Use {{content}} to include the selected artifacts.',
    defaultTemplate: '{{content}}',
  },
  {
    id: 'helmMsgRules',
    label: 'Helm message rules',
    group: 'Prompt',
    description:
      'Instructions for messages from other Helm sessions or the paired phone.',
    defaultTemplate: HELM_MSG_HOOK_RULES,
  },
  {
    id: 'remoteChatRules',
    label: 'Remote chat reply rules',
    group: 'Prompt',
    description: 'Reply instructions for phone and other remote chat messages.',
    defaultTemplate: HELM_REMOTE_HOOK_RULES,
  },
  {
    id: 'missionPromptUnset',
    label: 'Unset mission reminder',
    group: 'Prompt',
    description: 'Shown when a prompt arrives and no mission is set.',
    defaultTemplate:
      '[HELM_MISSION] No mission set. Call session_mission_set with a one-line TL;DR of what this session is doing.',
  },
  {
    id: 'missionPromptCurrent',
    label: 'Current mission reminder',
    group: 'Prompt',
    description:
      'Shown on every prompt while a mission is set. Value: {{text}}.',
    defaultTemplate:
      '[HELM_MISSION] Current mission: "{{text}}". If this prompt changes the direction of work, call session_mission_set with a new TL;DR (max 500 chars). Otherwise ignore.',
  },
  {
    id: 'todosPrompt',
    label: 'Session todos',
    group: 'Prompt',
    description: 'The open items in this session checklist. Value: {{items}}.',
    defaultTemplate:
      '[HELM_TODOS]\nOpen items:\n{{items}}\nBefore acting on a request with more than one step, call session_todo_add once with items: [every step] — do this first, even when the list is empty. Call session_todo_done as each step finishes, not at the end. If a step needs a user answer, park it with session_todo_wait and stop; resume it when they reply. Update the mission with session_mission_set when the direction changes.',
  },
  {
    id: 'manifestoPromptMissing',
    label: 'Manifesto start reminder',
    group: 'Prompt',
    description: 'Shown on the first prompt, then every few, while the session has no manifesto.',
    defaultTemplate:
      '[HELM_MANIFESTO] No manifesto yet. Once work spans more than one turn, create one with artifact_create intent="manifesto", sections Goal / Decisions (and why) / State / Gotchas / Next. Helm hands it back to you after every compaction, so it is your memory. Rewrite it in place with artifact_update; never append a log.',
  },
  {
    id: 'manifestoPromptStale',
    label: 'Stale manifesto reminder',
    group: 'Prompt',
    description: 'Shown when the manifesto has gone a while without an update. Values: {{title}}, {{id}}, {{prompts}}.',
    defaultTemplate:
      '[HELM_MANIFESTO] Manifesto "{{title}}" ({{id}}) has not changed in {{prompts}} prompts. If State, Decisions or Next moved, rewrite it now with artifact_update — it is all you keep across a compaction.',
  },
  {
    id: 'ideasPrompt',
    label: 'Idea capture reminder',
    group: 'Prompt',
    description: 'Rides with the manifesto reminder while Settings → Auto memory → Idea prompts is on.',
    defaultTemplate:
      '[HELM_IDEAS] A curiosity or spark of inspiration beyond this task? Save it with memory_create kind="idea", one per memory — never task notes; those belong in the manifesto.',
  },
  {
    id: 'etaPrompt',
    label: 'Session ETA',
    group: 'Prompt',
    description: 'Reminder to estimate multi-step work and clear the estimate when done.',
    defaultTemplate:
      '[HELM_ETA] Starting multi-step work? Call session_eta_set {minutes: N} first (or pass etaMinutes to session_mission_set). Scope changed? Call it again with rescope: "why". Done? Call session_eta_clear at once — Helm scores the estimate then, and one left open counts as unmarked.',
  },
  {
    id: 'suggestionPointer',
    label: 'Suggested context',
    group: 'Prompt',
    description:
      'The hint-only skill or memory suggestions. Use {{content}} to include the generated suggestions.',
    defaultTemplate: '{{content}}',
  },
  {
    id: 'startablePlanNudge',
    label: 'Startable plan nudge',
    group: 'Prompt',
    description:
      'One-time pointer to an available plan. Values: {{humanId}}, {{title}}.',
    defaultTemplate:
      'Startable plan here: {{humanId}} "{{title}}" — claim it with session_plan_claim if you want the work.',
  },
  {
    id: 'loopStopBlock',
    label: 'Loop stop prompt',
    group: 'Stop',
    description:
      'The continuation or verification prompt produced by plan loop driving. Use {{content}} to include it.',
    defaultTemplate: '{{content}}',
  },
  {
    id: 'stopPlanNudge',
    label: 'Open plan stop nudge',
    group: 'Stop',
    description:
      'One-time reminder not to stop with a claimed plan open. Values: {{humanId}}, {{title}}.',
    defaultTemplate:
      'You are stopping with plan item {{humanId}} "{{title}}" still claimed and open. Finish it, or complete/set it down with plan_complete or session_plan_claim, then stop again.',
  },
  {
    id: 'stopTodosNudge',
    label: 'Open todos stop nudge',
    group: 'Stop',
    description: 'Reminder, once per user turn, not to stop with open todos. Values: {{todos}}.',
    defaultTemplate:
      'You are stopping with open todos:\n{{todos}}\nMark finished or no-longer-wanted ones with session_todo_done. Waiting on the user, another LLM or a background task? That is fine — park the item with session_todo_wait and stop.',
  },
  {
    id: 'stopEtaNudge',
    label: 'Open ETA stop nudge',
    group: 'Stop',
    description: 'Reminder, once per user turn, not to stop with an estimate still open.',
    defaultTemplate:
      'You are stopping with a session ETA still open. Done? Call session_eta_clear now — Helm scores the estimate then. Waiting on the user, another LLM or a background task? That is fine — leave it open and stop. Not every task needs an ETA; if this one does not fit, clear it.',
  },
  {
    id: 'amberContextAlert',
    label: 'Amber context alert',
    group: 'Context alerts',
    description:
      'Shown once on each user or Helm prompt above the amber limit. Available values: {{level}}, {{tokens}}, {{amber}}, {{red}}.',
    defaultTemplate:
      'AMBER: context usage is {{tokens}} tokens (amber {{amber}}, red {{red}}). If idle or finishing this step, consider compacting. Options: session_compact for normal compact; session_compact with handover to carry a note across; session_quick_compact to preserve a transcript and reload with a pointer (not while background subagents run: it can lose them). Native CLI compaction remains available. Before compacting, update your manifesto with artifact_update — it is what survives.',
  },
  {
    id: 'redContextAlert',
    label: 'Red context alert',
    group: 'Context alerts',
    description:
      'Shown on every hook above the red limit. Available values: {{level}}, {{tokens}}, {{amber}}, {{red}}.',
    defaultTemplate:
      'RED: context usage is {{tokens}} tokens (red limit {{red}}). Request a Helm quick compact ASAP with session_quick_compact. Options: session_compact for normal compact; session_compact with handover to carry a note across; session_quick_compact to preserve a transcript and reload with a pointer (not while background subagents run: it can lose them). Native CLI compaction remains available. Before compacting, update your manifesto with artifact_update — it is what survives.',
  },
  {
    id: 'closeSaveMemories',
    label: 'Close: save memories',
    group: 'Session close',
    description:
      'Pasted into a CLI session the user closed, when its CLI type has "Save memories on close" on. The session closes itself afterwards, or after 5 minutes.',
    defaultTemplate:
      '[HELM_CLOSING] The user closed this session. Before it goes, save any key, lasting knowledge from this conversation as Helm memories: memory_search first, then memory_create or memory_update. Skip what is already recorded or only mattered here. Then call session_close on your own session. Nothing worth keeping? Call session_close now.',
  },
] as const;

export type HookInjectionId = (typeof HOOK_INJECTION_DEFINITIONS)[number]['id'];
export type HookInjectionOverrides = Partial<Record<HookInjectionId, string>>;
export type HookInjectionValues = Record<string, string | number | undefined>;

const DEFINITIONS_BY_ID = new Map(
  HOOK_INJECTION_DEFINITIONS.map((item) => [item.id, item]),
);

export function isHookInjectionId(value: string): value is HookInjectionId {
  return DEFINITIONS_BY_ID.has(value as HookInjectionId);
}

export function getDefaultHookInjectionTemplates(): Record<
  HookInjectionId,
  string
> {
  return Object.fromEntries(
    HOOK_INJECTION_DEFINITIONS.map(({ id, defaultTemplate }) => [
      id,
      defaultTemplate,
    ]),
  ) as Record<HookInjectionId, string>;
}

export function renderHookInjection(
  id: HookInjectionId,
  values: HookInjectionValues = {},
  overrides: HookInjectionOverrides = {},
): string {
  const template = overrides[id] ?? DEFINITIONS_BY_ID.get(id)!.defaultTemplate;
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) =>
    String(values[key] ?? ''),
  );
}

/**
 * Overrides with each disabled injection blanked, so every renderer yields ''
 * for it and callers drop empty parts. One chokepoint for per-CLI switches.
 */
export function withDisabledHookInjections(
  overrides: HookInjectionOverrides = {},
  disabled: readonly string[] = [],
): HookInjectionOverrides {
  const result: HookInjectionOverrides = { ...overrides };
  for (const id of disabled) if (isHookInjectionId(id)) result[id] = '';
  return result;
}
