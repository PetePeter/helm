import { homedir } from 'node:os';
import { isFactoryRole } from './hooks/role-context.js';
import { randomUUID } from 'crypto';
import type { ConfigLoader, ResolvedCliType } from '../config/loader.js';
import { resolveCliTypeEnv } from '../config/loader-helpers.js';
import { mintSessionAuthToken } from '../mcp/session-auth.js';
import type { SessionManager } from './manager.js';
import { BUILTIN_SHELL_CLI_TYPE, type SessionInfo } from '../types/session.js';
import type { PtyManager, PtyProcess } from './pty-manager.js';
import type { DeliveryContext } from './delivery-context.js';
import { logger } from '../utils/logger.js';
import { fillTemplate, sessionTemplateValues } from '../config/template-placeholders.js';
import { toHeaderSafeName } from '../utils/header-safe-name.js';
import { normalizeProjectPath } from './project-identity.js';
import { getApiSessionHost } from './api/api-session-host.js';
import { getComfyUiSessionHost } from './comfyui/comfyui-session-host.js';
import { assertCwdInProfileProjects, getDefaultProfileProjectCwd } from './profile-spawn-cwd.js';
import { scheduleSessionReloadPrompt } from './session-reload-prompt.js';
import { getActiveSandbox } from '../utils/sandbox-state.js';
import { sandboxMcpFamily, sandboxMcpLaunch } from '../utils/sandbox.js';
import { ADHOC_ROLE_ID } from './role-manager.js';
import type { RoleDefinition } from '../types/factory.js';
import { claudeRoleSettings, roleSpawnArgs, splitArgs, stripSandboxBypass } from './role-spawn-args.js';
import { ensureCodexFolderTrusted } from './codex-folder-trust.js';
import { resolveLoginDir } from './hooks/login-folders.js';
import { worktreeMainCheckout, worktreeWritableGitDirs } from './factory-git.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inferCliProvider } from './hooks/hook-providers.js';

export { resolveInitialPromptConfig } from './session-reload-prompt.js';

/** Nominal size for an adopted API session; it renders line output, so size is cosmetic. */
const API_SESSION_SIZE = { cols: 120, rows: 30 };
/** A resume that fails within this window never started a conversation
 *  (e.g. claude's "No conversation found"); it is retried once as a fresh spawn. */
export const RESUME_FAST_EXIT_MS = 5000;

export interface SessionSpawnPreparation {
  /** Context fields needed by SessionStart, committed with the successor row. */
  sessionContext?: Pick<SessionInfo, 'mission' | 'currentPlanId'>;
  /** Reverse external context seeding if the process cannot be created. */
  rollback?: () => void;
}

export interface ConfiguredSessionSpawnParams {
  ptyManager: PtyManager;
  sessionManager: SessionManager;
  configLoader?: ConfigLoader;
  sessionId?: string;
  cliType?: string;
  sessionName?: string;
  command?: string;
  args?: string[];
  /** Extra arguments appended to the resolved command, e.g. a scheduled task's cliParams. */
  extraArgs?: string;
  cwd?: string;
  resumeSessionName?: string;
  /** The CLI's own thread id for `{cliThreadId}`, when the caller holds it and the
   *  session record does not (a recycle-bin restore). Defaults to the session's. */
  resumeThreadId?: string;
  /** Fresh spawn under this existing cliSessionName (the resume fallback); updates the row in place. */
  freshSessionName?: string;
  contextText?: string;
  /** contextText carries untrusted data: deliver every brace as text. */
  contextTextLiteral?: boolean;
  /** Leave out the CLI type's configured initial prompt (rename still runs) — an unattended run must not inherit interactive house rules. */
  skipInitialPrompt?: boolean;
  /** Delivery context for contextText; background keeps a scheduled run out of the foreground. */
  contextDeliveryContext?: DeliveryContext;
  onPromptComplete?: () => void;
  onPromptCancel?: (cancel: () => void) => void;
  fallbackCompleteDelayMs?: number;
  markRestored?: (sessionId: string) => void;
  /** Remote Fleet peer that requested this spawn, when it came in over the peer proxy. */
  createdByPeerId?: string;
  /** Paired phone that requested this spawn, when it came in over the mobile proxy. */
  createdByMobileDeviceId?: string;
  /** Local or proxy creator for startup-prompt reporting; transient and never persisted. */
  creatorSessionId?: string;
  /** Born with its role/lock so no listener ever sees it as a plain session (the operator). */
  role?: SessionInfo['role'];
  /** Software Factory role id; absent = adhoc (a resume keeps the one its row already has). */
  factoryRoleId?: string;
  /** The factory instance the session works in. */
  factoryId?: string;
  /** Set when the role is not fully enforced on this CLI (see role-enforcement.ts): recorded on the row so the UI can warn. */
  roleEnforcement?: 'partial' | 'none';
  locked?: boolean;
  /** Seed session-scoped reload context before its first CLI hook can run. */
  prepareSession?: (sessionId: string) => SessionSpawnPreparation | undefined;
}

