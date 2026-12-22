/**
 * HookNormaliser — collapse the three CLIs' hook payloads into ONE shape.
 *
 * The event NAME never comes from the payload: Helm wrote it into the hook
 * command's arguments when it installed the hook (`… shim.py <cli> <event>`),
 * so the shim forwards it explicitly. That keeps name extraction immune to
 * each CLI's field-naming whims (Copilot's camelCase payloads don't even carry
 * the name the same way).
 *
 * The shared lifecycle events plus Copilot's supported prompt-transform event
 * are known here. Anything else is G1 noise: the receiver logs and ignores it.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/** The CLI families Helm can receive hooks from. */
export type HookProvider = 'claude' | 'codex' | 'copilot';

/** Canonical lifecycle events plus provider-specific prompt transformation. */
export const CANONICAL_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'UserPromptTransformed',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  // Claude-only, but Helm registers it just for Claude: the turn died on an
  // API error (the usage-limit stall) reported as fact rather than guessed
  // from silence. Codex and Copilot never spell this event, so their
  // normalisation returns null and the timing fallback covers the case.
  'StopFailure',
] as const;

export type CanonicalHookEvent = (typeof CANONICAL_HOOK_EVENTS)[number];

/** What the shim POSTs: the envelope it built from argv, stdin and its env. */
export interface HookInboundBody {
  cli: string;
  event: string;
  payload: Record<string, unknown>;
}

/** The one shape every inbound hook becomes, whatever CLI sent it. */
export interface HookEvent {
  cli: HookProvider;
  event: CanonicalHookEvent;
  /** The Helm session the hook correlates to; null when uncorrelated. */
  helmSessionId: string | null;
  /** The CLI's own session id, when the payload carries one. */
  cliSessionId?: string;
  cwd?: string;
  toolName?: string;
  /** The tool's arguments object (tool_input / toolInput), when present. */
  toolInput?: Record<string, unknown>;
  /** The tool's result (tool_response / tool_result / toolResult), when present. */
  toolResponse?: unknown;
  /** SessionStart source, used to distinguish startup/resume from clear/compact. */
  source?: string;
  prompt?: string;
  /** Copilot's model-facing prompt before a userPromptTransformed response. */
  transformedPrompt?: string;
  /** PreCompact only: "auto" (context filled) or "manual" (/compact command). */
  trigger?: string;
  /** Path to the CLI's raw transcript. Claude and Codex send it; Copilot does
   *  not, so it is derived from Copilot's session id. The PreCompact snapshot
   *  attaches this file rather than inlining it. */
  transcriptPath?: string;
  /** SubagentStart/Stop: the subagent's type (e.g. "Explore") and per-run id. */
  agentType?: string;
  agentId?: string;
  receivedAt: number;
  /** The raw payload, kept for logging and future groups. */
  raw: Record<string, unknown>;
}

/** Copilot spells its events in camelCase; map them onto the canonical set. */
const COPILOT_EVENT_ALIASES: Record<string, CanonicalHookEvent> = {
  sessionStart: 'SessionStart',
  userPromptSubmitted: 'UserPromptSubmit',
  userPromptTransformed: 'UserPromptTransformed',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  preCompact: 'PreCompact',
  agentStop: 'Stop',
  subagentStart: 'SubagentStart',
  subagentStop: 'SubagentStop',
};

const CANONICAL_SET = new Set<string>(CANONICAL_HOOK_EVENTS);

function canonicalEventName(cli: HookProvider, event: string): CanonicalHookEvent | null {
  if (CANONICAL_SET.has(event)) return event as CanonicalHookEvent;
  if (cli === 'copilot') return COPILOT_EVENT_ALIASES[event] ?? null;
  return null;
}

