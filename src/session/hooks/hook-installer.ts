/**
 * HookInstaller — install, update and remove Helm's hooks in each CLI's own
 * user-level config, system-wide, once per CLI (not per session).
 *
 * The FIRST code in Helm that writes to a directory Helm does not own
 * (~/.claude, ~/.codex, ~/.copilot). It is the user's own CLI config, not the
 * repo working tree — but the courtesy is the same: Helm writes ONE owned
 * block and never touches the rest. Helm-owned entries are identified by the
 * shim path inside their command, not by a marker field, so nothing depends
 * on the CLIs tolerating unknown keys.
 *
 * Python is NOT guaranteed on an end user's machine (Helm ships as a packaged
 * EXE). The installer probes for a working interpreter first: found → install;
 * not found → install NOTHING. A hook config pointing at an interpreter that
 * isn't there is a feature that silently does nothing, which is worse than
 * one that visibly refused.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { CliHooksIntegration } from '../../config/loader.js';
import type { HookProvider } from './hook-normaliser.js';
import { defaultLoginDir, loginDirKey } from './login-folders.js';
import { logger } from '../../utils/logger.js';

const execFileAsync = promisify(execFile);
const CLAUDE_STATUSLINE_CONFIG = 'helm-claude-statusline.json';
const NATIVE_SHIM = 'helm-hook.exe';

export type HookIntegrationStatus = 'installed' | 'outdated' | 'not-installed' | 'interpreter-missing';

export interface ResolvedInterpreter {
  command: string;
  args: string[];
}

export interface HookInstallerDeps {
  homeDir(): string;
  shimPath: string;
  /**
   * Runs `<command> <args> --version`. Injectable so tests fake the probe
   * instead of the filesystem — the writes themselves are always real.
   */
  runCommand?(command: string, args: string[]): Promise<{ code: number }>;
}

export interface HookInstallResult {
  status: HookIntegrationStatus;
  written: boolean;
}

export interface HookUninstallResult {
  changed: boolean;
}

/** Probe order: PATH pythons first, then the Windows launcher. */
const INTERPRETER_CANDIDATES: ResolvedInterpreter[] = [
  { command: 'python', args: [] },
  { command: 'python3', args: [] },
  { command: 'py', args: ['-3'] },
];

async function defaultRunCommand(command: string, args: string[]): Promise<{ code: number }> {
  try {
    await execFileAsync(command, [...args, '--version'], { timeout: 8_000 });
    return { code: 0 };
  } catch (error) {
    // A non-zero exit surfaces as error.code; ENOENT means no such command.
    const code = typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : 1;
    return { code };
  }
}

/** Resolve a working interpreter, or null when none of the candidates runs. */
export async function probeInterpreter(deps: HookInstallerDeps): Promise<ResolvedInterpreter | null> {
  const run = deps.runCommand ?? defaultRunCommand;
  for (const candidate of INTERPRETER_CANDIDATES) {
    try {
      const { code } = await run(candidate.command, candidate.args);
      if (code === 0) return candidate;
    } catch {
      // Candidate unusable on this machine — try the next.
    }
  }
  return null;
}

/**
 * One hook command line: interpreter, shim, provider, event.
 *
 * Claude Code and Copilot shell out (cmd /C), so the shim path is ALWAYS
 * quoted for them — a path is user-controlled and any shell-significant
 * character in it would otherwise split or reinterpret the command.
 * Codex spawns hook commands with no shell quote handling, so a quoted part
 * fails to spawn outright — "Hook failed, exit 1" on every event, all hook
 * features silently dead. Codex therefore stays unquoted. Every other part
 * is quoted only when it contains whitespace.
 */
function hookCommand(deps: HookInstallerDeps, interpreter: ResolvedInterpreter, provider: HookProvider, event: string): string {
  const native = nativeShimPath(deps);
  const program = native ?? deps.shimPath;
  const parts = native ? [native, provider, event] : [interpreter.command, ...interpreter.args, deps.shimPath, provider, event];
  if (provider === 'codex') {
    warnIfCodexCannotSpawn(parts, program);
    return parts.join(' ');
  }
  const command = parts
    .map((part) => (part === program || /\s/.test(part) ? `"${part}"` : part))
    .join(' ');
  // Copilot runs hooks through PowerShell, where a leading quoted path is a
  // string literal and the next word a parse error (exit 1 = denied tool call).
  return provider === 'copilot' && native ? `& ${command}` : command;
}