export interface ConfiguredSessionSpawnResult {
  sessionId: string;
  cliSessionName: string;
  pty: PtyProcess;
  rawCommand?: string;
  command?: string;
  args?: string[];
}

export function spawnConfiguredSession(params: ConfiguredSessionSpawnParams): ConfiguredSessionSpawnResult {
  const profileRuntime = params.sessionManager.getSpawnCwdContext?.();
  const cwd = params.cwd ?? getDefaultProfileProjectCwd(profileRuntime ?? {});
  assertCwdInProfileProjects(profileRuntime ?? {}, cwd);
  const now = Date.now();
  const sessionId = params.sessionId ?? randomUUID();
  // Resolve once, up front: the session records the canonical uuid, never the
  // slug or display name the caller happened to use.
  const isShellSession = params.cliType === BUILTIN_SHELL_CLI_TYPE;
  const resolved = isShellSession ? undefined : resolveCliType(params.configLoader, params.cliType);
  const cliType = isShellSession ? BUILTIN_SHELL_CLI_TYPE : resolved?.id ?? params.cliType ?? 'unknown';
  const cfg = resolved?.config;
  // Falling back to the raw ref would name sessions after a UUID, so prefer the
  // human label whenever the type resolved.
  const sessionName = isShellSession
    ? 'Shell'
    : params.sessionName?.trim()
      || cfg?.displayName
      || cfg?.name
      || params.cliType
      || 'unknown';
  const isResume = Boolean(params.resumeSessionName);
  const isFallback = !isResume && Boolean(params.freshSessionName);
  const cliSessionName = params.resumeSessionName || params.freshSessionName || randomUUID();
  const cliThreadId = isResume
    ? params.resumeThreadId ?? params.sessionManager.getSession(sessionId)?.cliThreadId
    : undefined;
  const normalizedCwd = normalizeProjectPath(cwd);
  // A restart or bin-restore resume names no role of its own: the row (or the
  // caller, for a bin entry) carries it, and it must keep applying.
  const factoryRoleId = params.factoryRoleId
    ?? (isResume ? params.sessionManager.getSession(sessionId)?.factoryRoleId : undefined);
  const { args: roleArgs, role: confiningRole } = resolveRoleArgs(params, factoryRoleId, cfg, normalizedCwd, sessionId);
  if (cfg?.api && cfg?.comfyUi) throw new Error('A tool type cannot be both API and ComfyUI');

  // An API tool has no CLI: Helm hosts the agent loop and adopts it like a Remote row.
  const apiProcess = cfg?.api
    ? getApiSessionHost().create({
      sessionId, userProfileId: params.sessionManager.getUserProfileId(), sessionName, cliSessionName, cliType, cwd: normalizedCwd, api: cfg.api,
      // The type's own env entries (with ${VAR} substitution) are where its API key lives.
      env: resolveConfiguredSpawnEnv(params.configLoader, params.cliType),
    })
    : null;
  const comfyUiProcess = cfg?.comfyUi
    ? getComfyUiSessionHost().create(sessionId, cfg.comfyUi, params.sessionManager.getUserProfileId())
    : null;
  // Copy context before creating a process: the new CLI may call SessionStart
  // as soon as its PTY is live, and artifacts are read by the hook by session id.
  const preparation = params.prepareSession?.(sessionId);
  let startNotified = false;
  let launched: { pty: PtyProcess; rawCommand?: string; command?: string; args?: string[] } | undefined;
  let removeRegisteredSessionOnFailure = false;
  try {
    if (comfyUiProcess) {
      params.ptyManager.adopt(sessionId, comfyUiProcess, API_SESSION_SIZE);
      launched = { pty: comfyUiProcess };
    } else if (apiProcess) {
      params.ptyManager.adopt(sessionId, apiProcess, API_SESSION_SIZE);
      launched = { pty: apiProcess };
    } else if (isShellSession && !params.command) {
      launched = { pty: params.ptyManager.spawn({ sessionId, cwd: normalizedCwd }) };
    } else {
      params.sessionManager.notifySessionStarting?.({
        sessionId,
        cliType,
        ...(params.creatorSessionId ? { creatorSessionId: params.creatorSessionId } : {}),
      });
      startNotified = true;
      launched = spawnCliProcess(roleArgs ? { ...params, extraArgs: [params.extraArgs, roleArgs].filter(Boolean).join(' ') } : params, { cfg, sessionId, sessionName, cliSessionName, cliThreadId, isResume, cwd: normalizedCwd, confiningRole });
    }
    const { pty } = launched;
    const sessionInfo = {
      id: sessionId,
      name: sessionName,
      cliType,
      processId: pty.pid,
      ...(normalizedCwd ? { workingDir: normalizedCwd } : {}),
      cliSessionName,
      // A fallback starts a new conversation: the failed resume's thread id is stale.
      ...(cliThreadId ? { cliThreadId } : isFallback ? { cliThreadId: undefined } : {}),
      lastOutputAt: now,
      ...(params.createdByPeerId ? { createdByPeerId: params.createdByPeerId } : {}),
      ...(params.createdByMobileDeviceId ? { createdByMobileDeviceId: params.createdByMobileDeviceId } : {}),
      ...(params.role ? { role: params.role } : {}),
      ...(factoryRoleId ? { factoryRoleId } : {}),
      ...(params.factoryId ? { factoryId: params.factoryId } : {}),
      ...(params.roleEnforcement && factoryRoleId ? { roleEnforcement: params.roleEnforcement } : {}),
      ...(params.locked ? { locked: true } : {}),
      ...(preparation?.sessionContext ?? {}),
      ...(apiProcess ? { apiTool: true } : {}),
      ...(comfyUiProcess ? {
        comfyUiTool: true,
        comfyUiProfiles: comfyUiProcess.profiles,
        comfyUiImageSizes: comfyUiProcess.imageSizes,
      } : {}),
      ...(apiProcess && getApiSessionHost().parentOf(sessionId) ? { subagentOf: getApiSessionHost().parentOf(sessionId) } : {}),
    };

    if ((isResume || isFallback) && params.sessionManager.hasSession(sessionId)) {
      params.sessionManager.updateSession(sessionId, sessionInfo);
    } else {
      // addSession may throw after storing the row (for example, an event
      // listener can fail), so remember whether this spawn owns a partial row.
      removeRegisteredSessionOnFailure = !params.sessionManager.hasSession(sessionId);
      params.sessionManager.addSession(sessionInfo);
    }
    // The API host starts only after registration so its first frame has a row.
    apiProcess?.start();
  } catch (error) {
    if (startNotified) {
      try { params.sessionManager.notifySessionSpawnFailed?.(sessionId); }
      catch (notifyError) { logger.error(`[ConfiguredSessionSpawn] Could not release startup observers for ${sessionId}: ${notifyError}`); }
    }
    if (launched) {
      try { params.ptyManager.kill(sessionId); }
      catch (killError) { logger.error(`[ConfiguredSessionSpawn] Could not stop failed session ${sessionId}: ${killError}`); }
    }
    try {
      if (removeRegisteredSessionOnFailure && params.sessionManager.hasSession(sessionId)) {
        params.sessionManager.removeSession(sessionId, { force: true });
      }
    } catch (removeError) {
      logger.error(`[ConfiguredSessionSpawn] Could not remove failed session ${sessionId}: ${removeError}`);
    }
    rollbackSessionPreparation(preparation, sessionId);
    throw error;
  }
  const { pty, rawCommand, command, args } = launched;

  let cancelPrompt: (() => void) | undefined;
  if (isResume && !apiProcess && !comfyUiProcess && !isShellSession) {
    armResumeFallback({ ...params, factoryRoleId }, sessionId, cliSessionName, () => cancelPrompt?.());
  }

  scheduleSessionReloadPrompt({
    ...params,
    onPromptCancel: (cancel) => { cancelPrompt = cancel; params.onPromptCancel?.(cancel); },
    sessionId,
    cliSessionName,
    isResume,
    cfg,
    factoryRole: isFactoryRole({ factoryId: params.factoryId, factoryRoleId }),
  });

  return { sessionId, cliSessionName, pty, rawCommand, command, args };
}

