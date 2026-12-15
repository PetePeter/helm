/**
 * ArtifactStore — on-disk home of ArtifactManager's data, one folder per
 * session and one per artifact:
 *
 *   artifacts/layout.json                      marker: this store is authoritative
 *   artifacts/<session>/<artifact>/meta.json   title, kind, timestamps, version list
 *   artifacts/<session>/<artifact>/v<N>.<ext>  one immutable file per version body
 *   artifacts/<session>/<artifact>/draft.json  the user's uncommitted edit, if any
 *
 * Why not one file: every change used to re-serialise and rewrite the WHOLE
 * store (tens of MB once manifestos accumulated hundreds of versions), on the
 * main thread, on every MCP update and every 500 ms draft autosave. Versions
 * never change after they are written, so a change now costs one new body file
 * plus a few-KB meta file, and only for the artifact that changed. A session's
 * artifacts die with the session (see ArtifactManager).
 *
 * Writes are async and atomic (temp file, fsync, rename). A save (create, update,
 * rename, delete) goes out on the next turn — a hard kill loses at most a write
 * in flight — and only the draft autosave, which fires every 500 ms while
 * someone types, waits out a quiet window. The meta file is written LAST, so it
 * is the commit point: it never lists a version whose body is not yet on disk.
 *
 * The marker (layout.json) says "this store is complete and authoritative; a
 * legacy artifacts.yaml beside it is stale". It is therefore written only once
 * that is true: by a migration after its read-back check, or by an ordinary
 * flush after the artifacts it covers are on disk — never first. The fallback
 * that runs when a migration could not be verified rewrites everything through
 * the ordinary path and earns its marker the same way, after its whole rewrite
 * has landed AND been read back against memory, so work done in that run is not
 * hidden at the next start.
 *
 * Removal only ever touches what the store itself wrote and knows: an artifact's
 * own folder, then its session folder if that is now empty (a plain rmdir, so
 * anything else inside — an artifact that could not be loaded, a stranger's
 * file — keeps the folder alive). A removal that has to be retried can therefore
 * never reach an artifact created after it was asked for.
 *
 * Version bodies load lazily: startup reads only meta files, and a version's
 * `content` is read from disk the first time anything touches it.
 *
 * Directory names are derived from ids, but ids are not trusted as paths: only
 * plain lowercase tokens are used as-is, anything else is hashed. The true ids
 * live in meta.json, which is what loading goes by.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { logger } from '../utils/logger.js';
import type { Artifact, ArtifactDraft, ArtifactKind } from '../types/artifact.js';
import type { ArtifactChange } from './artifact-manager.js';
import { lazyVersion } from './artifact-lazy-version.js';
import { CoalescedFlusher } from './coalesced-flusher.js';
import {
  atomicWriteFile, atomicWriteFileSync, isAnyString, isNumber, isRecord, isString, writeFileDurableSync,
} from './persistence-utils.js';

export const ARTIFACT_PERSIST_COALESCE_MS = 1000;

const LAYOUT_FILE = 'layout.json';
const META_FILE = 'meta.json';
const DRAFT_FILE = 'draft.json';
/** Bucket for artifacts that have no session id. */
const UNSCOPED_DIR = '_unscoped';
const LAYOUT_FORMAT = 1;

