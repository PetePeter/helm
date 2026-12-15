/**
 * One-time move from the legacy single `artifacts.yaml` to the per-session
 * ArtifactStore layout.
 *
 * The rule that shapes everything here: the old file is never deleted, edited
 * or trimmed. It is only ever RENAMED (to `artifacts.yaml.migrated-<date>`),
 * and only after the new layout has been read back from disk and proven
 * identical — same sessions, ids, order, metadata, drafts and every version
 * body. Anything short of that leaves the old file exactly where it was.
 *
 * Attachments are not part of the move: they live in their own store keyed by
 * artifact id (ArtifactAttachmentManager) and artifact ids do not change.
 */

import { existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { logger } from '../utils/logger.js';
import type { Artifact } from '../types/artifact.js';
import { ArtifactStore, type ArtifactStoreOptions } from './artifact-store.js';
import { loadLegacyArtifacts } from './artifact-persistence.js';

export type MigrationResult =
  | { status: 'none' }
  | { status: 'migrated'; sessions: number; artifacts: number; versions: number; backup?: string; ms: number }
  /**
   * The new layout was already authoritative, so the legacy file is stale. It is
   * returned (when readable) for the caller to merge what the store lacks — an
   * older build may have written new artifacts into it — and set aside.
   */
  | { status: 'superseded'; legacy?: Record<string, Artifact[]> }
  /** The legacy file exists but cannot be parsed. It is left alone. */
  | { status: 'unreadable'; error: string }
  /** The new layout could not be written or proven identical. The legacy file is left alone. */
  | { status: 'unverified'; reason: string; data: Record<string, Artifact[]> };

function stamp(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Rename `path` to the first free `<path>.<label>-<date>[-n]`. Returns the new name, or undefined if it could not be renamed. */
function setAside(path: string, label: string, now: number): string | undefined {
  let target = `${path}.${label}-${stamp(now)}`;
  for (let n = 2; existsSync(target); n++) target = `${path}.${label}-${stamp(now)}-${n}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(path, target);
      return target;
    } catch (error) {
      if (attempt === 3) logger.error(`[ArtifactMigration] Could not rename ${path}: ${String(error)}`);
      else sleepSync(50 * (attempt + 1));
    }
  }
  return undefined;
}

/** True unless the path is a directory with something in it (a file in the way counts as occupied). */
function isOccupied(path: string): boolean {
  try {
    return !statSync(path).isDirectory() || readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

function countVersions(all: Record<string, Artifact[]>): number {
  return Object.values(all).flat().reduce((sum, a) => sum + a.versions.length, 0);
}

/**
 * Every way `actual` differs from `expected` (capped), empty when they match.
 * Order matters: artifacts within a session must come back in the same order.
 */
export function diffArtifacts(
  expected: Record<string, Artifact[]>,
  actual: Record<string, Artifact[]>,
  limit = 10,
): string[] {
  const problems: string[] = [];
  const note = (message: string): boolean => {
    problems.push(message);
    return problems.length >= limit;
  };
  for (const sessionId of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const want = expected[sessionId] ?? [];
    const got = actual[sessionId] ?? [];
    if (want.length !== got.length && note(`session ${sessionId}: ${want.length} artifact(s) expected, ${got.length} read back`)) return problems;
    for (let i = 0; i < Math.min(want.length, got.length); i++) {
      const [a, b] = [want[i], got[i]];
      const where = `session ${sessionId} artifact #${i} (${a.id})`;
      if (a.id !== b.id && note(`${where}: id read back as ${b.id}`)) return problems;
      const scalars = (x: Artifact) => JSON.stringify([x.sessionId, x.title, x.kind, x.createdAt, x.updatedAt, x.source, x.intent]);
      if (scalars(a) !== scalars(b) && note(`${where}: metadata differs`)) return problems;
      const draft = (x: Artifact) => JSON.stringify(x.draft ? [x.draft.content, x.draft.updatedAt] : null);
      if (draft(a) !== draft(b) && note(`${where}: draft differs`)) return problems;
      if (a.versions.length !== b.versions.length) {
        if (note(`${where}: ${a.versions.length} version(s) expected, ${b.versions.length} read back`)) return problems;
        continue;
      }
      for (let v = 0; v < a.versions.length; v++) {
        const [x, y] = [a.versions[v], b.versions[v]];
        if ((x.version !== y.version || x.createdAt !== y.createdAt || x.content !== y.content)
          && note(`${where}: version ${x.version} differs`)) return problems;
      }
    }
  }
  return problems;
}

/** Rename the legacy file out of the way (never delete it). Returns its new name, if it could be renamed. */
export function setAsideLegacy(legacyFile: string, now: () => number = Date.now): string | undefined {
  return setAside(legacyFile, 'migrated', now());
}