/** Pick the first string value under any of the given keys (snake or camel). */
function str(payload: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** Pick the first object value under any of the given keys (snake or camel). */
function obj(payload: Record<string, unknown>, keys: string[]): Record<string, unknown> | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (!!value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    // Copilot's camelCase toolArgs may arrive JSON-encoded.
    if (typeof value === 'string' && value.trimStart().startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (!!parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch { /* not JSON — no arguments object */ }
    }
  }
  return undefined;
}

const TOOL_INPUT_KEYS = ['tool_input', 'toolInput', 'toolArgs'];

/**
 * The tool's arguments. Copilot sends apply_patch as the bare patch text, not an
 * object; dropping it would leave the write policy no file to check, so it is
 * kept under `input`, the key codex uses for the same patch.
 */
function readToolInput(payload: Record<string, unknown>, toolName: string | undefined): Record<string, unknown> | undefined {
  const args = obj(payload, TOOL_INPUT_KEYS);
  if (args || toolName?.toLowerCase() !== 'apply_patch') return args;
  const patch = str(payload, TOOL_INPUT_KEYS);
  return patch === undefined ? undefined : { input: patch };
}

/** Pick the first present value without restricting tool results to objects. */
function value(payload: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) return payload[key];
  }
  return undefined;
}

/** Copilot CLI keeps each session's event log at a fixed spot keyed by its session id. */
function copilotTranscriptPath(cliSessionId: string | undefined): string | undefined {
  return cliSessionId ? join(homedir(), '.copilot', 'session-state', cliSessionId, 'events.jsonl') : undefined;
}

/**
 * Normalise one shim envelope into a HookEvent, or return null when the CLI
 * or event is not one Helm knows. Never throws: a malformed payload yields a
 * sparse event, not a failure — fail-open is the transport's contract.
 */
export function normaliseHookEvent(
  input: HookInboundBody,
  now: () => number = Date.now,
): HookEvent | null {
  if (input.event === 'UserPromptTransformed' && input.cli !== 'copilot') return null;
  const event = canonicalEventName(input.cli as HookProvider, input.event);
  if (input.cli !== 'claude' && input.cli !== 'codex' && input.cli !== 'copilot') return null;
  if (event === null) return null;
  // StopFailure is Claude's alone — the others never send it, and Helm only
  // registers it in Claude's config, so a stray one elsewhere is noise.
  if (event === 'StopFailure' && input.cli !== 'claude') return null;
  const cliSessionId = str(input.payload, ['session_id', 'sessionId']);
  const toolName = str(input.payload, ['tool_name', 'toolName']);
  return {
    cli: input.cli,
    event,
    helmSessionId: null,
    cliSessionId,
    cwd: str(input.payload, ['cwd']),
    toolName,
    toolInput: readToolInput(input.payload, toolName),
    toolResponse: value(input.payload, ['tool_response', 'toolResponse', 'tool_result', 'toolResult']),
    source: str(input.payload, ['source']),
    prompt: str(input.payload, ['prompt']),
    transformedPrompt: str(input.payload, ['transformedPrompt', 'transformed_prompt']),
    trigger: str(input.payload, ['trigger']),
    transcriptPath:
      str(input.payload, ['transcript_path', 'transcriptPath']) ??
      (input.cli === 'copilot' ? copilotTranscriptPath(cliSessionId) : undefined),
    agentType: str(input.payload, ['agent_type', 'agentType', 'agentName']),
    agentId: str(input.payload, ['agent_id', 'agentId']),
    receivedAt: now(),
    raw: input.payload,
  };
}

/**
 * Wrap one deny decision in the wire shape the sending CLI's docs specify for
 * a PreToolUse reply. The decision is identical everywhere; only the envelope
 * differs. This is what /hooks returns as its body — the shim prints it on
 * stdout and the CLI reads its deny (and the reason) from there.
 */
export function encodeDenyResponse(event: HookEvent, reason: string): Record<string, unknown> {
  switch (event.cli) {
    case 'claude':
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      };
    case 'copilot':
      return { permissionDecision: 'deny', permissionDecisionReason: reason };
    case 'codex':
      // Codex's PreToolUse block form — the same shape its UserPromptSubmit
      // decision:"block" uses.
      return { decision: 'block', reason };
  }
}
