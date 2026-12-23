import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { didStartupConfigBackupContain } from './startup-config-backup.js';
import { logger } from '../utils/logger.js';

const RETIRED_PROFILE_CONTEXT_FILES = ['plan-contexts.json', 'plan-context-bindings.json'] as const;

export interface RetiredProfileDataCleanupOptions {
  appDataDir: string;
  /** Also covers the single-profile config root from before profiles were introduced. */
  globalConfigDir: string;
}

export interface RetiredProfileDataCleanupDependencies {
  backupContains?: (path: string) => boolean;
  unlinkPath?: (path: string) => Promise<void>;
  rmdirPath?: (path: string) => Promise<void>;
  warn?: (message: string) => void;
}

/** Remove only the retired profile-owned paths proven present in this startup's verified backup. */
export async function cleanupRetiredProfileDataAtStartup(
  options: RetiredProfileDataCleanupOptions,
  dependencies: RetiredProfileDataCleanupDependencies = {},
): Promise<void> {
  const backupContains = dependencies.backupContains ?? didStartupConfigBackupContain;
  const unlinkPath = dependencies.unlinkPath ?? unlink;
  const rmdirPath = dependencies.rmdirPath ?? rmdir;
  const warn = dependencies.warn ?? (message => logger.warn(`[StartupCleanup] ${message}`));
  const appDataDir = resolve(options.appDataDir);
  const configDirs = new Set<string>([resolve(options.globalConfigDir)]);
  const profilesDir = join(appDataDir, 'Helm', 'profiles');

  try {
    if (await isSafeDirectory(profilesDir, appDataDir, warn)) {
      const profiles = await readdir(profilesDir, { withFileTypes: true });
      for (const profile of profiles) {
        if (profile.isSymbolicLink()) {
          warn(`Skipping linked profile directory: ${join(profilesDir, profile.name)}`);
          continue;
        }
        if (profile.isDirectory()) configDirs.add(join(profilesDir, profile.name, 'config'));
      }
    }
  } catch (error) {
    warn(`Could not enumerate profile config directories: ${formatError(error)}`);
  }

  const seen = new Set<string>();
  for (const configDir of configDirs) {
    const key = process.platform === 'win32' ? configDir.toLowerCase() : configDir;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!await isSafeDirectory(configDir, appDataDir, warn)) continue;

    await removeBackedUpDirectoryTree(join(configDir, 'mess'), backupContains, unlinkPath, rmdirPath, warn);
    for (const name of RETIRED_PROFILE_CONTEXT_FILES) {
      await removeBackedUpFile(join(configDir, name), backupContains, unlinkPath, warn);
    }
  }
}

async function removeBackedUpDirectoryTree(
  path: string,
  backupContains: (path: string) => boolean,
  unlinkPath: (path: string) => Promise<void>,
  rmdirPath: (path: string) => Promise<void>,
  warn: (message: string) => void,
): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    warn(`Could not inspect retired path ${path}: ${formatError(error)}`);
    return;
  }

  if (info.isSymbolicLink()) {
    warn(`Skipping linked retired path: ${path}`);
    return;
  }
  if (!info.isDirectory()) return;
  if (!backupContains(path)) {
    warn(`Retaining retired directory without verified backup proof: ${path}`);
    return;
  }

  const directories: string[] = [];
  const protectedPaths: string[] = [];
  const unbackedOrLinkedPaths: string[] = [];

  const visit = async (directory: string): Promise<void> => {
    let directoryInfo;
    try {
      directoryInfo = await lstat(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        warn(`Could not inspect retired path ${directory}: ${formatError(error)}`);
        protectedPaths.push(directory);
      }
      return;
    }

    if (directoryInfo.isSymbolicLink()) {
      protectedPaths.push(directory);
      unbackedOrLinkedPaths.push(directory);
      return;
    }
    if (!directoryInfo.isDirectory()) {
      protectedPaths.push(directory);
      unbackedOrLinkedPaths.push(directory);
      return;
    }
    if (!backupContains(directory)) {
      protectedPaths.push(directory);
      unbackedOrLinkedPaths.push(directory);
      return;
    }

    let children: string[];
    try {
      children = await readdir(directory);
    } catch (error) {
      warn(`Could not enumerate retired directory ${directory}: ${formatError(error)}`);
      protectedPaths.push(directory);
      return;
    }

    for (const name of children) {
      const child = join(directory, name);
      let childInfo;
      try {
        childInfo = await lstat(child);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          warn(`Could not inspect retired path ${child}: ${formatError(error)}`);
          protectedPaths.push(child);
        }
        continue;
      }

      if (childInfo.isSymbolicLink()) {
        protectedPaths.push(child);
        unbackedOrLinkedPaths.push(child);
        continue;
      }
      if (childInfo.isDirectory()) {
        await visit(child);
        continue;
      }
      if (!childInfo.isFile() || !backupContains(child)) {
        protectedPaths.push(child);
        unbackedOrLinkedPaths.push(child);
        continue;
      }

      try {
        await unlinkPath(child);
      } catch (error) {
        warn(`Could not remove retired file ${child}: ${formatError(error)}`);
        protectedPaths.push(child);
      }
    }

    directories.push(directory);
  };

  await visit(path);
  for (const directory of directories) {
    if (protectedPaths.some(protectedPath => isPathWithin(directory, protectedPath))) continue;
    try {
      await rmdirPath(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST') {
        unbackedOrLinkedPaths.push(directory);
        protectedPaths.push(directory);
        continue;
      }
      if (code !== 'ENOENT') warn(`Could not remove empty retired directory ${directory}: ${formatError(error)}`);
    }
  }

  if (unbackedOrLinkedPaths.length > 0) {
    const paths = [...new Set(unbackedOrLinkedPaths)];
    warn(`Retaining unbacked or linked entries under retired directory ${path}: ${paths.join(', ')}`);
  }
}

function isPathWithin(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return fromParent === ''
    || (!isAbsolute(fromParent) && fromParent !== '..' && !fromParent.startsWith(`..${sep}`));
}

async function isSafeDirectory(path: string, trustedRoot: string, warn: (message: string) => void): Promise<boolean> {
  const root = resolve(trustedRoot);
  const target = resolve(path);
  const pathFromRoot = relative(root, target);
  if (!pathFromRoot || isAbsolute(pathFromRoot) || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`)) {
    warn(`Skipping config path outside the app-data root: ${target}`);
    return false;
  }

  let current = root;
  for (const segment of pathFromRoot.split(sep).filter(Boolean)) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      warn(`Could not inspect profile path ${current}: ${formatError(error)}`);
      return false;
    }
    if (info.isSymbolicLink()) {
      warn(`Skipping linked profile path: ${current}`);
      return false;
    }
    if (!info.isDirectory()) return false;
  }
  return true;
}

async function removeBackedUpFile(
  path: string,
  backupContains: (path: string) => boolean,
  unlinkPath: (path: string) => Promise<void>,
  warn: (message: string) => void,
): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    warn(`Could not inspect retired path ${path}: ${formatError(error)}`);
    return;
  }

  if (info.isSymbolicLink()) {
    warn(`Skipping linked retired path: ${path}`);
    return;
  }
  if (!info.isFile()) return;
  if (!backupContains(path)) return;

  try {
    await unlinkPath(path);
  } catch (error) {
    warn(`Could not remove retired file ${path}: ${formatError(error)}`);
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
