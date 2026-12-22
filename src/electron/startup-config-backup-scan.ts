import { lstat, readlink, readdir, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  StartupConfigBackupEntry,
  StartupConfigBackupRoot,
} from './startup-config-backup-types.js';

const HELM_DIR = 'Helm';
const OLD_APP_DIR = 'gamepad-cli-hub';
const RESTORE_POINTS_DIR = 'restore-points';

export interface ConfigBackupSnapshot {
  entries: StartupConfigBackupEntry[];
  folders: string[];
}

export interface ConfigBackupPartPlan {
  entries: StartupConfigBackupEntry[];
  estimatedBytes: number;
}

/** Resolve current and legacy config roots without opening any config file contents. */
export async function buildHelmConfigBackupRoots(options: {
  appDataDir: string;
  homeDir?: string;
  isSandbox?: boolean;
  defaultAppDataBase?: string;
}): Promise<StartupConfigBackupRoot[]> {
  const roots: StartupConfigBackupRoot[] = [];
  await addUserDataRoots(roots, join(options.appDataDir, HELM_DIR), HELM_DIR);
  await addUserDataRoots(roots, join(options.appDataDir, OLD_APP_DIR), `legacy-${OLD_APP_DIR}`);

  if (options.defaultAppDataBase && !sameResolvedPath(options.appDataDir, options.defaultAppDataBase)) {
    await addUserDataRoots(
      roots,
      join(options.defaultAppDataBase, HELM_DIR),
      `default-app-data/${HELM_DIR}`,
    );
  }

  if (!options.isSandbox && options.homeDir) {
    const legacyHomeDir = join(options.homeDir, HELM_DIR);
    const electronHelmDir = join(options.appDataDir, HELM_DIR);
    const defaultHelmDir = options.defaultAppDataBase
      ? join(options.defaultAppDataBase, HELM_DIR)
      : undefined;
    if (!sameResolvedPath(legacyHomeDir, electronHelmDir)
      && (!defaultHelmDir || !sameResolvedPath(legacyHomeDir, defaultHelmDir))) {
      await addUserDataRoots(roots, legacyHomeDir, 'legacy-home/Helm');
    }
  }

  return roots;
}

