/**
 * Spawn-time enforcement of a role's write scope: the lever that does not depend
 * on a hook arriving. Each provider gets what its CLI offers; the hook policy
 * (hooks/factory-role-policy.ts) covers the rest, e.g. a worker's path limit.
 *
 * Claude Code has path-scoped permission rules but only through settings, so a claude role gets
 * a settings file (`--settings`, which MERGES with the user's own settings, hooks included).
 * Verified against claude 2.1.346 on Windows: `permissions.blockWritesOutsideWorkingDirectories`
 * refuses file-tool writes outside the launch directory in every permission mode, and
 * `Edit(...)` deny rules stop the file tools AND shell redirects/`cp` into the paths they name.
 * `Edit(//**)` is not a way to say "only here": a deny can never be carved out by an allow.
 */
import { isAbsolute, resolve } from 'node:path';
import type { RoleDefinition } from '../types/factory.js';
import type { HookProvider } from './hooks/hook-normaliser.js';

export interface RoleSpawnOptions {
  /** Extra directories a write:worktree session must be able to write (see worktreeWritableGitDirs). */
  writableDirs?: readonly string[];
  /** Path of the claude settings file for this session (see claudeRoleSettings), when the provider is claude. */
  claudeSettingsPath?: string;
}

/**
 * Whether Helm can confine file writes for `provider` with spawn arguments alone (no hook): codex has
 * a sandbox, claude has a permissions file. The capability table the enforcement level is derived
 * from; copilot and a tool Helm cannot classify have none, and lean on hooks or on nothing.
 */
export function spawnConfinement(role: Pick<RoleDefinition, 'write'>, provider: HookProvider | null): boolean {
  if (role.write === 'any') return false;
  return provider === 'codex' || provider === 'claude';
}

/**
 * Extra command-line arguments for a session of `provider` working as `role`. A provider Helm has
 * no arguments for (copilot, a plain shell, an API tool) gets none: the role still starts, and the
 * enforcement level (role-enforcement.ts) tells the UI how little of it holds.
 */
export function roleSpawnArgs(role: RoleDefinition, provider: HookProvider | null, options: RoleSpawnOptions = {}): string {
  if (role.write === 'any') return '';
  switch (provider) {
    case 'codex': {
      // Nobody answers a prompt in a factory session, so approvals are off (-a never); the sandbox is
      // the limit. Under "never" codex refuses MCP calls that need approval, so Helm's own tools are
      // pre-approved: without them a role cannot report, spawn or merge.
      const unattended = '-a never -c mcp_servers.helm.default_tools_approval_mode="approve"';
      // A worktree's git metadata lives outside it, so a worker's commit needs those dirs writable too.
      return role.write === 'none'
        ? `--sandbox read-only ${unattended}`
        : ['--sandbox workspace-write', ...(options.writableDirs ?? []).map(dir => `--add-dir "${dir}"`), unattended].join(' ');
    }
    case 'claude': {
      if (!options.claudeSettingsPath) {
        throw new Error(`Role "${role.id}" needs a settings file to confine Claude Code, and Helm has nowhere to write it.`);
      }
      const settings = `--settings "${options.claudeSettingsPath}"`;
      return role.write === 'none' ? `--disallowedTools Edit,Write,NotebookEdit ${settings}` : settings;
    }
    default:
      return '';
  }
}

export interface ClaudeRoleSettings {
  permissions: {
    deny: string[];
    blockWritesOutsideWorkingDirectories?: true;
  };
}

/**
 * The permission settings of a claude session under `role`.
 *  - write:none: no file write by any route Claude Code checks (the tools are also removed by flag).
 *  - write:worktree: file tools only inside the launch directory, never git metadata, and no write
 *    into the main checkout by any route Claude Code checks (a worker's worktree is not inside it).
 * Shell writes that Claude Code cannot parse (scripts, `python -c`) are not covered: see the docs.
 */
