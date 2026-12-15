/**
 * ArtifactStore — on-disk home of ArtifactManager's data, one folder per
 * session and one per artifact:
 *
 *   artifacts/layout.json                      format marker (written last by a migration)
 *   artifacts/<session>/<artifact>/meta.json   title, kind, timestamps, version list
 *   artifacts/<session>/<artifact>/v<N>.<ext>  one immutable file per version body
 *   artifacts/<session>/<artifact>/draft.json  the user's uncommitted edit, if any
 *
 * Why not one file: every change used to re-serialise and rewrite the WHOLE
 * store (tens of MB once manifestos accumulated hundreds of versions), on the
 * main thread, on every MCP update and every 500 ms draft autosave. Versions
 * never change after they are written, so a change now costs one new body file
 * plus a few-KB meta file, and only for the artifact that changed. A session's
 * artifacts die with the session (see ArtifactManager), which here is one
 * directory removal.
 *
 * Writes are write-behind: a change is recorded in memory and a coalesced,
 * async, atomic (temp file + rename) write follows. The meta file is written
 * LAST, so it is the commit point — it never lists a version whose body is not
 * yet on disk, and a crash leaves either the old artifact or the new one.
 *
 * Version bodies load lazily: startup reads only meta files, and a version's
 * `content` is read from disk the first time anything touches it. The public
 * `Artifact` shape is unchanged (`content` is an accessor on loaded versions).
 *
 * Directory names are derived from ids, but ids are not trusted as paths: only
 * plain lowercase tokens are used as-is, anything else is hashed. The true ids
 * live in meta.json, which is what loading goes by.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';
import type { Artifact, ArtifactDraft, ArtifactKind, ArtifactVersion } from '../types/artifact.js';
import type { ArtifactChange } from './artifact-manager.js';
import { CoalescedFlusher } from './coalesced-flusher.js';
import { atomicWriteFile, atomicWriteFileSync, isAnyString, isNumber, isRecord, isString } from './persistence-utils.js';

/** Window over which changes are coalesced into one write. */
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

/** A version whose body is read from disk the first time it is used. */
function lazyVersion(version: number, createdAt: number, filePath: string): ArtifactVersion {
  let body: string | undefined;
  const entry = { version, createdAt } as ArtifactVersion;
  Object.defineProperty(entry, 'content', {
    enumerable: true,
    configurable: true,
    get(): string {
      if (body === undefined) body = readBody(filePath);
      return body;
    },
    set(next: string) { body = next; },
  });
  return entry;
}

function readBody(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    // Never throw out of a property read: IPC and MCP serialise artifacts whole.
    // The file is left alone — an empty read must not be able to overwrite it.
    logger.error(`[ArtifactStore] Version body unreadable (${filePath}): ${String(error)}`);
    return '';
  }
}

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

interface PendingWork {
  removedSessions: Set<string>;
  removedArtifacts: Map<string, string>;
  dirty: Map<string, Artifact>;
}

export class ArtifactStore {
  private readonly states = new Map<string, DiskState>();
  private readonly seqs = new Map<string, number>();
  private nextSeq = 1;
  private layoutReady = false;

  private dirty = new Map<string, Artifact>();
  /** artifactId -> sessionId, for artifacts whose directory must go. */
  private removedArtifacts = new Map<string, string>();
  private removedSessions = new Set<string>();
  private readonly flusher: CoalescedFlusher;
  /** Write counters, for diagnostics and for tests of the coalescing. */
  readonly stats = { flushes: 0, files: 0 };

