/**
 * The G4 rules-via-hooks capability check — the ONE decision behind both
 * delivery paths (HelmSessionDeliveryService's prepended [HELM_MSG] rules and
 * the remote chat instruction line).
 *
 * A recipient injects its rules out-of-band only when ALL of these hold:
 * - a provider can be resolved for its CLI type — the top-level `provider`
 *   mapping (auto-migrated, dropdown-editable), falling back to the legacy
 *   hooks block — and it is one whose UserPromptSubmit command-hook output
 *   reaches the model (Copilot's is dropped by the CLI — see ContextInjector),
 * - the hook block is actually on disk (installed or merely outdated — a stale
 *   block still fires; not-installed or a missing interpreter does not),
 *   read against the type's hooks block or, absent one, the provider's
 *   canonical config (hook-providers.ts), in the login folder the type's
 *   sessions run under (login-folders.ts).
 *
 * EVERY failure answers false: false means "prepend as today", so a disk error
 * can never degrade delivery, only fall back to the behaviour sessions without
 * hooks already have.
 */

import type { CliHooksIntegration, CliTypeConfig } from '../../config/loader.js';
import type { SessionInfo } from '../../types/session.js';
import { type HookIntegrationStatus, type HookInstallerDeps } from './hook-installer.js';
import { cliTypeProvider, getHookProviderConfig } from './hook-providers.js';
import { PROMPT_INJECTION_PROVIDERS } from './context-injector.js';
import { logger } from '../../utils/logger.js';

/** Per-recipient capability read shared by the delivery and relay paths. */
export type RulesViaHooksFn = (session: SessionInfo) => Promise<boolean>;

/** Whether a CLI type's hooks are on disk, so its sessions report hook events. */
export type HooksInstalledFn = (cliTypeId: string) => Promise<boolean>;

type CliTypeHooksEntry = (cliTypeId: string) => Pick<CliTypeConfig, 'hooks' | 'provider'> | null;
type ReadHookStatus = (hooks: CliHooksIntegration, loginDir?: string) => Promise<HookIntegrationStatus>;
/** The login folder a CLI type's sessions run under, or undefined for the CLI's default one. */
type ResolveLoginDir = (cliTypeId: string, provider: string) => string | undefined;

/**
 * Installed or merely outdated (a stale block still fires) counts; not-installed
 * or a missing interpreter does not. Every failure answers false.
 */
export function createHooksInstalledFn(
  getCliTypeEntry: CliTypeHooksEntry,
  readStatus: ReadHookStatus,
  resolveLoginDir?: ResolveLoginDir,
): HooksInstalledFn {
  return (cliTypeId) => checkInstalled(getCliTypeEntry, readStatus, resolveLoginDir, cliTypeId, () => true);
}

export function createRulesViaHooksFn(
  getCliTypeEntry: CliTypeHooksEntry,
  readStatus: ReadHookStatus,
  resolveLoginDir?: ResolveLoginDir,
): RulesViaHooksFn {
  return (session) => checkInstalled(getCliTypeEntry, readStatus, resolveLoginDir, session.cliType, p => PROMPT_INJECTION_PROVIDERS.has(p));
}

async function checkInstalled(
  getCliTypeEntry: CliTypeHooksEntry,
  readStatus: ReadHookStatus,
  resolveLoginDir: ResolveLoginDir | undefined,
  cliTypeId: string,
  providerQualifies: (provider: string) => boolean,
): Promise<boolean> {
  try {
    const entry = getCliTypeEntry(cliTypeId);
    const provider = cliTypeProvider(entry);
    if (!provider || !providerQualifies(provider)) return false;
    // Provider known, no hooks block: the provider's canonical config
    // (hook-providers.ts) is what would be installed — read status by it.
    const hooks = entry?.hooks ?? (getHookProviderConfig(provider) as CliHooksIntegration | null);
    if (!hooks) return false;
    // Hooks live in the folder the CLI logs in under: a second account's folder
    // is hooked only when IT carries them, whatever the default folder holds.
    const status = await readStatus(hooks, resolveLoginDir?.(cliTypeId, provider));
    return status === 'installed' || status === 'outdated';
  } catch (error) {
    logger.warn(`[HookCapability] hook install check failed for ${cliTypeId}: ${String(error)}`);
    return false;
  }
}

export type { HookInstallerDeps };