/**
 * A resume that dies fast with an error is respawned once on the fresh chain
 * under the same cliSessionName, so the row survives. Only the observed
 * failure decides: prompt evidence cannot tell whether the CLI holds a
 * conversation. The fresh spawn arms nothing, so there is exactly one retry.
 * params carries the resolved factory role, so the fresh spawn keeps its limits.
 */
function armResumeFallback(
  params: ConfiguredSessionSpawnParams,
  sessionId: string,
  cliSessionName: string,
  cancelPendingPrompt: () => void,
): void {
  const startedAt = Date.now();
  params.ptyManager.interceptExit(sessionId, (exitCode) => {
    if (exitCode === 0 || Date.now() - startedAt > RESUME_FAST_EXIT_MS) return false;
    logger.warn(`[ConfiguredSessionSpawn] Resume of ${sessionId} exited ${exitCode} after ${Date.now() - startedAt}ms — respawning fresh as ${cliSessionName}`);
    cancelPendingPrompt();
    spawnConfiguredSession({
      ...params,
      sessionId,
      resumeSessionName: undefined,
      resumeThreadId: undefined,
      freshSessionName: cliSessionName,
    });
    return true;
  });
}

/**
 * The command-line limits a factory role puts on the session. Throws before
 * anything spawns when the role is unknown or cannot be confined on this CLI
 * type: a session that names a role never starts without its limits.
 */