/**
 * The native shim (tools/hook-shim, Go) when the build produced one. Hooks fire
 * on every tool call, and Python's start-up plus imports cost ~150 ms each; the
 * native one does the same forward in a few. The Python shim stays the fallback
 * and still serves the status line.
 */
function nativeShimPath(deps: HookInstallerDeps): string | null {
  const native = path.join(path.dirname(deps.shimPath), NATIVE_SHIM);
  return process.platform === 'win32' && existsSync(native) ? native : null;
}

/** Every command Helm writes runs a file in the shim dir whose name starts with this. */
function ownerMarker(deps: HookInstallerDeps): string {
  return path.join(path.dirname(deps.shimPath), 'helm-hook');
}

/**
 * Where one login folder's hook config lives and which statusline backup is its
 * own. The default folder keeps the historical backup name; every other folder
 * gets a name derived from its path, passed to the shim as the statusline
 * argument — two accounts wrapping two different original status lines must
 * not share one backup.
 */
interface HookTarget {
  configFile: string;
  /** Extra shim argument naming this folder's backup; absent for the default folder. */
  statuslineArg?: string;
  statuslineBackupName: string;
}

function resolveTarget(hooks: CliHooksIntegration, deps: HookInstallerDeps, loginDir?: string): HookTarget {
  // A relative folder is resolved by the CLI against its own cwd, which Helm cannot know.
  if (loginDir && !path.isAbsolute(loginDir)) throw new Error(`Login folder must be an absolute path: ${loginDir}`);
  const relative = hooks.configPath.replace(/^~[\\/]/, '').split(/[\\/]/);
  const home = deps.homeDir();
  const isDefault = !loginDir || loginDirKey(loginDir) === loginDirKey(defaultLoginDir(hooks.provider, home));
  if (isDefault) {
    return { configFile: path.join(home, ...relative), statuslineBackupName: CLAUDE_STATUSLINE_CONFIG };
  }
  const digest = createHash('sha1').update(loginDirKey(loginDir)).digest('hex').slice(0, 10);
  const name = `${CLAUDE_STATUSLINE_CONFIG.replace(/\.json$/, '')}-${digest}.json`;
  return {
    configFile: path.join(loginDir, ...relative.slice(1)),
    statuslineArg: name,
    statuslineBackupName: name,
  };
}

/** The config file a login folder's hooks are written to (default folder when none given). */
export function hookConfigFile(hooks: CliHooksIntegration, deps: HookInstallerDeps, loginDir?: string): string {
  return resolveTarget(hooks, deps, loginDir).configFile;
}

function statuslineCommand(deps: HookInstallerDeps, interpreter: ResolvedInterpreter, target: HookTarget): string {
  return [interpreter.command, ...interpreter.args, deps.shimPath, 'statusline', ...(target.statuslineArg ? [target.statuslineArg] : [])]
    .map((part) => (part === deps.shimPath || /\s/.test(part) ? `"${part}"` : part))
    .join(' ');
}

function statuslineConfigPath(deps: HookInstallerDeps, target: HookTarget): string {
  return path.join(path.dirname(deps.shimPath), target.statuslineBackupName);
}

function readBackupNamed(deps: HookInstallerDeps, name: string): { command: string } | undefined {
  const file = path.join(path.dirname(deps.shimPath), name);
  if (!existsSync(file)) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const command = (value as { command?: unknown }).command;
    return typeof command === 'string' && command.length > 0 ? { command } : undefined;
  } catch {
    return undefined;
  }
}

function readStatuslineBackup(deps: HookInstallerDeps, target: HookTarget): { command: string } | undefined {
  return readBackupNamed(deps, target.statuslineBackupName);
}

/**
 * The backup a Helm statusline wrapper points at: its argument, or the default
 * name when it has none. A settings file copied between accounts, or a folder
 * that moved or is spelled another way (junction, 8.3), carries a wrapper
 * naming a backup that is not this folder's own.
 */
function backupNameOf(command: string): string {
  return /(?:^|\s)statusline\s+"?(helm-claude-statusline-[0-9a-f]+\.json)"?(?:\s|$)/.exec(command)?.[1] ?? CLAUDE_STATUSLINE_CONFIG;
}

