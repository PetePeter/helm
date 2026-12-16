import * as path from 'path';
import type { ContextLimits } from '../session/context-limits.js';

export interface SpawnConfig {
  command: string;
  args: string[];
}

export interface EnvVarEntry {
  name: string;
  value: string;
  /** How to merge with existing process env. Default: 'replace'. */
  mode?: 'replace' | 'append' | 'prepend';
}

/**
 * Per-CLI mapping from Helm's three worker-control actions to the CLI's own
 * built-in commands, in sequence-parser syntax. A blank/absent value means the
 * action is unsupported and its MCP tool returns an error.
 */
export interface HelmActionMap {
  /** Reset/clear context. No parameters. Example: "/clear{Enter}". When blank, falls back to
   *  legacy clearCommand then '/clear' (unlike compact/export, clear is never "unsupported"). */
  clear?: string;
  /** Compact context. {instruction} is replaced with the caller's focus. Example: "/compact {instruction}{Enter}". */
  compact?: string;
  /** Export session detail to a file. {path} is replaced with the caller-supplied path. Example: "/export {path}{Enter}". */
  export?: string;
  /** Interrupt the CLI (cancel a turn, close menus, empty the composer). Sent before
   *  quick compact's /clear. Blank falls back to an even Esc burst. Example: "{Esc}{Wait 150}{Esc}". */
  stop?: string;
}

/**
 * An API tool: Helm runs the agent loop itself against an OpenAI-compatible
 * chat-completions endpoint instead of spawning a CLI. Its presence on a CLI
 * type is what makes the type an API tool — spawn/resume commands are ignored.
 */
export interface ApiToolConfig {
  /** Base URL up to and including `/v1`, e.g. http://127.0.0.1:8080/v1. */
  baseUrl: string;
  /** Model name sent in each request (a llama router section, an OpenRouter slug, ...). */
  model: string;
  /** Name of an environment variable holding the bearer key. The key itself is never stored. */
  apiKeyEnv?: string;
  /** Ticked tools — native tool names and Helm MCP tool names. Anything unticked is never offered. */
  allowedTools: string[];
  /** Extra instructions appended to Helm's constant system prompt. */
  systemPrompt?: string;
  /** Upper bound on model→tool round trips in one turn. Default 25. */
  maxToolRounds?: number;
  /** Sampling temperature sent with each request. Unset = the server's own default. */
  temperature?: number;
  /**
   * Model requests this API tool may have in flight at once, across all its
   * sessions and their subagents — match the server's parallel slots. Default 1.
   * Extra requests (e.g. many subagents) queue for a free slot.
   */
  slots?: number;
  /**
   * First turn of a fresh conversation runs without tools: the model restates
   * the task, and the user's next message unlocks tools. Default true.
   */
  handshake?: boolean;
  /**
   * Whether auto memory records this tool's sessions (docs/auto-memory.md).
   * Default true; false opts every session of this API tool out.
   */
  autoMemory?: boolean;
}

export interface ComfyUiInputBinding {
  nodeId: string;
  input: string;
}

export interface ComfyUiProfileConfig {
  id: string;
  name: string;
  kind: 'image' | 'video';
  /** ComfyUI Save (API Format) prompt object. */
  workflow: Record<string, unknown>;
  /** Explicit node/input destinations for the fields exposed in chat. */
  mappings: Partial<Record<'prompt' | 'negativePrompt' | 'width' | 'height' | 'steps' | 'cfg' | 'seed' | 'length' | 'fps', ComfyUiInputBinding>>;
  /** Optional autogrow image inputs used by multi-reference workflows. */
  referenceImages?: { nodeId: string; inputPrefix: string; maxImages: number };
  /** Values for mapped inputs which are configured rather than typed per prompt. */
  defaults?: Partial<Record<'negativePrompt' | 'width' | 'height' | 'steps' | 'cfg' | 'seed' | 'length' | 'fps', string | number>>;
  /** Node ids whose saved files are returned as this job's results. */
  outputNodeIds: string[];
}

