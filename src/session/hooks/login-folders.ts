/**
 * Login folders — the config folder a CLI type's sessions actually log in under.
 *
 * A second Claude/Codex account is the same CLI pointed at another folder via
 * CLAUDE_CONFIG_DIR / CODEX_HOME (set as env on a CLI type), and the CLI reads
 * its hooks from THAT folder. So "are hooks installed" is a fact about the
 * folder, not about the provider: the default ~/.claude can be hooked while a
 * second account's folder is bare. This module is the pure derivation — which
 * folder, and which CLI types share it — with no disk access.
 */

import { isAbsolute, join, resolve } from 'node:path';
import type { CliTypeConfig } from '../../config/loader.js';
import { resolveCliTypeEnv } from '../../config/loader-helpers.js';
import type { HookProvider } from './hook-normaliser.js';
import { HOOK_PROVIDERS, cliTypeProvider } from './hook-providers.js';

/** The env var each CLI reads its login folder from. Copilot has none. */
const LOGIN_FOLDER_ENV: Partial<Record<HookProvider, string>> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
};

export interface ResolvedLoginDir {
  /** Absolute folder (or the relative text as written when it cannot be resolved). */
  dir: string;
  isDefault: boolean;
  /** False for a relative path: the CLI resolves it against its own cwd, which Helm cannot know. */
  installable: boolean;
}

export interface LoginFolderCliType {
  id: string;
  label: string;
  provider: HookProvider;
  /** The CLI type's own resolved env entries. */
  env: Record<string, string | undefined>;
}

export interface LoginFolder extends ResolvedLoginDir {
  provider: HookProvider;
  /** CLI types whose sessions log in here — the ones one Install covers. */
  cliTypes: Array<{ id: string; label: string }>;
}

/** `~/.claude` → `.claude`: the first segment of the provider's `~`-relative config file. */
function defaultFolderName(provider: HookProvider): string {
  const configPath = HOOK_PROVIDERS.find(entry => entry.provider === provider)?.configPath ?? '';
  return configPath.replace(/^~[\\/]/, '').split(/[\\/]/)[0] ?? '';
}

export function defaultLoginDir(provider: HookProvider, homeDir: string): string {
  return join(homeDir, defaultFolderName(provider));
}

/** One identity per folder however it is spelled: separators, trailing slash, and (Windows) case. */
export function loginDirKey(dir: string): string {
  const resolved = resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * The login-folder variable a session of this CLI type is launched with: the
 * type's own value wins over the Helm process env (which a spawned CLI
 * inherits) — even when blank, since an explicit empty value means "default".
 */
export function loginEnvFor(
  provider: HookProvider,
  cliTypeEnv: Record<string, string | undefined>,
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const variable = LOGIN_FOLDER_ENV[provider];
  return variable ? { [variable]: cliTypeEnv[variable] ?? baseEnv[variable] } : {};
}

/**
 * The folder a CLI launched with this env uses. `env` is the CLI type's own
 * env laid over the Helm process env — a spawned CLI inherits the latter.
 */
export function resolveLoginDir(
  provider: HookProvider,
  env: Record<string, string | undefined>,
  homeDir: string,
): ResolvedLoginDir {
  const fallback = defaultLoginDir(provider, homeDir);
  const variable = LOGIN_FOLDER_ENV[provider];
  const value = variable ? env[variable]?.trim() : undefined;
  if (!value) return { dir: fallback, isDefault: true, installable: true };
  if (!isAbsolute(value)) return { dir: value, isDefault: false, installable: false };
  if (loginDirKey(value) === loginDirKey(fallback)) return { dir: fallback, isDefault: true, installable: true };
  return { dir: resolve(value), isDefault: false, installable: true };
}

/**
 * Every login folder in play, with the CLI types that share each. The default
 * folder of every provider is always listed (it is where the settings pane's
 * canonical rows install), then each extra folder in first-seen order.
 */
export function groupLoginFolders(
  cliTypes: readonly LoginFolderCliType[],
  homeDir: string,
  baseEnv: Record<string, string | undefined>,
): LoginFolder[] {
  const groups = new Map<string, LoginFolder>();
  const keyOf = (provider: HookProvider, dir: string) => `${provider}\0${loginDirKey(dir)}`;

  for (const { provider } of HOOK_PROVIDERS) {
    groups.set(keyOf(provider, defaultLoginDir(provider, homeDir)), {
      provider,
      dir: defaultLoginDir(provider, homeDir),
      isDefault: true,
      installable: true,
      cliTypes: [],
    });
  }

  for (const cliType of cliTypes) {
    const resolved = resolveLoginDir(cliType.provider, loginEnvFor(cliType.provider, cliType.env, baseEnv), homeDir);
    const key = resolved.installable ? keyOf(cliType.provider, resolved.dir) : `${cliType.provider}\0relative\0${resolved.dir}`;
    let group = groups.get(key);
    if (!group) {
      group = { provider: cliType.provider, ...resolved, cliTypes: [] };
      groups.set(key, group);
    }
    group.cliTypes.push({ id: cliType.id, label: cliType.label });
  }

  // Provider order, default folder first within each — Map keeps insertion order,
  // so defaults (inserted first) precede extras; stable-sort by provider rank.
  const rank = new Map(HOOK_PROVIDERS.map((entry, index) => [entry.provider, index]));
  return [...groups.values()].sort((a, b) => (rank.get(a.provider) ?? 0) - (rank.get(b.provider) ?? 0));
}

/** The slice of ConfigLoader the folder derivation reads — so tests use a plain fake. */
export interface LoginFolderConfigSource {
  getCliTypes(): string[];
  getCliTypeEntry(id: string): Pick<CliTypeConfig, 'env' | 'provider' | 'hooks'> | null;
  getCliTypeLabel(id: string): string;
}

/** Every configured CLI type that maps to a hook provider, with its resolved env. */
export function collectLoginFolderCliTypes(config: LoginFolderConfigSource): LoginFolderCliType[] {
  const result: LoginFolderCliType[] = [];
  for (const id of config.getCliTypes()) {
    const entry = config.getCliTypeEntry(id);
    const provider = cliTypeProvider(entry);
    if (!entry || !provider) continue;
    result.push({ id, label: config.getCliTypeLabel(id), provider, env: resolveCliTypeEnv(entry.env) });
  }
  return result;
}

/**
 * The login folder one CLI type's sessions run under, for the hook-status
 * reads that follow a session around: undefined = the CLI's default folder.
 */
export function cliTypeLoginDir(
  config: Pick<LoginFolderConfigSource, 'getCliTypeEntry'>,
  cliTypeId: string,
  provider: HookProvider,
  homeDir: string,
  baseEnv: Record<string, string | undefined>,
): string | undefined {
  const cliEnv = resolveCliTypeEnv(config.getCliTypeEntry(cliTypeId)?.env);
  const resolved = resolveLoginDir(provider, loginEnvFor(provider, cliEnv, baseEnv), homeDir);
  return resolved.isDefault ? undefined : resolved.dir;
}