function writeStatuslineBackup(deps: HookInstallerDeps, target: HookTarget, command: string): void {
  const file = statuslineConfigPath(deps, target);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ command }, null, 2));
}

function removeStatuslineBackup(deps: HookInstallerDeps, target: HookTarget): void {
  const file = statuslineConfigPath(deps, target);
  if (existsSync(file)) unlinkSync(file);
}

function isOurStatusline(command: unknown, deps: HookInstallerDeps): command is string {
  return typeof command === 'string'
    && command.includes(deps.shimPath)
    && /(?:^|\s)statusline(?:\s|$)/.test(command);
}

function installClaudeStatusline(
  obj: JsonRecord,
  deps: HookInstallerDeps,
  interpreter: ResolvedInterpreter,
  target: HookTarget,
): boolean {
  const statusLine = obj.statusLine;
  if (!statusLine || typeof statusLine !== 'object' || Array.isArray(statusLine)) return false;
  const status = statusLine as JsonRecord;
  const command = status.command;
  if (typeof command !== 'string' || command.trim().length === 0) return false;

  const desired = statuslineCommand(deps, interpreter, target);
  if (isOurStatusline(command, deps)) {
    if (command === desired) return false;
    // Re-pointing the wrapper must not strand the user's original status line:
    // bring it across from the backup the old wrapper named, so uninstall can
    // still restore it. The old backup stays — another folder may still use it.
    if (!existsSync(statuslineConfigPath(deps, target))) {
      const carried = readBackupNamed(deps, backupNameOf(command));
      if (carried) writeStatuslineBackup(deps, target, carried.command);
    }
    status.command = desired;
    return true;
  }

  writeStatuslineBackup(deps, target, command);
  status.command = desired;
  return true;
}

function statuslineIsCurrent(obj: JsonRecord, deps: HookInstallerDeps, interpreter: ResolvedInterpreter, target: HookTarget): boolean {
  const statusLine = obj.statusLine;
  if (!statusLine || typeof statusLine !== 'object' || Array.isArray(statusLine)) return true;
  const command = (statusLine as JsonRecord).command;
  if (typeof command !== 'string' || command.trim().length === 0) return true;
  return isOurStatusline(command, deps)
    && command === statuslineCommand(deps, interpreter, target);
}

function uninstallClaudeStatusline(obj: JsonRecord, deps: HookInstallerDeps, target: HookTarget): boolean {
  const statusLine = obj.statusLine;
  const command = statusLine && typeof statusLine === 'object' && !Array.isArray(statusLine)
    ? (statusLine as JsonRecord).command
    : undefined;
  const ownBackup = readStatuslineBackup(deps, target);
  let changed = false;
  if (isOurStatusline(command, deps)) {
    // Never drop the key while an original is known: fall back to the backup
    // the wrapper itself names when this folder has none of its own.
    const backup = ownBackup ?? readBackupNamed(deps, backupNameOf(command));
    if (backup) (statusLine as JsonRecord).command = backup.command;
    else delete obj.statusLine;
    changed = true;
  }
  if (ownBackup || existsSync(statuslineConfigPath(deps, target))) {
    removeStatuslineBackup(deps, target);
    changed = true;
  }
  return changed;
}

/** Even quoted, codex cannot run a spaced command — say so instead of installing a hook that fails invisibly. */
function warnIfCodexCannotSpawn(parts: string[], shimPath: string): void {
  if (!parts.some((part) => /\s/.test(part))) return;
  logger.warn(
    `[HookInstaller] Shim path contains spaces and codex cannot spawn quoted hook programs — codex hooks will fail until the shim lives at a space-free path: ${shimPath}`,
  );
}

/** The matcher-group shape Claude's and Codex's nested config expects. */
function desiredGroup(command: string): Record<string, unknown> {
  return { matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] };
}

/** The flat entry shape Copilot's hooks files expect. */
function desiredCopilotEntry(command: string): Record<string, unknown> {
  return { type: 'command', command, timeoutSec: 10 };
}

function isCopilot(hooks: CliHooksIntegration): boolean {
  return hooks.provider === 'copilot';
}

type JsonRecord = Record<string, unknown>;