function sameResolvedPath(left: string, right: string): boolean {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

async function addUserDataRoots(
  roots: StartupConfigBackupRoot[],
  userDataPath: string,
  archiveBase: string,
): Promise<void> {
  const info = await lstatOrNull(userDataPath);
  if (!info) return;
  if (info.isSymbolicLink()) {
    roots.push({ path: userDataPath, archivePath: archiveBase });
    const target = await stat(userDataPath);
    if (!target.isDirectory()) throw new Error(`Cannot read linked Helm user-data folder: ${userDataPath}`);
    await readdir(userDataPath);
  } else if (!info.isDirectory()) {
    return;
  }
  const userDataRealPath = await realpath(userDataPath);

  await addConfigRoot(roots, join(userDataPath, 'config'), `${archiveBase}/config`);

  const profilesPath = join(userDataPath, 'profiles');
  const profilesInfo = await lstatOrNull(profilesPath);
  if (!profilesInfo) return;
  if (profilesInfo.isSymbolicLink()) {
    roots.push({ path: profilesPath, archivePath: `${archiveBase}/profiles` });
    const target = await stat(profilesPath);
    if (!target.isDirectory()) throw new Error(`Cannot read linked Helm profiles folder: ${profilesPath}`);
    const profilesRealPath = await realpath(profilesPath);
    if (isPathWithin(profilesRealPath, userDataRealPath)) {
      throw new Error(`The linked Helm profiles folder creates a root loop: ${profilesPath}`);
    }
  } else if (!profilesInfo.isDirectory()) {
    return;
  }

  const profilesRealPath = await realpath(profilesPath);
  const profileNames = (await readdir(profilesPath)).sort((a, b) => a.localeCompare(b));
  for (const profileName of profileNames) {
    if (profileName === '.' || profileName === '..' || profileName.includes('/') || profileName.includes('\0')) continue;
    const profilePath = join(profilesPath, profileName);
    const profileInfo = await lstatOrNull(profilePath);
    if (!profileInfo) continue;
    if (profileInfo.isSymbolicLink()) {
      roots.push({ path: profilePath, archivePath: `${archiveBase}/profiles/${profileName}` });
      const target = await stat(profilePath);
      if (!target.isDirectory()) throw new Error(`Cannot read linked Helm profile folder: ${profilePath}`);
      await readdir(profilePath);
      const profileRealPath = await realpath(profilePath);
      if (isPathWithin(profileRealPath, profilesRealPath) || isPathWithin(profileRealPath, userDataRealPath)) {
        throw new Error(`The linked Helm profile folder creates a root loop: ${profilePath}`);
      }
    } else if (!profileInfo.isDirectory()) {
      continue;
    }
    await addConfigRoot(
      roots,
      join(profilePath, 'config'),
      `${archiveBase}/profiles/${profileName}/config`,
    );
  }
}

async function addConfigRoot(
  roots: StartupConfigBackupRoot[],
  path: string,
  archivePath: string,
): Promise<void> {
  const info = await lstatOrNull(path);
  if (info && !info.isDirectory() && !info.isSymbolicLink()) {
    throw new Error(`Cannot read Helm config folder: ${path}`);
  }
  roots.push({ path, archivePath, excludeRestorePoints: true, followRootLinkContents: true });
}

/** Enumerate paths, sizes and timestamps only; symlinks are recorded but never traversed. */
export async function collectConfigBackupSnapshot(
  roots: readonly StartupConfigBackupRoot[],
  getFileSize?: (path: string) => number,
): Promise<ConfigBackupSnapshot> {
  const entries: StartupConfigBackupEntry[] = [];
  const folders = new Set<string>();
  const archiveNames = new Set<string>();
  const visitedRoots = new Set<string>();
  const seenRootPaths = new Set<string>();

  for (const root of roots) {
    const archivePath = normalizeArchivePath(root.archivePath);
    const lexicalRootKey = `${resolve(root.path)}\0${archivePath}`;
    if (seenRootPaths.has(lexicalRootKey)) continue;
    seenRootPaths.add(lexicalRootKey);
    const rootInfo = await lstatOrNull(root.path);
    if (!rootInfo) continue;
    const shouldResolveTarget = rootInfo.isDirectory()
      || (rootInfo.isSymbolicLink() && root.followRootLinkContents);
    const sourceIdentity = shouldResolveTarget ? await realpath(root.path) : resolve(root.path);
    const rootKey = `${sourceIdentity}\0${archivePath}`;
    if (visitedRoots.has(rootKey)) {
      // Keep an alias link in the manifest even when another root already
      // supplied the contents for this archive location.
      if (rootInfo.isSymbolicLink()) {
        await walk(
          root.path, archivePath, Boolean(root.excludeRestorePoints), true, false,
          entries, folders, archiveNames, getFileSize,
        );
      }
      continue;
    }
    visitedRoots.add(rootKey);
    await walk(
      root.path,
      archivePath,
      Boolean(root.excludeRestorePoints),
      true,
      Boolean(root.followRootLinkContents),
      entries,
      folders,
      archiveNames,
      getFileSize,
    );
  }

  entries.sort((a, b) => a.archivePath.localeCompare(b.archivePath));
  return { entries, folders: [...folders].sort((a, b) => a.localeCompare(b)) };
}

function isPathWithin(parentPath: string, candidatePath: string): boolean {
  const childRelative = relative(parentPath, candidatePath);
  return childRelative === '' || (!childRelative.startsWith(`..${sep}`)
    && childRelative !== '..' && !isAbsolute(childRelative));
}

async function walk(
  sourcePath: string,
  archivePath: string,
  excludeRestorePoints: boolean,
  isRoot: boolean,
  followRootLinkContents: boolean,
  entries: StartupConfigBackupEntry[],
  folders: Set<string>,
  archiveNames: Set<string>,
  getFileSize?: (path: string) => number,
): Promise<void> {
  const info = await lstatOrNull(sourcePath);
  if (!info) return;
  if (info.isSymbolicLink()) {
    const target = await readlink(sourcePath);
    addEntry({ kind: 'symlink', sourcePath, archivePath, size: info.size, info, target }, entries, archiveNames);
    if (!isRoot || !followRootLinkContents) return;
    const targetInfo = await stat(sourcePath);
    if (!targetInfo.isDirectory()) throw new Error(`Cannot read linked config folder: ${sourcePath}`);
    folders.add(resolve(sourcePath));
    addEntry({ kind: 'directory', sourcePath, archivePath, size: 0, info: targetInfo }, entries, archiveNames);
    const names = (await readdir(sourcePath)).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (excludeRestorePoints && name.toLowerCase() === RESTORE_POINTS_DIR) continue;
      const safeName = name.replace(/\\/g, '%5C');
      await walk(
        join(sourcePath, name),
        `${archivePath}/${safeName}`,
        excludeRestorePoints,
        false,
        false,
        entries,
        folders,
        archiveNames,
        getFileSize,
      );
    }
    return;
  }
  if (info.isDirectory()) {
    folders.add(resolve(sourcePath));
    addEntry({ kind: 'directory', sourcePath, archivePath, size: 0, info }, entries, archiveNames);
    const names = (await readdir(sourcePath)).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (isRoot && excludeRestorePoints && name.toLowerCase() === RESTORE_POINTS_DIR) continue;
      const safeName = name.replace(/\\/g, '%5C');
      await walk(
        join(sourcePath, name),
        `${archivePath}/${safeName}`,
        excludeRestorePoints,
        false,
        false,
        entries,
        folders,
        archiveNames,
        getFileSize,
      );
    }
    return;
  }
  if (!info.isFile()) throw new Error(`Cannot back up unsupported file type: ${sourcePath}`);

  const size = getFileSize ? getFileSize(sourcePath) : info.size;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Cannot read file size: ${sourcePath}`);
  addEntry({ kind: 'file', sourcePath, archivePath, size, info }, entries, archiveNames);
}

function addEntry(
  value: {
    kind: StartupConfigBackupEntry['kind'];
    sourcePath: string;
    archivePath: string;
    size: number;
    info: Stats;
    target?: string;
  },
  entries: StartupConfigBackupEntry[],
  archiveNames: Set<string>,
): void {
  const zipName = value.kind === 'directory' ? `${value.archivePath}/` : value.archivePath;
  if (archiveNames.has(zipName)) throw new Error(`Duplicate config path in backup: ${zipName}`);
  archiveNames.add(zipName);
  entries.push({
    kind: value.kind,
    sourcePath: value.sourcePath,
    archivePath: value.archivePath,
    size: value.size,
    mtimeMs: value.info.mtimeMs,
    ctimeMs: value.info.ctimeMs,
    ino: value.info.ino,
    ...(value.target === undefined ? {} : { target: value.target }),
  });
}

/** ZIP32 has 32-bit sizes and offsets, so split before the entry count or byte cap. */
export function planConfigBackupParts(
  entries: readonly StartupConfigBackupEntry[],
  maxPartBytes: number,
  maxEntriesPerPart: number,
  manifestBytes: number,
): ConfigBackupPartPlan[] {
  if (maxPartBytes < 1024 || maxEntriesPerPart < 2) throw new Error('Backup ZIP part limits are too small');
  const partPlans: ConfigBackupPartPlan[] = [];
  const footerBytes = 22;
  const manifestEntryCost = manifestBytes + entryOverhead('backup-manifest.json');

  const startPart = (): ConfigBackupPartPlan => {
    const plan = { entries: [] as StartupConfigBackupEntry[], estimatedBytes: footerBytes };
    partPlans.push(plan);
    return plan;
  };
  let current = startPart();

  for (const entry of entries) {
    if (entry.kind === 'symlink') continue;
    const name = entry.kind === 'directory' ? `${entry.archivePath}/` : entry.archivePath;
    const cost = entry.size + entryOverhead(name);
    if (cost + footerBytes > maxPartBytes) {
      throw new Error(`File or folder exceeds the safe ZIP32 part limit: ${entry.sourcePath}`);
    }
    const manifestReserve = partPlans.length === 1 ? manifestEntryCost : 0;
    const countWithManifest = current.entries.length + 1 + (partPlans.length === 1 ? 1 : 0);
    if (current.estimatedBytes + cost + manifestReserve > maxPartBytes || countWithManifest > maxEntriesPerPart) {
      current = startPart();
    }
    if (current.estimatedBytes + cost > maxPartBytes) {
      throw new Error(`File or folder exceeds the safe ZIP32 part limit: ${entry.sourcePath}`);
    }
    current.entries.push(entry);
    current.estimatedBytes += cost;
  }

  if (partPlans.length === 1) current.estimatedBytes += manifestEntryCost;
  else partPlans[0]!.estimatedBytes += manifestEntryCost;
  if (partPlans.some(part => part.estimatedBytes > maxPartBytes)) throw new Error('Backup exceeds the safe ZIP32 part limit');
  return partPlans;
}

export function snapshotFingerprint(snapshot: ConfigBackupSnapshot): string {
  return JSON.stringify(snapshot.entries.map(entry => [
    entry.kind,
    entry.sourcePath,
    entry.archivePath,
    entry.size,
    entry.mtimeMs,
    entry.ctimeMs,
    entry.ino,
    entry.target ?? null,
  ]));
}

export function zipEntryName(entry: StartupConfigBackupEntry): string {
  return entry.kind === 'directory' ? `${entry.archivePath}/` : entry.archivePath;
}

function entryOverhead(name: string): number {
  const nameBytes = Buffer.byteLength(name, 'utf8');
  // Local header, data descriptor, central header, and a safety margin for ZIP32 offsets.
  return 30 + 16 + 46 + (nameBytes * 2) + 32;
}

function normalizeArchivePath(value: string): string {
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length === 0 || parts.some(part => part === '.' || part === '..')) {
    throw new Error(`Invalid backup archive path: ${value}`);
  }
  return parts.join('/');
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