const SAFE_NAME = /^[a-z0-9][a-z0-9_-]{0,99}$/;
/** Names Windows refuses as file names whatever their extension. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** A directory name for an id; ids are never used as paths unchecked. */
export function storageName(id: string): string {
  if (id === '') return UNSCOPED_DIR;
  if (SAFE_NAME.test(id) && !RESERVED_NAME.test(id)) return id;
  return `_h-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

function versionExtension(kind: ArtifactKind): string {
  return kind === 'html' ? 'html' : 'md';
}

interface ArtifactMeta {
  format: number;
  id: string;
  sessionId: string;
  title: string;
  kind: ArtifactKind;
  /** Position among the store's artifacts, so load restores creation order exactly. */
  seq: number;
  createdAt: number;
  updatedAt: number;
  source?: Artifact['source'];
  intent?: Artifact['intent'];
  versions: Array<{ version: number; createdAt: number }>;
}

function metaOf(artifact: Artifact, seq: number): ArtifactMeta {
  return {
    format: LAYOUT_FORMAT,
    id: artifact.id,
    sessionId: artifact.sessionId,
    title: artifact.title,
    kind: artifact.kind,
    seq,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    ...(artifact.source !== undefined ? { source: artifact.source } : {}),
    ...(artifact.intent !== undefined ? { intent: artifact.intent } : {}),
    versions: artifact.versions.map(v => ({ version: v.version, createdAt: v.createdAt })),
  };
}

function parseMeta(value: unknown): ArtifactMeta | null {
  if (!isRecord(value)) return null;
  const { versions } = value;
  const valid = isString(value.id)
    && isAnyString(value.sessionId)
    && isAnyString(value.title)
    && (value.kind === 'markdown' || value.kind === 'html' || value.kind === 'compact')
    && isNumber(value.seq)
    && isNumber(value.createdAt)
    && isNumber(value.updatedAt)
    && (value.source === undefined || value.source === 'ai' || value.source === 'manual')
    && Array.isArray(versions)
    && versions.length > 0 // a versionless artifact would break update()/render
    && versions.every(v => isRecord(v) && isNumber(v.version) && isNumber(v.createdAt));
  return valid ? value as unknown as ArtifactMeta : null;
}

/** Maps are keyed by session AND id: the same artifact id may appear under two sessions in legacy data. */
const keyOf = (sessionId: string, artifactId: string): string => `${sessionId}\u0000${artifactId}`;

/** What the store knows to be on disk for one artifact. */
interface DiskState {
  sessionId: string;
  maxVersion: number;
  meta: string;
  draft: ArtifactDraft | undefined;
}

type PlanOp = { path: string; data: string } | { remove: string };

interface WritePlan {
  dir: string;
  ops: PlanOp[];
  commit: () => void;
}

interface RemovedRef { sessionId: string; id: string }

interface PendingWork {
  removed: Map<string, RemovedRef>;
  prune: Set<string>;
  dirty: Map<string, Artifact>;
}

export interface ArtifactStoreOptions {
  /** Quiet window for draft autosaves — the only change that waits. */
  coalesceMs?: number;
  /**
   * Called with the ids of artifacts whose folders have just been removed, in
   * the same flush and after the removal (so the artifact is gone first: a crash
   * in between leaves orphaned attachments, which startup prunes, never an
   * artifact whose attachments have vanished). May return a promise.
   */
  onRemoved?: (artifactIds: string[]) => void | Promise<void>;
}

/** Temp files this store's own atomic writes leave behind if the process dies mid-write. */
const STRAY_ARTIFACT_FILE = /^(?:meta\.json|draft\.json|v\d+\.(?:md|html))\.\d+\.\d+\.tmp$/;
const STRAY_ROOT_FILE = /^layout\.json\.\d+\.\d+\.tmp$/;
/** A temp file younger than this may belong to a write still running. */
export const STRAY_MIN_AGE_MS = 5 * 60_000;

export class ArtifactStore {
  private readonly states = new Map<string, DiskState>();
  private readonly seqs = new Map<string, number>();
  private nextSeq = 1;

  private dirty = new Map<string, Artifact>();
  /** Artifacts whose folder must go. */
  private removed = new Map<string, RemovedRef>();
  /** Sessions that lost an artifact and may now be empty: their folder goes if (and only if) it is. */
  private prune = new Set<string>();
  /** Every artifact removed this run. An in-flight write consults it before touching disk, so it cannot write back what a durable clear just removed. */
  private readonly tombstones = new Set<string>();
  /** A change other than a draft autosave is pending. */
  private urgent = false;

  /** Set when the fallback rewrite failed its read-back: this run never writes the marker. */
  private markerBlocked = false;
  /** The fallback's whole rewrite, awaiting landing and a read-back before the marker may be written. */
  private verifyPending: Map<string, Artifact> | null = null;
  private markerPresent: boolean | null = null;
  /** Artifact folders that exist on disk but could not be loaded (their attachments are not orphans). */
  private readonly unloaded = new Set<string>();
  private closed = false;

  private readonly flusher: CoalescedFlusher;
  private readonly onRemoved?: ArtifactStoreOptions['onRemoved'];
  /** Write counters, for diagnostics and for tests of the coalescing. */
  readonly stats = { flushes: 0, files: 0 };

  constructor(readonly rootDir: string, options: ArtifactStoreOptions = {}) {
    this.onRemoved = options.onRemoved;
    this.flusher = new CoalescedFlusher({
      hasPending: () => this.hasPending(),
      flush: () => this.flushAsync(),
      flushSync: () => this.flushSync(),
    }, { coalesceMs: options.coalesceMs ?? ARTIFACT_PERSIST_COALESCE_MS, label: 'ArtifactStore' });
  }

  // ---------- paths ---------------------------------------------------------

  sessionDir(sessionId: string): string {
    return join(this.rootDir, storageName(sessionId));
  }

  artifactDir(sessionId: string, artifactId: string): string {
    return join(this.sessionDir(sessionId), storageName(artifactId));
  }

  private get layoutPath(): string {
    return join(this.rootDir, LAYOUT_FILE);
  }

  /** True once the marker exists: this store is complete and a legacy artifacts.yaml beside it is stale. */
  hasLayout(): boolean {
    if (this.markerPresent === true) return true;
    const present = existsSync(this.layoutPath);
    if (present) this.markerPresent = true;
    return present;
  }

  // ---------- overridable I/O (the seams fault-injection tests use) ----------

  protected async removeArtifactDir(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  protected removeArtifactDirSync(path: string): void {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  protected async makeDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
  }

  protected async writeAtomic(path: string, data: string): Promise<void> {
    await atomicWriteFile(path, data, { durable: true });
  }

  protected writeAtomicSync(path: string, data: string): void {
    atomicWriteFileSync(path, data, { durable: true });
  }

  // ---------- load ----------------------------------------------------------

  /**
   * Read every session's artifacts. Only meta files (and any draft) are read:
   * version bodies load on first access. Anything unreadable is skipped and
   * logged — and left exactly where it is.
   */
  loadAll(): Record<string, Artifact[]> {
    const loaded: Array<{ artifact: Artifact; seq: number }> = [];
    for (const sessionName of this.listDirs(this.rootDir)) {
      for (const artifactName of this.listDirs(join(this.rootDir, sessionName))) {
        const entry = this.loadArtifact(join(this.rootDir, sessionName, artifactName));
        if (entry) loaded.push(entry);
      }
    }
    loaded.sort((a, b) => a.seq - b.seq);
    const result: Record<string, Artifact[]> = {};
    for (const { artifact, seq } of loaded) {
      (result[artifact.sessionId] ??= []).push(artifact);
      this.nextSeq = Math.max(this.nextSeq, seq + 1);
    }
    return result;
  }

  /**
   * Folder names (an artifact's folder is named for its id) of artifacts that
   * exist on disk but could not be loaded. They are not gone, so what belongs to
   * them — attachments — must not be treated as orphaned.
   */
  unloadedArtifactIds(): string[] {
    return [...this.unloaded];
  }

  private listDirs(dir: string): string[] {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.error(`[ArtifactStore] Cannot list ${dir}: ${String(error)}`);
      return [];
    }
  }

  private loadArtifact(dir: string): { artifact: Artifact; seq: number } | null {
    let meta: ArtifactMeta | null;
    try {
      meta = parseMeta(JSON.parse(readFileSync(join(dir, META_FILE), 'utf8')));
    } catch (error) {
      // A directory without meta is a write that never committed (or stray).
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error(`[ArtifactStore] Unreadable meta in ${dir}: ${String(error)}`);
        this.unloaded.add(basename(dir));
      }
      return null;
    }
    if (!meta) {
      logger.error(`[ArtifactStore] Invalid meta in ${dir} — artifact skipped (left on disk)`);
      this.unloaded.add(basename(dir));
      return null;
    }
    const ext = versionExtension(meta.kind);
    const artifact: Artifact = {
      id: meta.id,
      sessionId: meta.sessionId,
      title: meta.title,
      kind: meta.kind,
      versions: meta.versions.map(v => lazyVersion(v.version, v.createdAt, join(dir, `v${v.version}.${ext}`))),
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      ...(meta.source !== undefined ? { source: meta.source } : {}),
      ...(meta.intent === 'normal' || meta.intent === 'manifesto' ? { intent: meta.intent } : {}),
    };
    const draft = this.loadDraft(dir);
    if (draft) artifact.draft = draft;
    const key = keyOf(artifact.sessionId, artifact.id);
    this.seqs.set(key, meta.seq);
    this.states.set(key, {
      sessionId: artifact.sessionId,
      maxVersion: Math.max(...meta.versions.map(v => v.version)),
      meta: JSON.stringify(metaOf(artifact, meta.seq)),
      draft: artifact.draft,
    });
    return { artifact, seq: meta.seq };
  }

  /** A damaged draft costs the user that draft, never the artifact it sits on. */
  private loadDraft(dir: string): ArtifactDraft | undefined {
    try {
      const raw: unknown = JSON.parse(readFileSync(join(dir, DRAFT_FILE), 'utf8'));
      if (isRecord(raw) && isAnyString(raw.content) && isNumber(raw.updatedAt)) {
        return { content: raw.content, updatedAt: raw.updatedAt };
      }
      logger.error(`[ArtifactStore] Invalid draft in ${dir} — draft dropped`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.error(`[ArtifactStore] Unreadable draft in ${dir}: ${String(error)}`);
    }
    return undefined;
  }

  // ---------- record --------------------------------------------------------

  /**
   * Note what a mutation changed and get it written. Returns false only for a
   * `durable` change whose removals could not be completed on the spot.
   */
  record(all: Record<string, Artifact[]>, change: ArtifactChange): boolean {
    const list = all[change.sessionId] ?? [];
    for (const id of change.ids) {
      const key = keyOf(change.sessionId, id);
      const artifact = list.find(a => a.id === id);
      if (artifact) {
        this.dirty.set(key, artifact);
        this.removed.delete(key);
        this.tombstones.delete(key);
      } else {
        this.dirty.delete(key);
        this.removed.set(key, { sessionId: change.sessionId, id });
        this.tombstones.add(key);
        this.forget(key);
      }
    }
    if (list.length === 0) this.prune.add(change.sessionId);
    if (!change.draftOnly) this.urgent = true;
    if (change.durable) return this.removeNowSync(change.sessionId);
    this.kick();
    return true;
  }

  /**
   * Queue every artifact for writing — used when a migration could not leave the
   * new layout in place. With `verifyBeforeMarker` the marker waits until all of
   * them have landed and been read back against memory.
   */
  markAllDirty(all: Record<string, Artifact[]>, options: { verifyBeforeMarker?: boolean } = {}): void {
    if (options.verifyBeforeMarker) this.verifyPending = new Map();
    for (const artifacts of Object.values(all)) {
      for (const artifact of artifacts) {
        const key = keyOf(artifact.sessionId, artifact.id);
        this.dirty.set(key, artifact);
        this.verifyPending?.set(key, artifact);
      }
    }
    if (this.hasPending()) {
      this.urgent = true;
      this.kick();
    }
  }

  /** Write these artifacts now, blocking (startup merges). */
  writeSync(all: Record<string, Artifact[]>): boolean {
    for (const artifacts of Object.values(all)) {
      for (const artifact of artifacts) this.dirty.set(keyOf(artifact.sessionId, artifact.id), artifact);
    }
    return this.flushSync();
  }

  /** Write everything pending and wait for it to land. Call (and await) on app quit. */
  drain(): Promise<void> {
    return this.flusher.drain();
  }

  /** Write what is pending without waiting for the coalesce window. */
  flushNow(): Promise<void> {
    return this.flusher.flushNow();
  }

  /**
   * Write what is pending, blocking, and stop deferring: from here on every
   * change is written through on the spot. For the profile runtime's disposal,
   * where nothing can be left to a timer. A write already in flight is not raced
   * (an older write landing after a newer one would win): its follow-up is left to
   * the flusher, and `drain()` still waits for all of it.
   */
  close(): void {
    this.closed = true;
    if (this.flusher.busy) {
      if (this.hasPending()) this.flusher.scheduleSoon();
      return;
    }
    this.flusher.dispose();
    this.flushSync();
  }

  dispose(): void {
    this.flusher.dispose();
  }

  /** Forget what is believed to be on disk, so the next writes rewrite artifacts in full. */
  resetKnownState(): void {
    this.states.clear();
    this.seqs.clear();
    this.nextSeq = 1;
    this.markerPresent = null;
  }

  private kick(): void {
    if (this.closed && !this.flusher.busy) {
      this.flusher.dispose();
      this.flushSync();
      return;
    }
    if (this.urgent || this.closed) this.flusher.scheduleSoon();
    else this.flusher.schedule();
  }

  private hasPending(): boolean {
    return this.dirty.size > 0 || this.removed.size > 0 || this.prune.size > 0;
  }

  private forget(key: string): void {
    this.states.delete(key);
    this.seqs.delete(key);
  }

  private seqFor(key: string): number {
    let seq = this.seqs.get(key);
    if (seq === undefined) {
      seq = this.nextSeq++;
      this.seqs.set(key, seq);
    }
    return seq;
  }

  private takeWork(): PendingWork {
    const work: PendingWork = { removed: this.removed, prune: this.prune, dirty: this.dirty };
    this.removed = new Map();
    this.prune = new Set();
    this.dirty = new Map();
    this.urgent = false;
    return work;
  }

  private requeue(work: PendingWork): void {
    for (const [key, ref] of work.removed) this.requeueRemoved(key, ref);
    for (const sessionId of work.prune) this.prune.add(sessionId);
    for (const [key, artifact] of work.dirty) this.requeueDirty(key, artifact);
  }

  private requeueRemoved(key: string, ref: RemovedRef): void {
    if (!this.dirty.has(key)) this.removed.set(key, ref);
    this.prune.add(ref.sessionId);
  }

  private requeueDirty(key: string, artifact: Artifact): void {
    if (!this.tombstones.has(key) && !this.dirty.has(key)) this.dirty.set(key, artifact);
  }

  // ---------- write plan ----------------------------------------------------

  /**
   * What must reach disk for `artifact` to match memory: new version bodies,
   * the draft if it changed, and the meta last. Built from the artifact's
   * current state and committed (as "known on disk") only after the writes land.
   */
  private plan(artifact: Artifact): WritePlan {
    const key = keyOf(artifact.sessionId, artifact.id);
    const seq = this.seqFor(key);
    const dir = this.artifactDir(artifact.sessionId, artifact.id);
    const state = this.states.get(key);
    const ext = versionExtension(artifact.kind);
    const ops: PlanOp[] = [];

    const known = state?.maxVersion ?? 0;
    let maxVersion = known;
    for (const v of artifact.versions) {
      if (v.version <= known) continue;
      ops.push({ path: join(dir, `v${v.version}.${ext}`), data: v.content });
      maxVersion = Math.max(maxVersion, v.version);
    }

    const draft = artifact.draft;
    const draftChanged = state?.draft !== draft;
    if (draftChanged && draft) {
      ops.push({ path: join(dir, DRAFT_FILE), data: JSON.stringify({ content: draft.content, updatedAt: draft.updatedAt }) });
    }

    const meta = JSON.stringify(metaOf(artifact, seq));
    if (meta !== state?.meta) ops.push({ path: join(dir, META_FILE), data: meta });

    // A saved draft is removed only AFTER the meta that lists its new version: a
    // crash in between then costs a stale draft (harmless: it equals what was
    // saved), never the save itself.
    if (draftChanged && !draft) ops.push({ remove: join(dir, DRAFT_FILE) });

    return {
      dir,
      ops,
      commit: () => {
        // Removed while the writes ran: it is gone, and must not be remembered as on disk.
        if (this.tombstones.has(key)) return;
        this.states.set(key, { sessionId: artifact.sessionId, maxVersion, meta, draft });
      },
    };
  }

  // ---------- flush (async) -------------------------------------------------

  private async flushAsync(): Promise<boolean> {
    const work = this.takeWork();
    this.stats.flushes++;
    let ok = true;
    const removedIds: string[] = [];

    for (const [key, ref] of work.removed) {
      try {
        await this.removeArtifactDir(this.artifactDir(ref.sessionId, ref.id));
        removedIds.push(ref.id);
      } catch (error) {
        logger.error(`[ArtifactStore] Could not remove artifact ${ref.id}: ${String(error)}`);
        this.requeueRemoved(key, ref);
        ok = false;
      }
    }

    for (const [key, artifact] of work.dirty) {
      // Removed after this flush began (a durable clear): never write it back.
      if (this.tombstones.has(key)) continue;
      const plan = this.plan(artifact);
      try {
        await this.makeDir(plan.dir);
        for (const op of plan.ops) {
          if (this.tombstones.has(key)) break;
          if ('remove' in op) await rm(op.remove, { force: true });
          else await this.writeAtomic(op.path, op.data);
          this.stats.files++;
        }
        plan.commit();
      } catch (error) {
        logger.error(`[ArtifactStore] Could not write artifact ${artifact.id}: ${String(error)}`);
        this.requeueDirty(key, artifact);
        ok = false;
      }
    }

    // An artifact removed while its write was running: its folder may have been
    // (re)created after the removal landed. It is the removed artifact's own, so go.
    const cleanup = new Set(work.prune);
    for (const [key, artifact] of work.dirty) {
      if (!this.tombstones.has(key)) continue;
      try {
        await this.removeArtifactDir(this.artifactDir(artifact.sessionId, artifact.id));
      } catch (error) {
        logger.warn(`[ArtifactStore] Could not clear leftovers of removed artifact ${artifact.id}: ${String(error)}`);
      }
      cleanup.add(artifact.sessionId);
    }
    for (const sessionId of cleanup) await this.pruneSessionDir(sessionId);
    if (ok) await this.commitMarkerAsync(work);
    await this.notifyRemoved(removedIds);
    return ok;
  }

  /** The session folder goes only if it is empty: rmdir, never a recursive remove. */
  private async pruneSessionDir(sessionId: string): Promise<void> {
    try {
      await rmdir(this.sessionDir(sessionId));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
        logger.warn(`[ArtifactStore] Could not remove empty session folder ${sessionId}: ${String(error)}`);
      }
    }
  }

  private pruneSessionDirSync(sessionId: string): void {
    try {
      rmdirSync(this.sessionDir(sessionId));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
        logger.warn(`[ArtifactStore] Could not remove empty session folder ${sessionId}: ${String(error)}`);
      }
    }
  }

  private async notifyRemoved(artifactIds: string[]): Promise<void> {
    if (artifactIds.length === 0 || !this.onRemoved) return;
    try {
      await this.onRemoved(artifactIds);
    } catch (error) {
      logger.error(`[ArtifactStore] Cleanup after removing ${artifactIds.length} artifact(s) failed: ${String(error)}`);
    }
  }

  // ---------- flush (sync: shutdown, durable removals, startup merges) -------

  /** Write everything pending, blocking. Only the flusher, close() and startup call this, never with an async flush in flight. */
  private flushSync(): boolean {
    const work = this.takeWork();
    this.stats.flushes++;
    let ok = true;
    const removedIds: string[] = [];

    for (const [key, ref] of work.removed) {
      try {
        this.removeArtifactDirSync(this.artifactDir(ref.sessionId, ref.id));
        removedIds.push(ref.id);
      } catch (error) {
        logger.error(`[ArtifactStore] Could not remove artifact ${ref.id}: ${String(error)}`);
        this.requeueRemoved(key, ref);
        ok = false;
      }
    }

    for (const [key, artifact] of work.dirty) {
      if (this.tombstones.has(key)) continue;
      try {
        this.writePlanSync(this.plan(artifact), 'atomic');
      } catch (error) {
        logger.error(`[ArtifactStore] Could not write artifact ${artifact.id}: ${String(error)}`);
        this.requeueDirty(key, artifact);
        ok = false;
      }
    }

    for (const sessionId of work.prune) this.pruneSessionDirSync(sessionId);
    if (ok) this.commitMarkerIfDue(work);
    this.notifyRemovedSync(removedIds);
    return ok;
  }

  private writePlanSync(plan: WritePlan, mode: 'atomic' | 'direct' | 'direct-unflushed'): void {
    mkdirSync(plan.dir, { recursive: true });
    for (const op of plan.ops) {
      if ('remove' in op) rmSync(op.remove, { force: true });
      else if (mode === 'direct') writeFileDurableSync(op.path, op.data);
      else if (mode === 'direct-unflushed') writeFileSync(op.path, op.data, 'utf8');
      else this.writeAtomicSync(op.path, op.data);
      this.stats.files++;
    }
    plan.commit();
  }

  private notifyRemovedSync(artifactIds: string[]): void {
    if (artifactIds.length === 0 || !this.onRemoved) return;
    try {
      const pending = this.onRemoved(artifactIds);
      if (pending) void Promise.resolve(pending).catch(error => logger.error(`[ArtifactStore] Cleanup after removal failed: ${String(error)}`));
    } catch (error) {
      logger.error(`[ArtifactStore] Cleanup after removing ${artifactIds.length} artifact(s) failed: ${String(error)}`);
    }
  }

  /** Durable removal: finish this session's removals before returning. */
  private removeNowSync(sessionId: string): boolean {
    let ok = true;
    const removedIds: string[] = [];
    for (const [key, ref] of [...this.removed]) {
      if (ref.sessionId !== sessionId) continue;
      try {
        this.removeArtifactDirSync(this.artifactDir(ref.sessionId, ref.id));
        this.removed.delete(key);
        removedIds.push(ref.id);
      } catch (error) {
        logger.error(`[ArtifactStore] Could not remove artifact ${ref.id}: ${String(error)}`);
        ok = false;
      }
    }
    if (this.prune.delete(sessionId)) this.pruneSessionDirSync(sessionId);
    this.notifyRemovedSync(removedIds);
    if (this.hasPending()) this.kick();
    return ok;
  }

  // ---------- layout marker + bulk import -----------------------------------

  /**
   * Mark the store complete and authoritative. Written after the artifacts it
   * covers are on disk (and, for a migration, after they were read back and
   * compared) — never before.
   */
  commitLayout(extra: Record<string, unknown> = {}): void {
    if (this.markerBlocked) return;
    mkdirSync(this.rootDir, { recursive: true });
    this.writeAtomicSync(this.layoutPath, JSON.stringify({ format: LAYOUT_FORMAT, createdAt: Date.now(), ...extra }));
    this.markerPresent = true;
  }

  private async commitMarkerAsync(work: PendingWork): Promise<void> {
    if (!this.markerDue(work)) return;
    try {
      await mkdir(this.rootDir, { recursive: true });
      await this.writeAtomic(this.layoutPath, JSON.stringify({ format: LAYOUT_FORMAT, createdAt: Date.now() }));
      this.markerPresent = true;
    } catch (error) {
      logger.error(`[ArtifactStore] Could not write the layout marker: ${String(error)}`);
    }
  }

  private commitMarkerIfDue(work: PendingWork): void {
    if (!this.markerDue(work)) return;
    try {
      this.commitLayout();
    } catch (error) {
      logger.error(`[ArtifactStore] Could not write the layout marker: ${String(error)}`);
    }
  }

  /**
   * Whether this flush may put the marker down: the store holds something, no
   * marker exists, and — for the fallback rewrite — every artifact of it has
   * landed and reads back identical to memory.
   */
  private markerDue(work: PendingWork): boolean {
    if (this.markerBlocked || this.hasLayout() || work.dirty.size === 0) return false;
    if (!this.verifyPending) return true;
    for (const key of [...this.verifyPending.keys()]) {
      if (this.tombstones.has(key)) this.verifyPending.delete(key);
      else if (!this.states.has(key)) return false; // not all of it has landed yet
    }
    // One read-back, once, in the rare fallback only: reading it all is worth the pause.
    const problems = this.verifyOnDisk(this.verifyPending);
    this.verifyPending = null;
    if (problems.length > 0) {
      logger.error(`[ArtifactStore] The rewritten store does not read back identical (${problems.slice(0, 5).join('; ')}); it will not be trusted over the legacy file`);
      this.markerBlocked = true;
      return false;
    }
    return true;
  }

  /** Compare what this store believes it wrote with the files on disk, for these artifacts. */
  private verifyOnDisk(artifacts: Map<string, Artifact>): string[] {
    const problems: string[] = [];
    for (const [key, artifact] of artifacts) {
      const state = this.states.get(key);
      if (!state) continue;
      const dir = this.artifactDir(artifact.sessionId, artifact.id);
      const ext = versionExtension(artifact.kind);
      try {
        if (readFileSync(join(dir, META_FILE), 'utf8') !== state.meta) problems.push(`${artifact.id}: meta differs`);
        for (const v of artifact.versions) {
          if (v.version > state.maxVersion) continue; // appended since: not part of what was just written
          if (readFileSync(join(dir, `v${v.version}.${ext}`), 'utf8') !== v.content) problems.push(`${artifact.id}: version ${v.version} differs`);
        }
      } catch (error) {
        problems.push(`${artifact.id}: unreadable (${String(error)})`);
      }
    }
    return problems;
  }

  /**
   * Write a whole store in one go (migration). Files go straight to their final
   * names and (unless `flush: false`, for fixtures) are flushed to the device;
   * nothing reads this directory as authoritative until the marker exists, and
   * the marker is NOT written here — the caller writes it (commitLayout) once it
   * has read everything back.
   */
  importAllSync(all: Record<string, Artifact[]>, options: { flush?: boolean } = {}): void {
    mkdirSync(this.rootDir, { recursive: true });
    const mode = options.flush === false ? 'direct-unflushed' : 'direct';
    for (const artifacts of Object.values(all)) {
      for (const artifact of artifacts) this.writePlanSync(this.plan(artifact), mode);
    }
  }

  // ---------- stray temp files ----------------------------------------------

  /**
   * Remove temp files a process killed mid-write left behind. Only files this
   * store's own atomic writes can have produced (by name), inside its own
   * folders, and only stale ones: a young one may belong to a write still
   * running. Returns how many were removed.
   */
  async sweepStray(minAgeMs = STRAY_MIN_AGE_MS): Promise<number> {
    let swept = 0;
    const clear = async (dir: string, pattern: RegExp): Promise<void> => {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (!pattern.test(name)) continue;
        const path = join(dir, name);
        try {
          if (Date.now() - (await stat(path)).mtimeMs < minAgeMs) continue;
          await unlink(path);
          swept++;
        } catch { /* gone already, or locked: next start */ }
      }
    };
    await clear(this.rootDir, STRAY_ROOT_FILE);
    for (const sessionName of this.listDirs(this.rootDir)) {
      for (const artifactName of this.listDirs(join(this.rootDir, sessionName))) {
        await clear(join(this.rootDir, sessionName, artifactName), STRAY_ARTIFACT_FILE);
      }
    }
    if (swept > 0) logger.info(`[ArtifactStore] Swept ${swept} stray temp file(s)`);
    return swept;
  }
}