function readConfigFile(file: string): JsonRecord | null {
  if (!existsSync(file)) return null;
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Hook config file is not a JSON object: ${file}`);
  }
  return parsed as JsonRecord;
}

function writeConfigFile(file: string, obj: JsonRecord): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(obj, null, 2));
}

/** A nested matcher-group is ours when any of its handlers runs our shim. */
function isOurGroup(group: unknown, marker: string): boolean {
  if (!group || typeof group !== 'object') return false;
  const handlers = (group as { hooks?: unknown }).hooks;
  if (!Array.isArray(handlers)) return false;
  return handlers.some(
    (handler) =>
      !!handler &&
      typeof handler === 'object' &&
      typeof (handler as { command?: unknown }).command === 'string' &&
      ((handler as { command: string }).command as string).includes(marker),
  );
}

/** A flat Copilot entry is ours when its command runs our shim. */
function isOurEntry(entry: unknown, marker: string): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const command = (entry as { command?: unknown }).command;
  return typeof command === 'string' && command.includes(marker);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Install or update Helm's hook block. Idempotent: an already-current file is
 * left untouched (written=false). Never installs without a working interpreter.
 */
export async function installCliHooks(hooks: CliHooksIntegration, deps: HookInstallerDeps, loginDir?: string): Promise<HookInstallResult> {
  const interpreter = await probeInterpreter(deps);
  if (!interpreter) {
    logger.warn(`[HookInstaller] No Python interpreter found — installing nothing for ${hooks.provider}`);
    return { status: 'interpreter-missing', written: false };
  }

  const target = resolveTarget(hooks, deps, loginDir);
  const file = target.configFile;
  const obj = readConfigFile(file) ?? {};
  const hooksBlock = (obj.hooks as JsonRecord | undefined) ?? {};
  obj.hooks = hooksBlock;
  if (isCopilot(hooks) && obj.version === undefined) obj.version = 1;

  let changed = hooks.provider === 'claude' ? installClaudeStatusline(obj, deps, interpreter, target) : false;
  for (const event of hooks.events) {
    const command = hookCommand(deps, interpreter, hooks.provider, event);
    const desired = isCopilot(hooks) ? desiredCopilotEntry(command) : desiredGroup(command);
    const existing = Array.isArray(hooksBlock[event]) ? (hooksBlock[event] as unknown[]) : [];
    const isOurs = isCopilot(hooks) ? isOurEntry : isOurGroup;
    const ours = existing.filter((entry) => isOurs(entry, ownerMarker(deps)));
    const kept = existing.filter((entry) => !isOurs(entry, ownerMarker(deps)));
    // Already current: exactly our desired entry and nothing stale of ours.
    if (ours.length === 1 && sameJson(ours[0], desired)) continue;
    hooksBlock[event] = [...kept, desired];
    changed = true;
  }

  if (!changed) return { status: 'installed', written: false };
  writeConfigFile(file, obj);
  logger.info(`[HookInstaller] Installed ${hooks.provider} hooks for ${hooks.events.length} events in ${file}`);
  return { status: 'installed', written: true };
}

/** Remove Helm's hook block and ONLY that block. Never throws on a clean state. */
export function uninstallCliHooks(hooks: CliHooksIntegration, deps: HookInstallerDeps, loginDir?: string): HookUninstallResult {
  const target = resolveTarget(hooks, deps, loginDir);
  const file = target.configFile;
  const obj = readConfigFile(file);
  if (!obj) {
    const backupExists = hooks.provider === 'claude' && existsSync(statuslineConfigPath(deps, target));
    if (backupExists) removeStatuslineBackup(deps, target);
    return { changed: backupExists };
  }
  let changed = false;
  const hooksBlock = obj.hooks;
  if (hooksBlock && typeof hooksBlock === 'object' && !Array.isArray(hooksBlock)) {
    const isOurs = isCopilot(hooks) ? isOurEntry : isOurGroup;
    for (const event of Object.keys(hooksBlock as JsonRecord)) {
      const existing = (hooksBlock as JsonRecord)[event];
      if (!Array.isArray(existing)) continue;
      const kept = existing.filter((entry) => !isOurs(entry, ownerMarker(deps)));
      if (kept.length === existing.length) continue;
      changed = true;
      if (kept.length === 0) delete (hooksBlock as JsonRecord)[event];
      else (hooksBlock as JsonRecord)[event] = kept;
    }

    if (Object.keys(hooksBlock as JsonRecord).length === 0) delete obj.hooks;
  }
  if (hooks.provider === 'claude') changed = uninstallClaudeStatusline(obj, deps, target) || changed;
  if (!changed) return { changed: false };

  // The Helm-owned Copilot file goes away entirely only when it holds nothing
  // of the user's — an empty `hooks` plus the version stamp is pure residue.
  if (isCopilot(hooks) && obj.hooks === undefined && Object.keys(obj).every((key) => key === 'version' || key === 'hooks')) {
    // The Helm-owned file holds nothing of the user's — take the whole file.
    unlinkSync(file);
    logger.info(`[HookInstaller] Removed the Helm-owned hook file ${file}`);
    return { changed: true };
  }

  writeConfigFile(file, obj);
  logger.info(`[HookInstaller] Removed Helm hooks from ${file}`);
  return { changed: true };
}

/**
 * Read the install state off DISK (never a stored flag), with the interpreter
 * probe ahead of file state: a missing interpreter is shown, not hidden, even
 * when a stale block is still on disk. Callers that already probed pass the
 * resolved interpreter in — undefined means "probe here".
 */
export async function readHookIntegrationStatus(
  hooks: CliHooksIntegration,
  deps: HookInstallerDeps,
  interpreter?: ResolvedInterpreter | null,
  loginDir?: string,
): Promise<HookIntegrationStatus> {
  const resolved = interpreter === undefined ? await probeInterpreter(deps) : interpreter;
  if (!resolved) return 'interpreter-missing';

  const target = resolveTarget(hooks, deps, loginDir);
  const file = target.configFile;
  const obj = readConfigFile(file);
  const hooksBlock = obj?.hooks;
  if (!hooksBlock || typeof hooksBlock !== 'object' || Array.isArray(hooksBlock)) return 'not-installed';

  const isOurs = isCopilot(hooks) ? isOurEntry : isOurGroup;
  let foundAny = false;
  let complete = true;
  for (const event of hooks.events) {
    const existing = Array.isArray((hooksBlock as JsonRecord)[event]) ? ((hooksBlock as JsonRecord)[event] as unknown[]) : [];
    const ours = existing.filter((entry) => isOurs(entry, ownerMarker(deps)));
    if (ours.length === 0) {
      // A registered event with no Helm entry on disk: a partial (or trimmed)
      // install counts as outdated, never as installed.
      complete = false;
      continue;
    }
    foundAny = true;
    const command = hookCommand(deps, resolved, hooks.provider, event);
    const desired = isCopilot(hooks) ? desiredCopilotEntry(command) : desiredGroup(command);
    if (!ours.some((entry) => sameJson(entry, desired))) complete = false;
  }
  if (!foundAny) return 'not-installed';
  if (hooks.provider === 'claude' && !statuslineIsCurrent(obj ?? {}, deps, resolved, target)) complete = false;
  return complete ? 'installed' : 'outdated';
}

export interface HookSnippet {
  /** The CLI's user-level config file, in the `~/` form (never per-project). */
  configPath: string;
  /** The exact block to merge into that file, pretty-printed JSON. */
  snippet: string;
}

/**
 * The hook block a fresh install WOULD write — the settings pane shows it
 * ready to copy. Built from the same desiredGroup/desiredCopilotEntry
 * builders installCliHooks writes with, so copy and install can never drift.
 * A missing interpreter renders as a <python> placeholder: the snippet stays
 * honest about needing one without fabricating a path that isn't there.
 */
export function buildHookSnippet(
  hooks: CliHooksIntegration,
  deps: HookInstallerDeps,
  interpreter: ResolvedInterpreter | null,
): HookSnippet {
  const resolved = interpreter ?? { command: '<python>', args: [] };
  const hooksBlock: JsonRecord = {};
  for (const event of hooks.events) {
    const command = hookCommand(deps, resolved, hooks.provider, event);
    hooksBlock[event] = [isCopilot(hooks) ? desiredCopilotEntry(command) : desiredGroup(command)];
  }
  const body: JsonRecord = isCopilot(hooks) ? { version: 1, hooks: hooksBlock } : { hooks: hooksBlock };
  return { configPath: hooks.configPath, snippet: JSON.stringify(body, null, 2) };
}