function resolveRoleArgs(
  params: ConfiguredSessionSpawnParams,
  roleId: string | undefined,
  cfg: ReturnType<ConfigLoader['getCliTypeEntry']> | undefined,
  cwd: string | undefined,
  sessionId: string,
): { args: string; role?: RoleDefinition } {
  if (!roleId || roleId === ADHOC_ROLE_ID) return { args: '' };
  const role = params.sessionManager.getRoleResolver?.()?.(roleId) ?? null;
  if (!role) throw new Error(`Role "${roleId}" is not defined, so the session cannot start under it. Define it with role_set first.`);
  // Helm-hosted tools (API, ComfyUI) have no CLI to flag or hook, whatever they are named.
  const provider = cfg && !cfg.api && !cfg.comfyUi ? inferCliProvider(cfg) : null;
  const claudeSettingsPath = provider === 'claude' && role.write !== 'any'
    ? writeClaudeRoleSettings(params.sessionManager.getRoleSettingsDir?.() ?? null, params.sessionManager.getRoleProtectedDirs?.() ?? [], sessionId, role, cwd)
    : undefined;
  if (provider === 'codex' && role.write === 'worktree' && cwd) trustCodexFolder(params, cwd);
  const args = roleSpawnArgs(role, provider, {
    writableDirs: role.write === 'worktree' && cwd ? worktreeWritableGitDirs(cwd) : [],
    ...(claudeSettingsPath ? { claudeSettingsPath } : {}),
  });
  return args ? { args, role } : { args };
}

/**
 * A confined codex resume needs its folder trusted up front (see codex-folder-trust.ts), in the
 * login folder this CLI type's sessions use. A failure is logged, not thrown: a fresh spawn still
 * gets the trust prompt, which Helm answers.
 */
function trustCodexFolder(params: ConfiguredSessionSpawnParams, cwd: string): void {
  try {
    const env = { ...process.env, ...(resolveConfiguredSpawnEnv(params.configLoader, params.cliType) ?? {}) };
    const login = resolveLoginDir('codex', env, homedir());
    if (login.installable && ensureCodexFolderTrusted(login.dir, cwd)) logger.info(`[ConfiguredSessionSpawn] Trusted ${cwd} for codex in ${login.dir}`);
  } catch (error) {
    logger.warn(`[ConfiguredSessionSpawn] Could not record codex trust for ${cwd}: ${error}`);
  }
}

