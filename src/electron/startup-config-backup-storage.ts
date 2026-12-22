import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  StartupConfigBackupDurability,
  StartupConfigBackupEntry,
  StartupConfigBackupManifest,
  StartupConfigBackupOptions,
} from './startup-config-backup-types.js';
import type { ConfigBackupPartPlan } from './startup-config-backup-scan.js';

const MARKER_FILE = 'last-version.json';
const COMPLETE_FILE = 'COMPLETE.json';
const SET_NAME = /^Helm-config-backup-from-[A-Za-z0-9._-]+-to-[A-Za-z0-9._-]+-(\d{8}T\d{6}Z)(?:-\d+)?$/;
const PENDING_SET_NAME = /^\.helm-config-backup-pending-\d+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BACKUP_PART_NAME = /^Helm-config-backup-from-[A-Za-z0-9._-]+-to-[A-Za-z0-9._-]+-\d{8}T\d{6}Z(?:-\d+)?(?:-part-\d{4}-of-\d{4})?\.zip$/;
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface StartupConfigBackupPartSet {
  parts: ConfigBackupPartPlan[];
  names: string[];
  manifestBytes: Buffer;
}

export class BackupSetNameCollisionError extends Error {
  constructor(readonly path: string) {
    super(`A Helm backup set appeared at the selected name: ${path}`);
    this.name = 'BackupSetNameCollisionError';
  }
}

/** Pick a set base before ZIP names are built so the folder and every part match. */
export async function findAvailableBackupSetBase(root: string, base: string): Promise<string> {
  for (let suffix = 0; suffix < 1000; suffix++) {
    const candidate = suffix === 0 ? base : `${base}-${suffix}`;
    try {
      await lstat(join(root, candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate;
      throw error;
    }
  }
  throw new Error('Could not allocate a unique Helm backup name');
}

export async function publishBackupSet(options: {
  tempDir: string;
  backupRoot: string;
  plan: StartupConfigBackupPartSet;
  entries: readonly StartupConfigBackupEntry[];
  previousVersion: string;
  backupOptions: StartupConfigBackupOptions;
  durability?: StartupConfigBackupDurability;
}): Promise<{ directory: string; warning?: string }> {
  const manifest = JSON.parse(options.plan.manifestBytes.toString('utf8')) as StartupConfigBackupManifest;
  const base = basename(options.plan.names[0]!).replace(/(?:-part-\d{4}-of-\d{4})?\.zip$/, '');
  const partSizes = Object.fromEntries(await Promise.all(options.plan.names.map(async name => {
    const info = await lstat(join(options.tempDir, name));
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`The verified ZIP part is not a regular file: ${join(options.tempDir, name)}`);
    }
    return [name, info.size] as const;
  })));
  const complete = {
    format: 'helm-config-backup-set-v1',
    previousVersion: options.previousVersion,
    currentVersion: options.backupOptions.version,
    createdAt: manifest.createdAt,
    parts: options.plan.names,
    partSizes,
    manifestSha256: createHash('sha256').update(options.plan.manifestBytes).digest('hex'),
    entryCount: options.entries.filter(entry => entry.kind !== 'symlink').length,
    totalBytes: options.entries.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.size : 0), 0),
  };
  const finalDir = join(options.backupRoot, base);
  try {
    await lstat(finalDir);
    throw new BackupSetNameCollisionError(finalDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const completePath = join(options.tempDir, COMPLETE_FILE);
  await writeFile(completePath, JSON.stringify(complete, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await syncBackupFile(completePath, options.durability?.syncFile);
  await syncBackupDirectory(options.tempDir, options.durability?.syncDirectory);
  try {
    await rename(options.tempDir, finalDir);
  } catch (error) {
    try {
      await lstat(finalDir);
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') throw error;
      throw statError;
    }
    throw new BackupSetNameCollisionError(finalDir);
  }
  let warning: string | undefined;
  try {
    await syncBackupDirectory(options.backupRoot, options.durability?.syncDirectory);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warning = `The backup set was published, but Helm could not sync its folder to disk: ${detail}`;
  }
  return { directory: finalDir, warning };
}

export async function retainCompleteBackupSets(root: string, keep: number, preservePath?: string): Promise<void> {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('The Helm backup location must be a private local directory');
  }
  const candidates = [] as Array<{ path: string; createdAt: string; parts: string[] }>;
  for (const name of await readdir(root)) {
    if (!SET_NAME.test(name)) continue;
    const path = join(root, name);
    let complete: { format?: unknown; createdAt?: string; parts?: unknown; partSizes?: unknown };
    try {
      const directoryInfo = await lstat(path);
      const completeInfo = await lstat(join(path, COMPLETE_FILE));
      if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()
        || completeInfo.isSymbolicLink() || !completeInfo.isFile()) continue;
      complete = JSON.parse(await readFile(join(path, COMPLETE_FILE), 'utf8')) as typeof complete;
      if (complete.format !== 'helm-config-backup-set-v1'
        || typeof complete.createdAt !== 'string'
        || !Number.isFinite(Date.parse(complete.createdAt))
        || formatSetTimestamp(new Date(complete.createdAt)) !== SET_NAME.exec(name)?.[1]
        || !Array.isArray(complete.parts)
        || complete.parts.some(part => typeof part !== 'string' || basename(part) !== part || !part.endsWith('.zip'))) continue;
      const listed = complete.parts as string[];
      if (new Set(listed).size !== listed.length) continue;
      if (!areExactPartNames(name, listed)) continue;
      if (!complete.partSizes || typeof complete.partSizes !== 'object' || Array.isArray(complete.partSizes)) continue;
      const expectedSizes = complete.partSizes as Record<string, unknown>;
      if (Object.keys(expectedSizes).length !== listed.length
        || listed.some(part => !Number.isSafeInteger(expectedSizes[part]) || (expectedSizes[part] as number) < 0)) continue;
      const files = await readdir(path);
      if (files.length !== listed.length + 1 || !files.includes(COMPLETE_FILE)
        || listed.some(part => !files.includes(part)) || files.some(part => part !== COMPLETE_FILE && !listed.includes(part))) continue;
      const partStats = await Promise.all(listed.map(part => lstat(join(path, part))));
      if (partStats.some(info => info.isSymbolicLink() || !info.isFile())) continue;
      if (listed.some((part, index) => partStats[index]?.size !== expectedSizes[part])) continue;
      candidates.push({ path, createdAt: complete.createdAt ?? '', parts: listed });
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.path.localeCompare(a.path));
  const keepCount = Math.max(1, Math.trunc(keep));
  const protectedCandidate = preservePath
    ? candidates.find(candidate => resolve(candidate.path) === resolve(preservePath))
    : undefined;
  const retained = new Set<string>();
  if (protectedCandidate) retained.add(protectedCandidate.path);
  for (const candidate of candidates) {
    if (retained.size >= keepCount) break;
    retained.add(candidate.path);
  }
  for (const candidate of candidates) {
    if (retained.has(candidate.path)) continue;
    const latestInfo = await lstat(candidate.path);
    if (latestInfo.isSymbolicLink() || !latestInfo.isDirectory()) continue;
    for (const part of candidate.parts) await unlink(join(candidate.path, part));
    await unlink(join(candidate.path, COMPLETE_FILE));
    await rmdir(candidate.path);
  }
}

/** Remove stale pending folders only when every child is a regular writer-owned file. */
export async function cleanupStalePendingBackupSets(root: string, now = Date.now()): Promise<void> {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('The Helm backup location must be a private local directory');
  }
  const olderThan = now - PENDING_MAX_AGE_MS;
  for (const name of await readdir(root)) {
    if (!PENDING_SET_NAME.test(name)) continue;
    const path = join(root, name);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory() || info.mtimeMs > olderThan) continue;
    const children = await readdir(path);
    if (children.some(child => child !== COMPLETE_FILE && !BACKUP_PART_NAME.test(child))) continue;
    const childStats = await Promise.all(children.map(child => lstat(join(path, child))));
    if (childStats.some(childInfo => childInfo.isSymbolicLink() || !childInfo.isFile())) continue;
    for (const child of children) await unlink(join(path, child));
    await rmdir(path);
  }
}