export interface ComfyUiToolConfig {
  endpoint: string;
  /** Shell command that launches a local server found down; absent = never auto-start. */
  startCommand?: string;
  profiles: ComfyUiProfileConfig[];
}

/** A tool that runs a CLI in its PTY (not an API agent loop, not a ComfyUI chat): it must name its provider. */
export function isCliTool(config: { api?: unknown; comfyUi?: unknown }): boolean {
  return !config.api && !config.comfyUi;
}

/** Why a CLI tool with no provider is not saved. null (Other / plain shell) is an answer; absent is not. */
export function missingProviderError(config: { api?: unknown; comfyUi?: unknown; provider?: unknown }, name: string): string | null {
  return isCliTool(config) && config.provider === undefined
    ? `Choose a provider for ${name} (Other / plain shell if none fits) before saving it`
    : null;
}

export type CliTypeOptions = {
  /** API tool block; null clears it on update. */
  api?: ApiToolConfig | null;
  /** ComfyUI chat session block; null clears it on update. */
  comfyUi?: ComfyUiToolConfig | null;
  env?: EnvVarEntry[];
  renameCommand?: string;
  spawnCommand?: string;
  resumeCommand?: string;
  continueCommand?: string;
  headlessCommand?: string;
  helmPreambleForInterSession?: boolean;
  largeTextAsTempFile?: boolean;
  messReminders?: boolean;
  saveMemoriesOnClose?: boolean;
  disabledHookInjections?: string[];
  /** ETA overrun watchdog threshold in percent; 0 clears it (off). */
  overrunStopPercent?: number;
  /** The one cache timer in minutes: null = Default (clears it), 0 = Off. */
  cacheExpireMinutes?: number | null;
  /** Context window in tokens; 0 clears it on update. */
  contextWindow?: number;
  /** Manual amber/red token warnings; null clears them on update (back to auto). */
  contextLimits?: ContextLimits | null;
  /** Keep-warm ping text; '' clears it on update (back to the default). */
  keepWarmPrompt?: string;
  mouseTracking?: boolean;
  submitSuffix?: string;
  helmActions?: HelmActionMap;
  /** Binding profile id; '' clears it on update. */
  bindingProfileId?: string;
};

export function parseCliArgs(argsText?: string): string[] {
  if (!argsText) return [];

  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i];

    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\') {
      escaping = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (escaping) current += '\\';
  if (current) args.push(current);
  return args;
}

/**
 * Resolve an array of EnvVarEntry into a flat env record.
 * Handles append/prepend by joining with the OS path delimiter.
 */
export function resolveEnvWithMode(
  entries: EnvVarEntry[],
  existingEnv: Record<string, string | undefined>,
  resolveValue: (raw: string) => string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.name.trim()) continue;
    const name = entry.name.trim();
    const value = resolveValue(entry.value);
    const mode = entry.mode ?? 'replace';
    if (mode === 'prepend') {
      const existing = existingEnv[name] ?? '';
      env[name] = value ? `${value}${path.delimiter}${existing}` : existing;
    } else if (mode === 'append') {
      const existing = existingEnv[name] ?? '';
      env[name] = value ? `${existing}${path.delimiter}${value}` : existing;
    } else {
      env[name] = value;
    }
  }
  return env;
}

/** Expand `${NAME}` and `%NAME%` references against the Helm process environment. */
function expandEnvReferences(value: string): string {
  return value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? '')
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_match, name: string) => process.env[name] ?? '');
}

/**
 * A CLI type's own env entries as the flat record its sessions are spawned with
 * (references expanded, append/prepend merged against the process env). The ONE
 * resolution both the spawn path and the hook login-folder derivation read, so
 * "which CLAUDE_CONFIG_DIR does this tool run under" has a single answer.
 */
