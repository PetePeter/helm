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
 * The layout marker is what makes the new store win over a legacy file at the
 * next start, so it is written only after that proof. When the proof fails the
 * data is rewritten through the ordinary write path, and that rewrite earns its
 * marker the same way — once all of it has landed and been read back — so work
 * done in that run is not hidden. A start that finds a legacy file and NO marker
 * therefore always means "the migration did not finish": it is redone from the
 * legacy file (the unfinished folder is set aside, not built on). A start that
 * finds both means the store was verified and the legacy file is stale.
 *
 * Attachments are not part of the move: they live in their own store keyed by
 * artifact id (ArtifactAttachmentManager) and artifact ids do not change.
 */

import { existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { logger } from '../utils/logger.js';
import type { Artifact } from '../types/artifact.js';
import { ArtifactStore, type ArtifactStoreOptions } from './artifact-store.js';
import { isBodyUnreadable } from './artifact-lazy-version.js';
import { loadLegacyArtifacts } from './artifact-persistence.js';

export interface RenamedDuplicate { sessionId: string; from: string; to: string; title: string }

export type MigrationResult =
  | { status: 'none' }
  | {
    status: 'migrated'; sessions: number; artifacts: number; versions: number; backup?: string; ms: number;
    /** Artifacts that shared an id with an earlier one in the same session and were given a fresh id. */
    renamedDuplicates: RenamedDuplicate[];
  }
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
 * Within one session an artifact id must be unique: the app addresses artifacts
 * by id, and the store keeps one folder per id. A legacy file that lists the same
 * id twice in a session keeps BOTH artifacts — the first (the one the app could
 * always reach) keeps its id, each later one gets a fresh `<id>-dupN` — so the
 * migration is deterministic and nothing is dropped or hidden. The rename is
 * logged; the original file, set aside whole, still has the original ids.
 */
export function renameDuplicateIds(all: Record<string, Artifact[]>): {
  data: Record<string, Artifact[]>;
  renamed: RenamedDuplicate[];
} {
  const renamed: RenamedDuplicate[] = [];
  const data: Record<string, Artifact[]> = {};
  for (const [sessionId, list] of Object.entries(all)) {
    const used = new Set(list.map(a => a.id));
    const seen = new Set<string>();
    data[sessionId] = list.map(artifact => {
      if (!seen.has(artifact.id)) {
        seen.add(artifact.id);
        return artifact;
      }
      let n = 2;
      while (used.has(`${artifact.id}-dup${n}`)) n++;
      const id = `${artifact.id}-dup${n}`;
      used.add(id);
      seen.add(id);
      renamed.push({ sessionId, from: artifact.id, to: id, title: artifact.title });
      logger.warn(`[ArtifactMigration] Session ${sessionId} lists artifact id ${artifact.id} twice; "${artifact.title}" is kept as ${id}`);
      return { ...artifact, id };
    });
  }
  return { data, renamed };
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
    return { status: 'superseded', ...(read.status === 'ok' ? { legacy: renameDuplicateIds(read.data).data } : {}) };
  }

  const started = Date.now();
  const read = loadLegacyArtifacts(legacyFile);
  if (read.status === 'unreadable') {
    logger.error(`[ArtifactMigration] ${legacyFile} cannot be parsed and was left untouched: ${read.error}`);
    return { status: 'unreadable', error: read.error };
  }
  if (read.status === 'missing') return { status: 'none' };
  const { data, renamed } = renameDuplicateIds(read.data);

  const fail = (reason: string): MigrationResult => {
    logger.error(`[ArtifactMigration] ${reason}; ${basename(legacyFile)} left in place`);
    if (existsSync(store.rootDir)) setAside(store.rootDir, 'failed', now());
    store.resetKnownState();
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
    renamedDuplicates: renamed,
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
    // The data is whole in memory; rewrite it through the normal write path. That
    // rewrite earns the marker once all of it has landed and read back identical.
    store.markAllDirty(migration.data, { verifyBeforeMarker: true });
    return { store, artifacts: migration.data, migration };
  }
  const artifacts = store.loadAll();
  if (migration.status === 'superseded') mergeStaleLegacy(store, artifacts, options.legacyFile, migration.legacy, options.now);
  reconcileUnfinished(store, artifacts, options.now);
  void store.sweepStray();
  return { store, artifacts, migration };
}

