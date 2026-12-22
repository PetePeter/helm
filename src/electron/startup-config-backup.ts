import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm, stat, statfs } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  StartupConfigBackupDependencies,
  StartupConfigBackupEntry,
  StartupConfigBackupManifest,
  StartupConfigBackupOptions,
  StartupConfigBackupResult,
} from './startup-config-backup-types.js';
import {
  buildHelmConfigBackupRoots,
  collectConfigBackupSnapshot,
  planConfigBackupParts,
  snapshotFingerprint,
  type ConfigBackupSnapshot,
} from './startup-config-backup-scan.js';
import { ConfigArchiveWriteError, ConfigSourceChangedError, verifyZipPart, writeZipPart } from './startup-config-backup-zip.js';
import {
  BackupSetNameCollisionError,
  findAvailableBackupSetBase,
  invalidateLastBackupVersion,
  cleanupStalePendingBackupSets,
  publishBackupSet,
  readLastBackupVersion,
  retainCompleteBackupSets,
  writeLastBackupVersion,
  type StartupConfigBackupPartSet,
} from './startup-config-backup-storage.js';

const SAFE_ZIP32_BYTES = 4 * 1024 ** 3 - 64 * 1024 ** 2;
const SAFE_ZIP32_ENTRIES = 60_000;
const DEFAULT_KEEP = 5;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 300;
const SPACE_RESERVE_BYTES = 64 * 1024 ** 2;
const verifiedFolders = new Set<string>();
const verifiedEntries = new Set<string>();
let verifiedThisStartup = false;

export { buildHelmConfigBackupRoots, verifyZipPart };
export type { StartupConfigBackupOptions };

export function getHelmConfigBackupDirectory(appDataDir: string): string {
  return join(appDataDir, 'Helm-backups');
}

/** Returns proof from the last successful backup gate in this process only. */
export function didStartupConfigBackupContain(folderPath?: string): boolean {
  if (!verifiedThisStartup) return false;
  if (folderPath === undefined) return true;
  if (folderPath === '') return false;
  const candidate = resolve(folderPath);
  return verifiedFolders.has(candidate) || verifiedEntries.has(candidate);
}

/** Snapshot and verify all config roots before the runtime import is allowed. */
export async function ensureStartupConfigBackup(
  options: StartupConfigBackupOptions,
  dependencies: StartupConfigBackupDependencies = {},
): Promise<StartupConfigBackupResult> {
  verifiedThisStartup = false;
  verifiedFolders.clear();
  verifiedEntries.clear();
  const keep = Math.max(1, Math.trunc(options.keep ?? DEFAULT_KEEP));
  const attempts = Math.max(1, Math.trunc(options.retryAttempts ?? DEFAULT_RETRIES));
  const delayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const backupRoot = resolve(options.backupRoot);
  const markerPath = join(backupRoot, 'last-version.json');
  let attempt = 0;

  try {
    await ensureBackupRoot(backupRoot);
    throwIfAborted(options.signal);
    const previousVersion = await readLastBackupVersion(markerPath);
    if (previousVersion === options.version) return { backupCreated: false, attempts: 0 };

    for (attempt = 1; attempt <= attempts; attempt++) {
      const roots = await resolveRoots(options.roots);
      const outcome = await createBackupAttempt({
        attempt,
        attempts,
        backupRoot,
        previousVersion,
        roots,
        rootsAgain: () => resolveRoots(options.roots),
        options,
        dependencies,
      });
      if (outcome.kind === 'empty') {
        await invalidateMarker(markerPath, dependencies);
        let warning: string | undefined;
        try {
          await writeMarker(markerPath, options.version, dependencies);
        } catch (error) {
          warning = markerWriteWarning(error);
        }
        return { backupCreated: false, attempts: attempt, warning };
      }
      if (outcome.kind === 'retry') {
        await wait(delayMs, dependencies.wait);
        continue;
      }
      return await completeVerifiedBackup(outcome, {
        backupRoot, markerPath, options, keep, dependencies,
      });
    }
    throw new ConfigBackupChangingError();
  } catch (error) {
    verifiedThisStartup = false;
    verifiedFolders.clear();
    verifiedEntries.clear();
    const message = errorMessage(error);
    return {
      backupCreated: false,
      attempts: attempt,
      error: message,
      userMessage: userFacingFailure(error),
    };
  }
}

