/**
 * App Paths — resolve writable directories for logs and config.
 *
 * When packaged inside an Electron app.asar archive, relative paths
 * point into the read-only install directory (e.g. C:\Program Files\).
 * This module detects packaging and redirects to the per-user app-data dir.
 *
 * The base dir mirrors Electron's own `app.getPath('appData')`:
 *   - Windows: %APPDATA%              (…/AppData/Roaming)
 *   - macOS:   ~/Library/Application Support
 *   - Linux:   $XDG_CONFIG_HOME or ~/.config
 * so that no-arg callers resolve to the same place Electron uses for the
 * app's userData/sessionData, instead of a bare $HOME/Helm fallback.
 *
 * Note: fs.copyFileSync is NOT patched by Electron for asar reads.
 * We use readFileSync + writeFileSync instead, which ARE patched.
 */

import * as path from 'path';
import * as fs from 'fs';
import { getActiveSandbox } from './sandbox-state.js';
import { resolveConfiguredHomeDirectory } from './helm-home-directory.js';

export const APP_NAME = 'Helm';

/**
 * Detect whether the app is running from a packaged Electron asar archive.
 */
export function isPackaged(dirname: string): boolean {
  return dirname.includes('app.asar');
}

/**
 * Platform-appropriate per-user app-data base, matching Electron's
 * `app.getPath('appData')`. Used when no explicit base is supplied.
 *
 * `platform`/`env` are injectable so tests can assert all three platforms
 * deterministically on any host. Steering this through the real environment
 * only works on Windows (APPDATA is read on win32 alone), which previously
 * left the macOS and Linux branches untested.
 */
export function defaultAppDataBase(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  // Sandbox mode (docs/sandbox-mode.md): the one chokepoint every no-arg path
  // helper (config, logs, tmp, persistence constants) resolves through, so a
  // sandbox cannot write to the real app-data dir however a caller got its path.
  const sandbox = getActiveSandbox();
  if (sandbox) return sandbox.appDataBase;
  const home = resolveConfiguredHomeDirectory(env) || '.';
  switch (platform) {
    case 'win32':
      return env.APPDATA || path.join(home, 'AppData', 'Roaming');
    case 'darwin':
      return path.join(home, 'Library', 'Application Support');
    default:
      // Linux and other Unix-likes.
      return env.XDG_CONFIG_HOME || path.join(home, '.config');
  }
}

/**
 * Resolve the user-data base directory: <appData>/Helm.
 * `appData` overrides the platform default (used by Electron identity + tests).
 */
export function getUserDataDir(appData?: string): string {
  const base = appData || defaultAppDataBase();
  return path.join(base, APP_NAME);
}

/**
 * One-time relocation of data written by older builds that used the legacy
 * `$HOME/Helm` fallback base (pre platform-aware paths). Moves the
 * config/logs/tmp subdirs into the correct per-platform userData dir when the
 * destination subdir does not yet exist. Idempotent and non-destructive:
 * never overwrites an existing destination, and leaves session-data alone
 * (Electron already manages that at the correct location).
 *
 * Returns the list of subdirs that were migrated (empty when nothing to do).
 */
export function migrateLegacyUserDataIfNeeded(appData?: string): string[] {
  const legacyBase = resolveConfiguredHomeDirectory();
  if (!legacyBase) return [];

  const legacyDir = path.join(legacyBase, APP_NAME);
  const targetDir = getUserDataDir(appData);
  if (path.resolve(legacyDir) === path.resolve(targetDir)) return [];
  if (!fs.existsSync(legacyDir)) return [];

  const migrated: string[] = [];
  for (const sub of ['config', 'logs', 'tmp']) {
    const from = path.join(legacyDir, sub);
    const to = path.join(targetDir, sub);
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.renameSync(from, to);
      migrated.push(sub);
    }
  }
  return migrated;
}

/**
 * Return the writable log directory.
 * Always: <appData>/Helm/logs
 */
export function getLogDir(_dirname: string, appData?: string): string {
  return path.join(getUserDataDir(appData), 'logs');
}

/**
 * Return the writable config directory.
 * Always: <appData>/Helm/config
 */
export function getConfigDir(_dirname: string, appData?: string): string {
  return path.join(getUserDataDir(appData), 'config');
}

/**
 * Return a profile's writable config directory: <appData>/Helm/profiles/<id>/config.
 * IDs are stable path segments supplied by the profile registry, never paths.
 */