function areExactPartNames(setName: string, parts: string[]): boolean {
  if (parts.length === 1) return parts[0] === `${setName}.zip`;
  if (parts.length < 2) return false;
  const count = String(parts.length).padStart(4, '0');
  return parts.every((part, index) => part
    === `${setName}-part-${String(index + 1).padStart(4, '0')}-of-${count}.zip`);
}

function formatSetTimestamp(date: Date): string {
  if (!Number.isFinite(date.getTime())) return '';
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export async function readLastBackupVersion(markerPath: string): Promise<string> {
  try {
    const info = await lstat(markerPath);
    if (info.isSymbolicLink() || !info.isFile()) return '';
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { version?: unknown };
    return typeof marker.version === 'string' ? marker.version : '';
  } catch {
    return '';
  }
}

export async function writeLastBackupVersion(
  markerPath: string,
  version: string,
  durability?: StartupConfigBackupDurability,
): Promise<void> {
  await writeMarkerValue(markerPath, version, durability);
}

/** Atomically replace the previous version with an invalid marker before the new version starts. */
export async function invalidateLastBackupVersion(
  markerPath: string,
  durability?: StartupConfigBackupDurability,
): Promise<void> {
  await writeMarkerValue(markerPath, null, durability);
}

async function writeMarkerValue(
  markerPath: string,
  version: string | null,
  durability?: StartupConfigBackupDurability,
): Promise<void> {
  const tempPath = `${markerPath}.${process.pid}.${randomUUID()}.tmp`;
  const contents = JSON.stringify({ version }, null, 2) + '\n';
  const tempHandle = await open(tempPath, 'wx', 0o600);
  try {
    await tempHandle.writeFile(contents, 'utf8');
    if (durability?.syncFile) await durability.syncFile(tempPath);
    else await tempHandle.sync();
  } catch (error) {
    await tempHandle.close();
    await rm(tempPath, { force: true });
    throw error;
  }
  await tempHandle.close();
  try {
    await rename(tempPath, markerPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
  const markerHandle = await open(markerPath, 'r+');
  try {
    if (durability?.syncFile) await durability.syncFile(markerPath);
    else await markerHandle.sync();
  } finally {
    await markerHandle.close();
  }
  await syncBackupDirectory(dirname(markerPath), durability?.syncDirectory);
}

export async function syncBackupFile(path: string, supplied?: (path: string) => Promise<void>): Promise<void> {
  if (supplied) return supplied(path);
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncBackupDirectory(path: string, supplied?: (path: string) => Promise<void>): Promise<void> {
  if (supplied) return supplied(path);
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