async function ensureBackupRoot(backupRoot: string): Promise<void> {
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const info = await lstat(backupRoot);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('The Helm backup location must be a private local directory');
  }
}

async function createBackupAttempt(input: {
  attempt: number;
  attempts: number;
  backupRoot: string;
  previousVersion: string;
  roots: readonly import('./startup-config-backup-types.js').StartupConfigBackupRoot[];
  rootsAgain: () => Promise<readonly import('./startup-config-backup-types.js').StartupConfigBackupRoot[]>;
  options: StartupConfigBackupOptions;
  dependencies: StartupConfigBackupDependencies;
}): Promise<
  | { kind: 'empty' }
  | { kind: 'retry' }
  | {
      kind: 'created';
      directory: string;
      warning?: string;
      snapshot: ConfigBackupSnapshot;
      attempt: number;
    }
> {
  const { attempt, attempts, backupRoot, previousVersion, roots, rootsAgain, options, dependencies } = input;
  throwIfAborted(options.signal);
  options.onProgress?.({ stage: 'scan', attempt, bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0 });
  const before = await collectConfigBackupSnapshot(roots, dependencies.getFileSize);
  throwIfAborted(options.signal);
  if (!before.entries.some(entry => entry.kind !== 'directory')) {
    const rootsAfter = await rootsAgain();
    if (rootListFingerprint(roots) !== rootListFingerprint(rootsAfter)) return { kind: 'retry' };
    const after = await collectConfigBackupSnapshot(rootsAfter, dependencies.getFileSize);
    return snapshotFingerprint(before) === snapshotFingerprint(after) ? { kind: 'empty' } : { kind: 'retry' };
  }

  const plan = await settleParts(before.entries, previousVersion, backupRoot, options);
  const needed = estimateRequiredBytes(before.entries, plan.manifestBytes.length);
  const free = await getFreeSpace(backupRoot, dependencies.getFreeSpaceBytes);
  if (free < needed) throw new Error(`Not enough free disk space for Helm config backup (need ${needed} bytes, have ${free} bytes)`);

  const tempDir = join(backupRoot, `.helm-config-backup-pending-${process.pid}-${randomUUID()}`);
  await mkdir(tempDir, { mode: 0o700 });
  let published = false;
  try {
    try {
      await writeAndVerifyParts(tempDir, plan, before.entries, attempt, options, dependencies);
    } catch (error) {
      if (!(error instanceof ConfigSourceChangedError)) throw error;
      if (attempt >= attempts) throw new ConfigBackupChangingError();
      return { kind: 'retry' };
    }
    const rootsAfter = await rootsAgain();
    if (rootListFingerprint(roots) !== rootListFingerprint(rootsAfter)) {
      if (attempt >= attempts) throw new ConfigBackupChangingError();
      return { kind: 'retry' };
    }
    const after = await collectConfigBackupSnapshot(rootsAfter, dependencies.getFileSize);
    throwIfAborted(options.signal);
    if (snapshotFingerprint(before) !== snapshotFingerprint(after)) {
      if (attempt >= attempts) throw new ConfigBackupChangingError();
      return { kind: 'retry' };
    }

    throwIfAborted(options.signal);
    await invalidateMarker(join(backupRoot, 'last-version.json'), dependencies);
    throwIfAborted(options.signal);

    let directory: string;
    let warning: string | undefined;
    try {
      const published = await publishBackupSet({
        tempDir, backupRoot, plan, entries: before.entries,
        previousVersion, backupOptions: options,
        durability: dependencies,
      });
      directory = published.directory;
      warning = published.warning;
    } catch (error) {
      if (!(error instanceof BackupSetNameCollisionError)) throw error;
      if (attempt >= attempts) throw new Error('A backup folder name was taken during startup. Nothing was changed; Retry.');
      return { kind: 'retry' };
    }
    published = true;
    return { kind: 'created', directory, warning, snapshot: before, attempt };
  } finally {
    if (!published) await rm(tempDir, { recursive: true, force: true });
  }
}