export function migrateLegacyArtifacts(
  store: ArtifactStore,
  legacyFile: string,
  now: () => number = Date.now,
): MigrationResult {
  if (!existsSync(legacyFile)) return { status: 'none' };

  // A verified per-session store is in use: it is the truth. The caller merges
  // anything this stale file has that the store lacks, then sets it aside.
  if (store.hasLayout()) {
    logger.warn(`[ArtifactMigration] ${basename(legacyFile)} found beside an existing per-session store`);
    const read = loadLegacyArtifacts(legacyFile);
    return { status: 'superseded', ...(read.status === 'ok' ? { legacy: read.data } : {}) };
  }

  const started = Date.now();
  const read = loadLegacyArtifacts(legacyFile);
  if (read.status === 'unreadable') {
    logger.error(`[ArtifactMigration] ${legacyFile} cannot be parsed and was left untouched: ${read.error}`);
    return { status: 'unreadable', error: read.error };
  }
  if (read.status === 'missing') return { status: 'none' };
  const { data } = read;

  const fail = (reason: string): MigrationResult => {
    logger.error(`[ArtifactMigration] ${reason}; ${basename(legacyFile)} left in place`);
    if (existsSync(store.rootDir)) setAside(store.rootDir, 'failed', now());
    store.resetKnownState();
    // Whatever the fallback now writes is not a verified store: no marker, so a
    // restart (even one that follows a crash mid-write) trusts the legacy file.
    store.suppressLayoutMarker();
    return { status: 'unverified', reason, data };
  };

  // Something with no layout marker is a migration that never finished (it is
  // derived data; the legacy file is still whole). Keep it aside rather than build on it.
  if (isOccupied(store.rootDir)) {
    logger.warn('[ArtifactMigration] Found an unfinished artifacts directory — setting it aside and starting over');
    if (!setAside(store.rootDir, 'incomplete', now())) return fail('An unfinished artifacts directory is in the way');
  }

  try {
    store.importAllSync(data);
  } catch (error) {
    return fail(`Writing the per-session store failed: ${String(error)}`);
  }

  // Read it back through a fresh store — nothing cached — and compare everything.
  const problems = diffArtifacts(data, new ArtifactStore(store.rootDir).loadAll());
  if (problems.length > 0) return fail(`The per-session store does not match the legacy file (${problems.join('; ')})`);

  // Only now is the store worth trusting over the legacy file.
  try {
    store.commitLayout({ migratedFrom: basename(legacyFile) });
  } catch (error) {
    return fail(`Writing the layout marker failed: ${String(error)}`);
  }

  const result = {
    status: 'migrated' as const,
    sessions: Object.keys(data).length,
    artifacts: Object.values(data).reduce((sum, list) => sum + list.length, 0),
    versions: countVersions(data),
    ms: Date.now() - started,
  };
  const backup = setAside(legacyFile, 'migrated', now());
  logger.info(
    `[ArtifactMigration] Migrated ${result.artifacts} artifact(s) / ${result.versions} version(s) across ` +
      `${result.sessions} session(s) in ${result.ms}ms; legacy file kept as ${backup ?? legacyFile}`,
  );
  return { ...result, ...(backup ? { backup } : {}) };
}

export interface ArtifactStorage {
  /** Null when persistence must stay off this run (the legacy file could not be read). */
  store: ArtifactStore | null;
  artifacts: Record<string, Artifact[]>;
  migration: MigrationResult;
}

/** Open the profile's artifact storage, migrating the legacy file first if there is one. */
export function openArtifactStorage(options: {
  dir: string;
  legacyFile: string;
  now?: () => number;
  coalesceMs?: number;
  /** Runs after artifact folders are removed, in the same flush (drop their attachments here). */
  onRemoved?: ArtifactStoreOptions['onRemoved'];
  /** Test seam: build the store (e.g. one that fails to write). */
  createStore?: (dir: string, options: ArtifactStoreOptions) => ArtifactStore;
}): ArtifactStorage {
  const storeOptions: ArtifactStoreOptions = { coalesceMs: options.coalesceMs, onRemoved: options.onRemoved };
  const store = options.createStore?.(options.dir, storeOptions) ?? new ArtifactStore(options.dir, storeOptions);
  const migration = migrateLegacyArtifacts(store, options.legacyFile, options.now);

  if (migration.status === 'unreadable') {
    // Persisting now would build a new store beside a file still holding the
    // user's data, and the next start would set that file aside as stale.
    logger.error('[ArtifactMigration] Artifacts will NOT be saved this run: the legacy artifact file is unreadable');
    return { store: null, artifacts: {}, migration };
  }
  if (migration.status === 'unverified') {
    // The data is whole in memory; rewrite it through the normal write path.
    store.markAllDirty(migration.data);
    return { store, artifacts: migration.data, migration };
  }
  const artifacts = store.loadAll();
  if (migration.status === 'superseded') mergeStaleLegacy(store, artifacts, options.legacyFile, migration.legacy, options.now);
  void store.sweepStray();
  return { store, artifacts, migration };
}

/**
 * An older build run after the migration finds no artifacts.yaml and starts a
 * new one; its artifacts would be hidden by the store winning. Bring over what
 * the store does not have (the store wins on any conflict), write it, and only
 * then set the stale file aside. If the merge cannot be written the file stays.
 */
function mergeStaleLegacy(
  store: ArtifactStore,
  artifacts: Record<string, Artifact[]>,
  legacyFile: string,
  legacy: Record<string, Artifact[]> | undefined,
  now: (() => number) | undefined,
): void {
  const missing: Record<string, Artifact[]> = {};
  for (const [sessionId, list] of Object.entries(legacy ?? {})) {
    const have = new Set((artifacts[sessionId] ?? []).map(a => a.id));
    const extra = list.filter(a => !have.has(a.id));
    if (extra.length > 0) missing[sessionId] = extra;
  }
  const count = Object.values(missing).reduce((sum, list) => sum + list.length, 0);
  if (count > 0) {
    if (!store.writeSync(missing)) {
      logger.error(`[ArtifactMigration] Could not write ${count} artifact(s) found in ${basename(legacyFile)}; it was left in place`);
      return;
    }
    for (const [sessionId, list] of Object.entries(missing)) (artifacts[sessionId] ??= []).push(...list);
    logger.info(`[ArtifactMigration] Merged ${count} artifact(s) written by an older build from ${basename(legacyFile)}`);
  }
  setAsideLegacy(legacyFile, now);
}
