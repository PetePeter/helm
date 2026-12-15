/**
 * Sandbox startup — the parts of sandbox mode that need the logger, the project
 * store and the config tree, so they run from `whenReady` rather than from the
 * import-time bootstrap. See docs/sandbox-mode.md.
 */

import { join } from 'node:path';
import { ProjectStore } from '../session/project-store.js';
import { getProfilePersistencePaths } from '../session/persistence-paths.js';
import { logger } from '../utils/logger.js';
import { SANDBOX_SERVICES, type SandboxContext } from '../utils/sandbox-state.js';
import {
  enforceSandboxSettings,
  describeSandboxMobile,
  pickSandboxMobilePort,
  pickSandboxPort,
  readRealMcpIdentity,
  seedSandboxSettings,
  writeSandboxRuntimeInfo,
  type SandboxRuntimeInfo,
} from '../utils/sandbox.js';

/**
 * Run one sandbox startup step; on failure report it to `onFailure` (which logs, tells the user and quits
 * cleanly) and return false so the caller stops. A throw from seeding or finalising must never escape from
 * the async `whenReady` callback as an unhandled rejection with a half-started, locked sandbox behind it.
 */
export async function runSandboxStartupStep<T>(
  label: string,
  step: () => T | Promise<T>,
  onFailure: (label: string, error: unknown) => void,
): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (error) {
    onFailure(label, error);
    return false;
  }
}

export const SANDBOX_WORKSPACE_PROJECT_NAME = 'Sandbox workspace';

/** Register the scratch dir as the sandbox's only project. Idempotent. */
export function ensureSandboxWorkspaceProject(context: Pick<SandboxContext, 'workspaceDir'>, profileConfigDir: string): void {
  const store = new ProjectStore(getProfilePersistencePaths(profileConfigDir).projectsFile);
  if (store.findByPath(context.workspaceDir)) return;
  store.createProject(context.workspaceDir, SANDBOX_WORKSPACE_PROJECT_NAME);
  store.save();
}

/** First step of whenReady: copy the real settings in, if asked. Must run before the bundled-default seeding. */
export function seedSandboxIfRequested(context: SandboxContext): void {
  if (!context.seed) return;
  const result = seedSandboxSettings(context, { force: context.reseed });
  if (result.seeded) logger.info(`[Sandbox] Seeded settings from the real install: ${result.copied.join(', ') || 'nothing to copy'}`);
  else logger.info(`[Sandbox] Seed skipped (${result.reason ?? 'nothing to do'})`);
}

export interface SandboxStartupResult {
  port: number;
  token: string;
}

/**
 * After the bundled defaults are seeded and before any config is read: enforce the
 * isolation policy on the sandbox's own settings, make sure its one project
 * exists, and publish where an agent can reach it.
 */
export async function finalizeSandboxStartup(
  context: SandboxContext,
  paths: { globalConfigDir: string; profileConfigDir: string; userData: string; appVersion: string },
): Promise<SandboxStartupResult> {
  const real = readRealMcpIdentity(context.realAppDataBase);
  const port = await pickSandboxPort(context, { realPort: real.port });
  const mobilePort = context.enabledServices.has('mobile-lan')
    ? await pickSandboxMobilePort(context, { realPort: real.mobileLanPort })
    : undefined;
  const enforced = enforceSandboxSettings(join(paths.globalConfigDir, 'settings.yaml'), context, {
    port,
    realToken: real.authToken,
    mobilePort,
  });
  ensureSandboxWorkspaceProject(context, paths.profileConfigDir);

  const info: SandboxRuntimeInfo = {
    name: context.name,
    pid: process.pid,
    dir: context.dir,
    workspaceDir: context.workspaceDir,
    userData: paths.userData,
    mcpUrl: `http://127.0.0.1:${enforced.port}/mcp`,
    mcpPort: enforced.port,
    mcpToken: enforced.token,
    ...(mobilePort ? { mobile: describeSandboxMobile(context, mobilePort) } : {}),
    ...(context.debugPort ? { debugPort: context.debugPort } : {}),
    startedAt: new Date().toISOString(),
  };
  writeSandboxRuntimeInfo(context, info);
  logger.info(
    `[Sandbox] "${context.name}" ready: dir=${context.dir} mcp=${info.mcpUrl} `
    + `${info.mobile ? `phone-bridge=${info.mobile.host}:${info.mobile.port} ` : ''}`
    + `services-off=${SANDBOX_SERVICES.filter(service => !context.enabledServices.has(service)).join(',')}`,
  );
  return { port: enforced.port, token: enforced.token };
}