async function completeVerifiedBackup(
  outcome: {
    kind: 'created';
    directory: string;
    warning?: string;
    snapshot: ConfigBackupSnapshot;
    attempt: number;
  },
  input: {
    backupRoot: string;
    markerPath: string;
    options: StartupConfigBackupOptions;
    keep: number;
    dependencies: StartupConfigBackupDependencies;
  },
): Promise<StartupConfigBackupResult> {
  let warning = outcome.warning;
  const markerWarning = await writeVersionWithWarning(input.markerPath, input.options.version, input.dependencies);
  if (markerWarning) warning = appendWarning(warning, markerWarning);
  const maintenanceWarning = await maintainBackupSets(input, outcome.directory, warning);
  markVerifiedSnapshot(outcome.snapshot);
  const bytes = totalBytes(outcome.snapshot.entries);
  input.options.onProgress?.({
    stage: 'done', attempt: outcome.attempt, bytesDone: bytes,
    bytesTotal: bytes, filesDone: outcome.snapshot.entries.length,
    filesTotal: outcome.snapshot.entries.length,
  });
  return {
    backupCreated: true,
    backupDirectory: outcome.directory,
    attempts: outcome.attempt,
    warning: maintenanceWarning,
  };
}

async function writeVersionWithWarning(
  markerPath: string,
  version: string,
  dependencies: StartupConfigBackupDependencies,
): Promise<string | undefined> {
  try {
    await writeMarker(markerPath, version, dependencies);
    return undefined;
  } catch (error) {
    return markerWriteWarning(error);
  }
}

function markerWriteWarning(error: unknown): string {
  return `The backup completed, but Helm could not confirm the current version marker was saved. Helm may make another backup at the next start: ${errorMessage(error)}`;
}

async function maintainBackupSets(
  input: {
    backupRoot: string;
    keep: number;
    options: StartupConfigBackupOptions;
    dependencies: StartupConfigBackupDependencies;
  },
  preserveDirectory: string,
  warning?: string,
): Promise<string | undefined> {
  try {
    await (input.dependencies.retainBackupSets ?? retainCompleteBackupSets)(
      input.backupRoot, input.keep, preserveDirectory,
    );
  } catch (error) {
    warning = appendWarning(warning, `The backup completed, but Helm could not remove older backup sets: ${errorMessage(error)}`);
  }
  try {
    await cleanupStalePendingBackupSets(input.backupRoot, input.options.now?.().getTime() ?? Date.now());
  } catch (error) {
    warning = appendWarning(warning, `The backup completed, but Helm could not clean old temporary backup folders: ${errorMessage(error)}`);
  }
  return warning;
}

function appendWarning(existing: string | undefined, next: string): string {
  return existing ? `${existing} ${next}` : next;
}

function markVerifiedSnapshot(snapshot: ConfigBackupSnapshot): void {
  verifiedThisStartup = true;
  for (const folder of snapshot.folders) verifiedFolders.add(resolve(folder));
  for (const entry of snapshot.entries) {
    if (entry.kind === 'file') verifiedEntries.add(resolve(entry.sourcePath));
  }
}

async function invalidateMarker(markerPath: string, dependencies: StartupConfigBackupDependencies): Promise<void> {
  if (dependencies.invalidateLastBackupVersion) {
    await dependencies.invalidateLastBackupVersion(markerPath);
    return;
  }
  await invalidateLastBackupVersion(markerPath, dependencies);
}