export function claudeRoleSettings(
  role: RoleDefinition,
  options: { mainCheckout?: string | null; protectedDirs?: readonly string[] } = {},
): ClaudeRoleSettings {
  // Helm's own configuration (settings, tokens, role files) is no business of a confined session, whatever it may write.
  const unreadable = (options.protectedDirs ?? []).map(dir => `Read(${claudeAbsolutePattern(dir)}/**)`);
  if (role.write === 'none') return { permissions: { deny: ['Edit(//**)', ...unreadable] } };
  const deny = ['Edit(**/.git/**)', 'Edit(**/.git)'];
  if (options.mainCheckout) deny.push(`Edit(${claudeAbsolutePattern(options.mainCheckout)}/**)`);
  return { permissions: { deny: [...deny, ...unreadable], blockWritesOutsideWorkingDirectories: true } };
}

/** Claude Code's absolute path form: `//` then the POSIX path, a Windows drive as `/c/...`. */
export function claudeAbsolutePattern(path: string): string {
  const absolute = isAbsolute(path) ? path : resolve(path);
  const posix = absolute.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\/(.*)$/.exec(posix);
  return drive ? `//${drive[1].toLowerCase()}/${drive[2]}`.replace(/\/+$/, '') : `/${posix}`.replace(/\/+$/, '');
}

/** Flags that lift a CLI's own sandbox or approval gate, which a role's confinement relies on. */
const BYPASS_FLAGS: Array<{ pattern: RegExp; name: string; onlyFor?: 'none' }> = [
  { pattern: /--dangerously-bypass-approvals-and-sandbox\b/, name: '--dangerously-bypass-approvals-and-sandbox' },
  { pattern: /(?:^|\s)--yolo\b/, name: '--yolo' },
  { pattern: /--(?:allow-)?dangerously-skip-permissions\b/, name: '--dangerously-skip-permissions' },
  { pattern: /--permission-mode[=\s]+["']?bypassPermissions/i, name: '--permission-mode bypassPermissions' },
  { pattern: /(?:--sandbox|(?:^|\s)-s)[=\s]+["']?danger-full-access["']?/, name: '--sandbox danger-full-access' },
  { pattern: /(?:--config|(?:^|\s)-c)[=\s]+["']?sandbox_mode\s*=\s*["']?danger-full-access["']?/, name: '-c sandbox_mode=danger-full-access' },
  { pattern: /(?:--config|(?:^|\s)-c)[=\s]+["']?sandbox_mode\s*=\s*["']?workspace-write["']?/, name: '-c sandbox_mode=workspace-write', onlyFor: 'none' },
  { pattern: /--allow-all-paths\b/, name: '--allow-all-paths' },
  { pattern: /--allow-all-tools\b/, name: '--allow-all-tools' },
  { pattern: /--allow-all\b(?!-)/, name: '--allow-all' },
  { pattern: /--full-auto\b/, name: '--full-auto', onlyFor: 'none' },
];

/** The first sandbox-bypass flag found in the command lines a CLI type would start with, or null. */
export function findSandboxBypass(role: RoleDefinition, commandLines: ReadonlyArray<string | undefined>): string | null {
  const text = commandLines.filter((line): line is string => typeof line === 'string').join('\n');
  for (const flag of BYPASS_FLAGS) {
    if (flag.onlyFor && flag.onlyFor !== role.write) continue;
    if (flag.pattern.test(text)) return flag.name;
  }
  return null;
}

/**
 * The command line with every sandbox-bypass flag removed. A confined role's own flags are appended
 * after the CLI type's command, and a bypass left in front would void them (and makes `codex resume`
 * refuse `--add-dir` outright), so confinement wins over the CLI type's convenience flags.
 */
export function stripSandboxBypass(role: RoleDefinition, text: string, separator = ' '): string {
  let out = text;
  for (const flag of BYPASS_FLAGS) {
    if (flag.onlyFor && flag.onlyFor !== role.write) continue;
    out = out.replace(new RegExp(flag.pattern.source, `${flag.pattern.flags.replace('g', '')}g`), separator);
  }
  return out.split(separator).filter(Boolean).join(separator);
}

/** Split an argument string on whitespace, honouring "double" and 'single' quotes, so a path with a space stays one argument. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started || current) args.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
  }
  if (started || current) args.push(current);
  return args;
}