/**
 * An older build run after the migration finds no artifacts.yaml and starts a
 * new one; its artifacts would be hidden by the store winning. Bring over what
 * the store does not have (the store wins on any conflict), write it, and only
 * then set the stale file aside. If the merge cannot be written the file stays.
 *
 * Only a file written AFTER the store went live can hold anything new. One older
 * than the layout marker is a leftover of the migration itself (its rename was
 * refused, or the process died before it): merging it would resurrect artifacts
 * the user has deleted since, so it is just set aside — retried at every start
 * until the rename succeeds. And an artifact whose folder is already on disk is
 * never overwritten, even one the store could not load: the folder may hold newer
 * versions than the stale copy.
 */
function mergeStaleLegacy(
  store: ArtifactStore,
  artifacts: Record<string, Artifact[]>,
  legacyFile: string,
  legacy: Record<string, Artifact[]> | undefined,
  now: (() => number) | undefined,
): void {
  const file = basename(legacyFile);
  const writtenAfterStoreWentLive = isNewerThanMarker(store, legacyFile);
  const missing: Record<string, Artifact[]> = {};
  let kept = 0;
  let ignored = 0; // held by a file that predates the store: not merged
  for (const [sessionId, list] of Object.entries(legacy ?? {})) {
    const have = new Set((artifacts[sessionId] ?? []).map(a => a.id));
    const extra = list.filter(a => {
      if (have.has(a.id) || existsSync(store.artifactDir(sessionId, a.id))) { kept++; return false; }
      if (!writtenAfterStoreWentLive) { ignored++; return false; }
      return true;
    });
    if (extra.length > 0) missing[sessionId] = extra;
  }
  const count = Object.values(missing).reduce((sum, list) => sum + list.length, 0);
  if (count > 0) {
    if (!store.writeSync(missing)) {
      logger.error(`[ArtifactMigration] Could not write ${count} artifact(s) found in ${file}; it was left in place`);
      return;
    }
    for (const [sessionId, list] of Object.entries(missing)) (artifacts[sessionId] ??= []).push(...list);
    logger.info(`[ArtifactMigration] Merged ${count} artifact(s) written by an older build from ${file}`);
  }
  const backup = setAsideLegacy(legacyFile, now);
  if (!backup) logger.warn(`[ArtifactMigration] ${file} is stale but could not be renamed; it is kept and will be retried at the next start`);
  else if (kept > 0) logger.warn(`[ArtifactMigration] ${kept} artifact(s) in ${file} also exist in the store; the store's version was kept. The original is preserved as ${basename(backup)}`);
  if (ignored > 0) {
    logger.warn(
      `[ArtifactMigration] ${file} is older than the store and held ${ignored} artifact(s) the store lacks; they were NOT merged ` +
        `(deleted since the migration — or the file was restored by copying and kept its old time). ` +
        `It is preserved as ${backup ? basename(backup) : file}: rename it back and touch it to have it merged.`,
    );
  }
}

/**
 * A fallback run whose rewrite could not be verified never earned its marker, so
 * the next start redoes the migration and sets that run's folder aside as
 * `artifacts.incomplete-<date>` — with whatever the user made in that run in it.
 * Bring such work back: artifacts the store lacks are written in (the store wins
 * on any conflict, and a folder already on disk is never overwritten), and the
 * folder is then renamed `.reconciled-<date>` so it is not read twice. Nothing in
 * it is deleted. Artifacts changed in that run but present in the store keep the
 * store's version; they are counted in the log and still sit in the folder.
 */