async function writeMarker(
  markerPath: string,
  version: string,
  dependencies: StartupConfigBackupDependencies,
): Promise<void> {
  if (dependencies.writeLastBackupVersion) {
    await dependencies.writeLastBackupVersion(markerPath, version);
    return;
  }
  await writeLastBackupVersion(markerPath, version, dependencies);
}

async function resolveRoots(
  roots: StartupConfigBackupOptions['roots'],
): Promise<readonly import('./startup-config-backup-types.js').StartupConfigBackupRoot[]> {
  return typeof roots === 'function' ? await roots() : roots;
}

function rootListFingerprint(
  roots: readonly import('./startup-config-backup-types.js').StartupConfigBackupRoot[],
): string {
  return JSON.stringify([...roots]
    .map(root => [root.path, root.archivePath, Boolean(root.excludeRestorePoints), Boolean(root.followRootLinkContents)])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelledBackupError();
}

function cancelledBackupError(): Error {
  const error = new Error('Config backup cancelled during startup');
  error.name = 'AbortError';
  return error;
}

class ConfigBackupChangingError extends Error {
  constructor() {
    super('Config files kept changing during backup. Close any other running Helm, then Retry.');
  }
}

async function settleParts(
  entries: readonly StartupConfigBackupEntry[],
  previousVersion: string,
  backupRoot: string,
  options: StartupConfigBackupOptions,
): Promise<{ parts: ReturnType<typeof planConfigBackupParts>; names: string[]; manifestBytes: Buffer }> {
  const createdAt = options.now?.() ?? new Date();
  const stamp = createdAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const basePrefix = `Helm-config-backup-from-${safeVersion(previousVersion)}-to-${safeVersion(options.version)}-${stamp}`;
  const setBase = await findAvailableBackupSetBase(backupRoot, basePrefix);
  let manifestBytes = Buffer.from('{}');
  let parts = planConfigBackupParts(
    entries, options.maxPartBytes ?? SAFE_ZIP32_BYTES,
    options.maxEntriesPerPart ?? SAFE_ZIP32_ENTRIES, manifestBytes.length,
  );
  for (let pass = 0; pass < 8; pass++) {
    const names = partNames(setBase, parts.length);
    const manifest = makeManifest(entries, previousVersion, options.version, createdAt, names);
    const nextBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    const nextParts = planConfigBackupParts(
      entries, options.maxPartBytes ?? SAFE_ZIP32_BYTES,
      options.maxEntriesPerPart ?? SAFE_ZIP32_ENTRIES, nextBytes.length,
    );
    if (nextParts.length === parts.length) return { parts: nextParts, names, manifestBytes: nextBytes };
    parts = nextParts;
    manifestBytes = nextBytes;
  }
  throw new Error('Could not fit the backup manifest into the ZIP parts');
}

function makeManifest(
  entries: readonly StartupConfigBackupEntry[],
  previousVersion: string,
  currentVersion: string,
  createdAt: Date,
  parts: string[],
): StartupConfigBackupManifest {
  return {
    format: 'helm-config-backup-v1',
    previousVersion,
    currentVersion,
    createdAt: createdAt.toISOString(),
    parts,
    links: entries.filter(entry => entry.kind === 'symlink').map(entry => ({
      path: entry.archivePath,
      target: entry.target ?? '',
    })),
  };
}

function partNames(base: string, count: number): string[] {
  return count === 1
    ? [`${base}.zip`]
    : Array.from({ length: count }, (_, index) => `${base}-part-${String(index + 1).padStart(4, '0')}-of-${String(count).padStart(4, '0')}.zip`);
}

async function writeAndVerifyParts(
  tempDir: string,
  plan: { parts: ReturnType<typeof planConfigBackupParts>; names: string[]; manifestBytes: Buffer },
  allEntries: readonly StartupConfigBackupEntry[],
  attempt: number,
  options: StartupConfigBackupOptions,
  dependencies: StartupConfigBackupDependencies,
): Promise<void> {
  const total = totalBytes(allEntries);
  let bytesDone = 0;
  let filesDone = 0;
  for (let index = 0; index < plan.parts.length; index++) {
    const partEntries = plan.parts[index]!.entries;
    const outputPath = join(tempDir, plan.names[index]!);
    const expected = await writeZipPart({
      outputPath,
      entries: partEntries,
      ...(index === 0 ? { manifest: plan.manifestBytes } : {}),
      attempt,
      bytesDone,
      bytesTotal: total,
      filesDone,
      filesTotal: allEntries.length,
      onProgress: options.onProgress,
      signal: options.signal,
      openSource: dependencies.openSource,
      createOutput: dependencies.createOutput,
      syncFile: dependencies.syncFile,
    });
    const archiveBytes = (await stat(outputPath)).size;
    if (archiveBytes > (options.maxPartBytes ?? SAFE_ZIP32_BYTES)) {
      throw new Error(`ZIP part exceeded the safe ZIP32 part limit: ${outputPath}`);
    }
    options.onProgress?.({
      stage: 'verify', attempt, bytesDone, bytesTotal: total,
      filesDone, filesTotal: allEntries.length,
    });
    await (dependencies.verifyZipPart ?? verifyZipPart)(outputPath, expected);
    bytesDone += partEntries.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.size : 0), 0);
    filesDone += partEntries.length;
  }
}