  constructor(readonly rootDir: string, options: { coalesceMs?: number } = {}) {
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

  /** True once a layout marker exists: the per-session store is authoritative. */
  hasLayout(): boolean {
    return existsSync(join(this.rootDir, LAYOUT_FILE));
  }

  // ---------- load ----------------------------------------------------------

  /**
   * Read every session's artifacts. Only meta files (and any draft) are read:
   * version bodies load on first access. Unreadable artifacts are skipped and
   * logged, never deleted.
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
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.error(`[ArtifactStore] Unreadable meta in ${dir}: ${String(error)}`);
      return null;
    }
    if (!meta) {
      logger.error(`[ArtifactStore] Invalid meta in ${dir} — artifact skipped`);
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
    this.seqs.set(artifact.id, meta.seq);
    this.states.set(artifact.id, {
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
   * Note what a mutation changed and schedule the write. Returns false only for
   * a `durable` change whose removals could not be completed on the spot.
   */
  record(all: Record<string, Artifact[]>, change: ArtifactChange): boolean {
    const list = all[change.sessionId] ?? [];
    for (const id of change.ids) {
      const artifact = list.find(a => a.id === id);
      if (artifact) {
        this.dirty.set(id, artifact);
        this.removedArtifacts.delete(id);
      } else {
        this.dirty.delete(id);
        this.removedArtifacts.set(id, change.sessionId);
        this.forget(id);
      }
    }
    if (list.length === 0) {
      this.removedSessions.add(change.sessionId);
      for (const [id, state] of [...this.states]) if (state.sessionId === change.sessionId) this.forget(id);
    }
    if (change.durable) return this.removeNowSync(change.sessionId);
    this.flusher.schedule();
    return true;
  }

  /** Queue every artifact for writing — used when a migration could not leave the new layout in place. */
  markAllDirty(all: Record<string, Artifact[]>): void {
    for (const artifacts of Object.values(all)) {
      for (const artifact of artifacts) this.dirty.set(artifact.id, artifact);
    }
    if (this.hasPending()) this.flusher.schedule();
  }

  /** Write everything pending and wait for it to land. Call (and await) on app quit. */
  drain(): Promise<void> {
    return this.flusher.drain();
  }

  /** Write what is pending without waiting for the coalesce window. */
  flushNow(): Promise<void> {
    return this.flusher.flushNow();
  }

  dispose(): void {
    this.flusher.dispose();
  }

  /** Forget what is believed to be on disk, so the next writes rewrite artifacts in full. */
  resetKnownState(): void {
    this.states.clear();
    this.seqs.clear();
    this.nextSeq = 1;
    this.layoutReady = false;
  }

  private hasPending(): boolean {
    return this.dirty.size > 0 || this.removedArtifacts.size > 0 || this.removedSessions.size > 0;
  }

  private forget(artifactId: string): void {
    this.states.delete(artifactId);
    this.seqs.delete(artifactId);
  }

  private seqFor(artifactId: string): number {
    let seq = this.seqs.get(artifactId);
    if (seq === undefined) {
      seq = this.nextSeq++;
      this.seqs.set(artifactId, seq);
    }
    return seq;
  }

  private takeWork(): PendingWork {
    const work: PendingWork = {
      removedSessions: this.removedSessions,
      removedArtifacts: this.removedArtifacts,
      dirty: this.dirty,
    };
    this.removedSessions = new Set();
    this.removedArtifacts = new Map();
    this.dirty = new Map();
    return work;
  }

  private requeueRemovedSession(sessionId: string): void { this.removedSessions.add(sessionId); }

  private requeueRemovedArtifact(id: string, sessionId: string): void {
    if (!this.dirty.has(id)) this.removedArtifacts.set(id, sessionId);
  }

  private requeueDirty(artifact: Artifact): void {
    if (!this.removedArtifacts.has(artifact.id) && !this.dirty.has(artifact.id)) this.dirty.set(artifact.id, artifact);
  }

  // ---------- write plan ----------------------------------------------------

  /**
   * What must reach disk for `artifact` to match memory: new version bodies,
   * the draft if it changed, and the meta last. Built from the artifact's
   * current state and committed (as "known on disk") only after the writes land.
   */
  private plan(artifact: Artifact): WritePlan {
    const seq = this.seqFor(artifact.id);
    const dir = this.artifactDir(artifact.sessionId, artifact.id);
    const state = this.states.get(artifact.id);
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
    if (state?.draft !== draft) {
      ops.push(draft
        ? { path: join(dir, DRAFT_FILE), data: JSON.stringify({ content: draft.content, updatedAt: draft.updatedAt }) }
        : { remove: join(dir, DRAFT_FILE) });
    }

    const meta = JSON.stringify(metaOf(artifact, seq));
    if (meta !== state?.meta) ops.push({ path: join(dir, META_FILE), data: meta });

    return {
      dir,
      ops,
      commit: () => { this.states.set(artifact.id, { sessionId: artifact.sessionId, maxVersion, meta, draft }); },
    };
  }

  // ---------- flush (async) -------------------------------------------------

  private async flushAsync(): Promise<boolean> {
    const work = this.takeWork();
    this.stats.flushes++;
    let ok = true;
    try {
      await this.ensureLayoutAsync();
    } catch (error) {
      logger.error(`[ArtifactStore] Cannot prepare ${this.rootDir}: ${String(error)}`);
      this.requeue(work);
      return false;
    }

    for (const sessionId of work.removedSessions) {
      try {
        await rm(this.sessionDir(sessionId), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (error) {
        logger.error(`[ArtifactStore] Could not remove session ${sessionId}: ${String(error)}`);
        this.requeueRemovedSession(sessionId);
        ok = false;
      }
    }
    for (const [id, sessionId] of work.removedArtifacts) {
      if (work.removedSessions.has(sessionId)) continue;
      try {
        await rm(this.artifactDir(sessionId, id), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (error) {
        logger.error(`[ArtifactStore] Could not remove artifact ${id}: ${String(error)}`);
        this.requeueRemovedArtifact(id, sessionId);
        ok = false;
      }
    }
    for (const artifact of work.dirty.values()) {
      // Removed while this flush was running: its directory goes in the next one.
      if (this.removedArtifacts.has(artifact.id)) continue;
      const plan = this.plan(artifact);
      try {
        await mkdir(plan.dir, { recursive: true });
        for (const op of plan.ops) {
          if ('remove' in op) await rm(op.remove, { force: true });
          else await atomicWriteFile(op.path, op.data);
          this.stats.files++;
        }
        plan.commit();
      } catch (error) {
        logger.error(`[ArtifactStore] Could not write artifact ${artifact.id}: ${String(error)}`);
        this.requeueDirty(artifact);
        ok = false;
      }
    }
    return ok;
  }

  // ---------- flush (sync: shutdown, durable removals, migration) -----------

  /** Write everything pending, blocking. Only the flusher calls this, and only with no async flush in flight. */
  private flushSync(): boolean {
    const work = this.takeWork();
    this.stats.flushes++;
    let ok = true;
    try {
      this.ensureLayoutSync();
    } catch (error) {
      logger.error(`[ArtifactStore] Cannot prepare ${this.rootDir}: ${String(error)}`);
      this.requeue(work);
      return false;
    }

    for (const sessionId of work.removedSessions) {
      if (!this.removeSync(this.sessionDir(sessionId), `session ${sessionId}`)) {
        this.requeueRemovedSession(sessionId);
        ok = false;
      }
    }
    for (const [id, sessionId] of work.removedArtifacts) {
      if (work.removedSessions.has(sessionId)) continue;
      if (!this.removeSync(this.artifactDir(sessionId, id), `artifact ${id}`)) {
        this.requeueRemovedArtifact(id, sessionId);
        ok = false;
      }
    }
    for (const artifact of work.dirty.values()) {
      if (this.removedArtifacts.has(artifact.id)) continue;
      try {
        this.writePlanSync(this.plan(artifact), false);
      } catch (error) {
        logger.error(`[ArtifactStore] Could not write artifact ${artifact.id}: ${String(error)}`);
        this.requeueDirty(artifact);
        ok = false;
      }
    }
    return ok;
  }

  private writePlanSync(plan: WritePlan, direct: boolean): void {
    mkdirSync(plan.dir, { recursive: true });
    for (const op of plan.ops) {
      if ('remove' in op) rmSync(op.remove, { force: true });
      else if (direct) writeFileSync(op.path, op.data, 'utf8');
      else atomicWriteFileSync(op.path, op.data);
      this.stats.files++;
    }
    plan.commit();
  }

  /** Durable removal: finish this change's removals before returning. */
  private removeNowSync(sessionId: string): boolean {
    let ok = true;
    if (this.removedSessions.has(sessionId)) {
      if (this.removeSync(this.sessionDir(sessionId), `session ${sessionId}`)) this.removedSessions.delete(sessionId);
      else ok = false;
    }
    for (const [id, owner] of [...this.removedArtifacts]) {
      if (owner !== sessionId) continue;
      if (this.removeSync(this.artifactDir(owner, id), `artifact ${id}`)) this.removedArtifacts.delete(id);
      else ok = false;
    }
    if (this.hasPending()) this.flusher.schedule();
    return ok;
  }

  private removeSync(path: string, what: string): boolean {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return true;
    } catch (error) {
      logger.error(`[ArtifactStore] Could not remove ${what}: ${String(error)}`);
      return false;
    }
  }

  private requeue(work: PendingWork): void {
    for (const sessionId of work.removedSessions) this.requeueRemovedSession(sessionId);
    for (const [id, sessionId] of work.removedArtifacts) this.requeueRemovedArtifact(id, sessionId);
    for (const artifact of work.dirty.values()) this.requeueDirty(artifact);
  }

  // ---------- layout marker + bulk import ----------------------------------

  private ensureLayoutSync(): void {
    if (this.layoutReady) return;
    mkdirSync(this.rootDir, { recursive: true });
    if (!this.hasLayout()) atomicWriteFileSync(join(this.rootDir, LAYOUT_FILE), this.layoutJson());
    this.layoutReady = true;
  }

  private async ensureLayoutAsync(): Promise<void> {
    if (this.layoutReady) return;
    await mkdir(this.rootDir, { recursive: true });
    if (!this.hasLayout()) await atomicWriteFile(join(this.rootDir, LAYOUT_FILE), this.layoutJson());
    this.layoutReady = true;
  }

  private layoutJson(extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ format: LAYOUT_FORMAT, createdAt: Date.now(), ...extra });
  }

  /**
   * Write a whole store in one go (migration). Files go straight to their final
   * names — nothing reads this directory until the marker exists, and the marker
   * is the last thing written — so a crash midway leaves an unmarked directory
   * the next start recognises as incomplete.
   */
  importAllSync(all: Record<string, Artifact[]>, marker: Record<string, unknown> = {}): void {
    mkdirSync(this.rootDir, { recursive: true });
    for (const artifacts of Object.values(all)) {
      for (const artifact of artifacts) this.writePlanSync(this.plan(artifact), true);
    }
    atomicWriteFileSync(join(this.rootDir, LAYOUT_FILE), this.layoutJson(marker));
    this.layoutReady = true;
  }
}