export function resolveCliTypeEnv(entries: EnvVarEntry[] | undefined): Record<string, string> {
  return resolveEnvWithMode(entries ?? [], process.env as Record<string, string | undefined>, expandEnvReferences);
}

export function isCliTypeOptions(value: unknown): value is CliTypeOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildLegacySpawnCommand(command: unknown, args: unknown): string {
  const commandText = typeof command === 'string' ? command.trim() : '';
  const argsText = typeof args === 'string' ? args.trim() : '';
  return [commandText, argsText].filter(Boolean).join(' ');
}

export function normalizeToolConfig(tool: any): boolean {
  if (!tool || typeof tool !== 'object') return false;

  let changed = false;

  if (typeof tool.initialPrompt === 'string') {
    tool.initialPrompt = tool.initialPrompt.trim()
      ? [{ label: 'Prompt', sequence: tool.initialPrompt }]
      : [];
    changed = true;
  } else if (tool.initialPrompt != null && !Array.isArray(tool.initialPrompt)) {
    tool.initialPrompt = [];
    changed = true;
  }

  if (tool.env != null) {
    const nextEnv = Array.isArray(tool.env)
      ? tool.env
        .map((entry: any) => ({
          name: typeof entry?.name === 'string' ? entry.name.trim() : '',
          value: typeof entry?.value === 'string' ? entry.value : '',
          ...(entry.mode === 'append' || entry.mode === 'prepend' ? { mode: entry.mode } : {}),
        }))
        .filter((entry: EnvVarEntry) => entry.name.length > 0)
      : [];
    if (JSON.stringify(nextEnv) !== JSON.stringify(tool.env)) {
      changed = true;
    }
    tool.env = nextEnv;
  }

  const legacySpawnCommand = buildLegacySpawnCommand(tool.command, tool.args);
  if (typeof tool.spawnCommand === 'string' && tool.spawnCommand.trim()) {
    if (tool.command !== undefined || tool.args !== undefined) {
      delete tool.command;
      delete tool.args;
      changed = true;
    }
  } else if (legacySpawnCommand) {
    tool.spawnCommand = legacySpawnCommand;
    delete tool.command;
    delete tool.args;
    changed = true;
  } else if (tool.command !== undefined || tool.args !== undefined) {
    delete tool.command;
    delete tool.args;
    changed = true;
  }

  if (migrateCacheTimer(tool)) changed = true;

  return changed;
}

/**
 * One prompt-cache timer (cacheExpireMinutes; 0 = Off) replaced the short /
 * long / no-cache trio. The long value wins, the short one is dropped, and
 * noPromptCache: true becomes Off.
 */
function migrateCacheTimer(tool: any): boolean {
  let changed = false;
  if ('noPromptCache' in tool) {
    if (tool.noPromptCache === true) tool.cacheExpireMinutes = 0;
    delete tool.noPromptCache;
    changed = true;
  }
  if ('cacheWarnMinutes' in tool) {
    delete tool.cacheWarnMinutes;
    changed = true;
  }
  return changed;
}

export function parseCommandTemplate(commandText?: string): SpawnConfig {
  const parts = parseCliArgs(commandText);
  if (parts.length === 0) {
    return { command: '', args: [] };
  }
  const [command, ...args] = parts;
  return { command, args };
}

export function normalizeMcpPort(value: unknown, fallbackPort = 47373): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return fallbackPort;
  }
  return parsed;
}

/** Coerce a value to a valid TCP port, defaulting to the fleet port. */
export function normalizeFleetPort(value: unknown, fallbackPort = 47474): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return fallbackPort;
  }
  return parsed;
}

/** Coerce a value to a valid TCP port, defaulting to the phone LAN port. */
export function normalizeMobileLanPort(value: unknown, fallbackPort = 47475): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return fallbackPort;
  }
  return parsed;
}

/** Derive a URL-safe slug from a display name */
export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