/** One settings file per session under the profile's config dir (never the repo tree); rewritten on every start so a resume keeps its limits. */
function writeClaudeRoleSettings(dir: string | null, protectedDirs: readonly string[], sessionId: string, role: RoleDefinition, cwd: string | undefined): string {
  if (!dir) throw new Error(`Role "${role.id}" needs a settings file to confine Claude Code, and Helm has nowhere to write it.`);
  const settings = claudeRoleSettings(role, {
    ...(role.write === 'worktree' && cwd ? { mainCheckout: worktreeMainCheckout(cwd) } : {}),
    protectedDirs: protectedDirs,
  });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.json`);
  writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8');
  return file;
}

function rollbackSessionPreparation(preparation: SessionSpawnPreparation | undefined, sessionId: string): void {
  try { preparation?.rollback?.(); }
  catch (error) { logger.error(`[ConfiguredSessionSpawn] Context rollback failed for ${sessionId}: ${error}`); }
}

/** Resolve the CLI command line and env, then spawn it in a real PTY. */
function spawnCliProcess(
  params: ConfiguredSessionSpawnParams,
  ctx: {
    cfg: ReturnType<ConfigLoader['getCliTypeEntry']> | undefined;
    sessionId: string;
    sessionName: string;
    cliSessionName: string;
    cliThreadId?: string;
    isResume: boolean;
    cwd?: string;
    /** Set when a role confines this session: the CLI type's bypass flags are stripped. */
    confiningRole?: RoleDefinition;
  },
): { pty: PtyProcess; rawCommand?: string; command?: string; args?: string[] } {
  let { rawCommand, command, args } = resolveSpawnCommand({
    cfg: ctx.cfg,
    cliType: params.cliType ?? 'unknown',
    cliSessionName: ctx.cliSessionName,
    cliThreadId: ctx.cliThreadId,
    isResume: ctx.isResume,
    fallbackCommand: params.command,
    fallbackArgs: params.args,
  });
  if (ctx.confiningRole) {
    const role = ctx.confiningRole;
    if (rawCommand) rawCommand = stripSandboxBypass(role, rawCommand);
    // One argument per line, so a flag's removal never splits or merges the others.
    if (args) args = stripSandboxBypass(role, args.join('\n'), '\n').split('\n').filter(Boolean);
  }
  // Appended after template resolution so extra args land at the end of the
  // command line regardless of which branch produced it.
  const extraArgs = params.extraArgs?.trim();
  if (extraArgs) {
    if (rawCommand) rawCommand = `${rawCommand} ${extraArgs}`;
    else args = [...(args ?? []), ...splitArgs(extraArgs)];
  }
  let env = resolveConfiguredSpawnEnv(params.configLoader, params.cliType, {
    sessionId: ctx.sessionId,
    sessionName: ctx.sessionName,
  });
  // Sandbox only: point this CLI's `helm` MCP server at the sandbox for this launch (see sandboxMcpLaunch).
  const sandboxMcp = sandboxMcpLaunchFor(ctx.cfg, params.configLoader, ctx.sessionId, env?.HELM_MCP_TOKEN);
  if (sandboxMcp.args.length > 0) {
    if (rawCommand) rawCommand = `${rawCommand} ${sandboxMcp.args.map(quoteForShell).join(' ')}`;
    else args = [...(args ?? []), ...sandboxMcp.args];
  }
  if (Object.keys(sandboxMcp.env).length > 0) env = { ...(env ?? {}), ...sandboxMcp.env };
  const pty = params.ptyManager.spawn({
    sessionId: ctx.sessionId,
    command,
    args,
    rawCommand,
    cwd: ctx.cwd,
    ...(env ? { env } : {}),
  });
  return { pty, rawCommand, command, args };
}

/** Sandbox-only MCP routing for this CLI type's family; nothing outside a sandbox or for an unmapped tool. */
function sandboxMcpLaunchFor(
  cfg: ReturnType<ConfigLoader['getCliTypeEntry']> | undefined,
  configLoader: ConfigLoader | undefined,
  sessionId: string,
  token: string | undefined,
): { args: string[]; env: Record<string, string> } {
  const sandbox = getActiveSandbox();
  if (!sandbox || !cfg) return { args: [], env: {} };
  const port = configLoader?.getMcpConfig?.()?.port ?? 47373;
  return sandboxMcpLaunch(sandboxMcpFamily(cfg), sandbox, port, { sessionId, token: token ?? '' });
}

/** Quote a token for the raw command line the PTY shell reads, only when it needs it. */
function quoteForShell(token: string): string {
  return /[\s"]/.test(token) ? `"${token.replace(/"/g, '\\"')}"` : token;
}