function reconcileUnfinished(
  store: ArtifactStore,
  artifacts: Record<string, Artifact[]>,
  now: (() => number) | undefined,
): void {
  const parent = dirname(store.rootDir);
  const prefix = `${basename(store.rootDir)}.incomplete-`;
  let names: string[];
  try {
    names = readdirSync(parent).filter(name => name.startsWith(prefix) && !name.includes('.reconciled-'));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(parent, name);
    const found = new ArtifactStore(dir).loadAll();
    const toWrite: Record<string, Artifact[]> = {};
    let count = 0;
    let extended = 0;
    let differing = 0;
    let unreadable = 0;
    for (const [sessionId, list] of Object.entries(found)) {
      const inStore = new Map((artifacts[sessionId] ?? []).map(a => [a.id, a]));
      for (const artifact of list) {
        const current = inStore.get(artifact.id);
        if (current) {
          const outcome = extendFromStranded(current, artifact);
          if (outcome === 'extended') {
            (toWrite[sessionId] ??= []).push(current);
            extended++;
          } else if (outcome === 'diverged') {
            differing++;
          }
        } else if (existsSync(store.artifactDir(sessionId, artifact.id))) {
          differing++; // there on disk though not loaded: never overwritten
        } else if (artifact.versions.some(isBodyUnreadable)) {
          unreadable++;
        } else {
          (toWrite[sessionId] ??= []).push(artifact);
          count++;
        }
      }
    }
    if ((count > 0 || extended > 0) && !store.writeSync(toWrite)) {
      logger.error(`[ArtifactMigration] Could not write the work recovered from ${name}; it was left to retry at the next start`);
      continue;
    }
    for (const [sessionId, list] of Object.entries(toWrite)) {
      const have = new Set((artifacts[sessionId] ?? []).map(a => a.id));
      for (const artifact of list) if (!have.has(artifact.id)) (artifacts[sessionId] ??= []).push(artifact);
    }
    const done = setAside(dir, 'reconciled', (now ?? Date.now)());
    const kept = done ? ` as ${basename(done)}` : '';
    if (count + extended + differing + unreadable === 0) {
      // An ordinary crash mid-migration: the folder held nothing the store lacks.
      logger.info(`[ArtifactMigration] ${name} was an unfinished migration with nothing to recover; preserved${kept}`);
    } else {
      logger.warn(
        `[ArtifactMigration] ${name} held work from a run whose rewrite could not be verified: recovered ${count} artifact(s)` +
          (extended > 0 ? `, extended ${extended} with versions or a draft` : '') +
          (differing > 0 ? `; ${differing} diverged there and kept the store's version` : '') +
          (unreadable > 0 ? `; ${unreadable} could not be read` : '') +
          `. The folder is preserved${kept}.`,
      );
    }
  }
}

/**
 * The stranded copy of an artifact the store already has. If its history starts
 * with the store's (same version numbers and times) its extra versions are
 * appended to the store's copy, and its draft is restored if the store has none:
 * that is pure addition, nothing the store holds is replaced. A copy whose history
 * differs is left alone ('diverged', the store wins); one with nothing extra is
 * 'same'.
 */
function extendFromStranded(current: Artifact, stranded: Artifact): 'extended' | 'diverged' | 'same' {
  const have = current.versions.length;
  const startsWithStore = stranded.versions.length >= have
    && current.versions.every((v, i) => stranded.versions[i].version === v.version && stranded.versions[i].createdAt === v.createdAt);
  if (!startsWithStore) return 'diverged';
  let changed = false;
  const extra = stranded.versions.slice(have);
  if (extra.length > 0) {
    if (extra.some(isBodyUnreadable)) return 'diverged';
    current.versions.push(...extra.map(v => ({ version: v.version, createdAt: v.createdAt, content: v.content })));
    current.updatedAt = Math.max(current.updatedAt, stranded.updatedAt);
    changed = true;
  }
  if (!current.draft && stranded.draft) {
    current.draft = { content: stranded.draft.content, updatedAt: stranded.draft.updatedAt };
    changed = true;
  }
  return changed ? 'extended' : 'same';
}

function isNewerThanMarker(store: ArtifactStore, legacyFile: string): boolean {
  try {
    return statSync(legacyFile).mtimeMs > statSync(join(store.rootDir, 'layout.json')).mtimeMs;
  } catch {
    return false;
  }
}