export function getProfileConfigDir(userProfileId: string, appData?: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(userProfileId)) {
    throw new Error('User profile id must be a safe path segment');
  }
  return path.join(getUserDataDir(appData), 'profiles', userProfileId, 'config');
}

/**
 * Return the runtime browser/session-data directory used by Electron/Chromium.
 * Always: <appData>/Helm/session-data
 */
export function getSessionDataDir(_dirname: string, appData?: string): string {
  return path.join(getUserDataDir(appData), 'session-data');
}

/**
 * Return the path to the built renderer index.html.
 * Vite outputs to dist/renderer/; __dirname is dist-electron/.
 */
export function getRendererHtmlPath(dirname: string): string {
  return path.join(dirname, '..', 'dist', 'renderer', 'index.html');
}

/**
 * Return the app root directory (one level up from dist-electron/).
 * Works both in dev and inside asar.
 */
export function getAppRootDir(dirname: string): string {
  return path.resolve(dirname, '..');
}

/**
 * Return a writable temp directory for app-specific scratch files
 * (e.g. large-text handovers, the phone share inbox).
 * Always: <appData>/Helm/tmp
 */
export function getTempDir(_dirname: string, appData?: string): string {
  return path.join(getUserDataDir(appData), 'tmp');
}

/**
 * Copy default config files from the source (inside asar) to the target
 * (user data dir), filling in whatever is missing.
 *
 * The decision is per FILE, not per directory: an existing file is never read,
 * merged or overwritten, but a newly shipped default lands on upgrade instead
 * of being locked out forever by the presence of the config dir.
 *
 * Exception: SHIPPED_CODE_DIRS hold Helm's own code (the CLI hook shim), not
 * user config — CLIs execute it from here, so a stale copy must be replaced
 * whenever the shipped one differs. Files only Helm generates there are kept.
 *
 * Uses readFileSync + writeFileSync instead of copyFileSync because
 * Electron does NOT patch copyFileSync for asar archive reads.
 */
export interface SeedConfigOptions {
  /** Restrict copied entries at the config root. */
  include?: readonly string[];
  /** Skip entries at the config root. */
  exclude?: readonly string[];
}

export function seedConfigIfNeeded(sourceDir: string, targetDir: string, options: SeedConfigOptions = {}): void {
  if (!fs.existsSync(sourceDir)) return;
  const include = options.include ? new Set(options.include) : undefined;
  const exclude = new Set(options.exclude ?? []);
  copyDirRecursive(sourceDir, targetDir, false, include, exclude);
}

const SHIPPED_CODE_DIRS = new Set(['hooks']);

function copyDirRecursive(
  src: string,
  dest: string,
  refresh: boolean,
  include?: ReadonlySet<string>,
  exclude: ReadonlySet<string> = new Set(),
): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (include && !include.has(entry.name)) continue;
    if (exclude.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, refresh || SHIPPED_CODE_DIRS.has(entry.name));
      continue;
    }
    const exists = fs.existsSync(destPath);
    if (exists && !refresh) continue;
    // readFileSync + writeFileSync: asar-safe (Electron patches both).
    // copyFileSync is NOT patched for asar reads.
    const content = fs.readFileSync(srcPath);
    if (exists && content.equals(fs.readFileSync(destPath))) continue;
    if (exists) replaceShipped(destPath, content);
    else fs.writeFileSync(destPath, content);
  }
}

/**
 * Replace a shipped file a CLI may be executing right now: Windows refuses to overwrite a
 * running exe (EBUSY) but lets it be renamed, so the old image moves aside and the new one
 * lands. Never throws: a stale shim is better than a Helm that cannot start. Aside copies
 * from earlier runs are swept once nothing runs them.
 */
function replaceShipped(destPath: string, content: Buffer): void {
  const dir = path.dirname(destPath);
  const aside = `${path.basename(destPath)}.old-`;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(aside)) {
      try { fs.unlinkSync(path.join(dir, name)); } catch { /* still running: next start */ }
    }
  }
  try {
    fs.writeFileSync(destPath, content);
  } catch {
    try {
      fs.renameSync(destPath, path.join(dir, `${aside}${Date.now()}`));
      fs.writeFileSync(destPath, content);
    } catch (error) {
      console.warn(`[seedConfig] kept the old ${destPath}: ${error}`);
    }
  }
}