function resolveSpawnCommand(options: {
  cfg: ReturnType<ConfigLoader['getCliTypeEntry']> | undefined;
  cliType: string;
  cliSessionName: string;
  cliThreadId?: string;
  isResume: boolean;
  fallbackCommand?: string;
  fallbackArgs?: string[];
}): { rawCommand?: string; command?: string; args?: string[] } {
  // {cliThreadId} follows the CLI when /clear or /compact moves it to a new
  // id; before any hook reports one, the spawn-time name is still current.
  const values = sessionTemplateValues(options.cliSessionName, options.cliThreadId);
  if (options.isResume) {
    if (options.cfg?.resumeCommand) {
      const rawCommand = fillTemplate(options.cfg.resumeCommand, values);
      warnIfMissingPlaceholder('resumeCommand', options.cfg.resumeCommand, rawCommand);
      return { rawCommand };
    }
    if (options.cfg?.continueCommand) {
      return { rawCommand: fillTemplate(options.cfg.continueCommand, values) };
    }
  } else if (options.cfg?.spawnCommand) {
    const rawCommand = fillTemplate(options.cfg.spawnCommand, values);
    warnIfMissingPlaceholder('spawnCommand', options.cfg.spawnCommand, rawCommand);
    return { rawCommand };
  }

  // No template on the CLI type and no explicit command from the caller. There
  // used to be a `command: cliType` fallback here; now that a cliType is a UUID
  // that would try to execute the identity string. Fail loudly instead.
  if (!options.fallbackCommand) {
    throw new Error(
      `Cannot spawn CLI type "${options.cliType}": it has no spawnCommand/resumeCommand/continueCommand configured and no explicit command was supplied.`,
    );
  }

  return {
    command: options.fallbackCommand,
    args: options.fallbackArgs ?? [],
  };
}

function warnIfMissingPlaceholder(field: string, template: string, resolved: string): void {
  if (template === resolved) {
    logger.warn(`[ConfiguredSessionSpawn] ${field} has no {cliSessionName}/{cliThreadId} placeholder: ${template}`);
  }
}

export function resolveConfiguredSpawnEnv(
  configLoader: ConfigLoader | undefined,
  cliType: string | undefined,
  helmSession?: { sessionId: string; sessionName: string },
): Record<string, string> | undefined {
  const envEntries = resolveCliType(configLoader, cliType)?.config.env;
  const env = resolveCliTypeEnv(envEntries);
  if (helmSession) {
    const mcpConfig = configLoader?.getMcpConfig?.();
    const mcpPort = mcpConfig?.port ?? 47373;
    env.HELM_MCP_TOKEN = mintSessionAuthToken(
      mcpConfig?.authToken ?? '',
      helmSession.sessionId,
      helmSession.sessionName,
    );
    env.HELM_SESSION_ID = helmSession.sessionId;
    // MCP clients put this straight into a request header, so it must be
    // header-legal by construction — see toHeaderSafeName.
    env.HELM_SESSION_NAME = toHeaderSafeName(helmSession.sessionName);
    env.HELM_MCP_URL = `http://127.0.0.1:${mcpPort}/mcp`;
    // The CLI hook shim reads this (and the token above) from its inherited
    // environment — correlation for hooks needs no other plumbing.
    env.HELM_HOOK_URL = `http://127.0.0.1:${mcpPort}/hooks`;
    // Claude's configured statusline uses the same session token to report
    // live context usage without adding another Claude hook event.
    env.HELM_CONTEXT_USAGE_URL = `http://127.0.0.1:${mcpPort}/context-usage`;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

/**
 * Resolve a caller-supplied CLI type ref through the ConfigLoader choke point.
 * Returns undefined when there is no loader or no match — callers then rely on
 * an explicitly supplied command, or fail in resolveSpawnCommand.
 */
function resolveCliType(configLoader: ConfigLoader | undefined, cliType: string | undefined): ResolvedCliType | undefined {
  if (!configLoader || !cliType) return undefined;
  return configLoader.resolveCliType?.(cliType) ?? undefined;
}