async function getFreeSpace(
  path: string,
  supplied?: (path: string) => Promise<number>,
): Promise<number> {
  if (supplied) return supplied(path);
  const stats = await statfs(path, { bigint: true });
  return Number(stats.bavail * stats.bsize);
}

function estimateRequiredBytes(entries: readonly StartupConfigBackupEntry[], manifestBytes: number): number {
  const raw = totalBytes(entries);
  const entryOverhead = entries.length * 256 + manifestBytes + SPACE_RESERVE_BYTES;
  return raw + entryOverhead;
}

function totalBytes(entries: readonly StartupConfigBackupEntry[]): number {
  return entries.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.size : 0), 0);
}

function safeVersion(version: string): string {
  return version.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'unknown';
}

function isWithin(parentPath: string, childPath: string): boolean {
  const childRelative = relative(parentPath, childPath);
  return childRelative === '' || (!childRelative.startsWith(`..${sep}`) && childRelative !== '..' && !isAbsolute(childRelative));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function userFacingFailure(error: unknown): string {
  const message = errorMessage(error);
  if (error instanceof ConfigBackupChangingError) return message;
  if (error instanceof ConfigArchiveWriteError) {
    return 'Helm could not write the config backup. Check the backup drive, available disk space, and folder permissions, then Retry. Nothing was changed.';
  }
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC' || /not enough free disk space/i.test(message)) {
    return 'Helm could not back up its config because there is not enough free disk space. Nothing was changed.';
  }
  const errorPath = error && typeof error === 'object' && 'path' in error && typeof error.path === 'string'
    ? error.path
    : undefined;
  const pathMatch = message.match(/(?:file|folder|path)(?: or folder)?(?: did not verify| could not be read| exceeds the safe ZIP32 part limit| type)?:\s*(.+)$/i);
  const problemPath = errorPath ?? pathMatch?.[1];
  if (problemPath) {
    return `Helm could not back up this file or folder: ${problemPath}. Nothing was changed. Close any other running Helm, then Retry.`;
  }
  return 'Helm could not verify its config backup. Nothing was changed. Check the file access and free disk space, then Retry.';
}

async function wait(milliseconds: number, supplied?: (milliseconds: number) => Promise<void>): Promise<void> {
  if (supplied) return supplied(milliseconds);
  await new Promise<void>(resolveWait => setTimeout(resolveWait, milliseconds));
}
