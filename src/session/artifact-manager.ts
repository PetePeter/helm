/**
 * ArtifactManager — in-memory store of versioned, renderable session outputs.
 *
 * Mirrors the DraftManager pattern: an injected `persist` sink is invoked on
 * every mutation with the full export AND a description of what changed (so the
 * sink can write that and nothing else — see ArtifactStore), and an
 * `artifact:changed` event carries the affected sessionId plus the ids that
 * changed — the ids let a listener tell WHICH artifact moved, which a
 * session-level event alone cannot (a rename or a clear changes one artifact,
 * not all of them). The clock is injectable so timestamps are deterministic in
 * tests.
 *
 * Artifacts are keyed by sessionId. Each `create()` always mints a distinct
 * artifact (its own uuid) — duplicate titles are allowed. Subsequent versions
 * are added via uuid-based `update()`.
 *
 * A separate `artifact:reveal` event (sessionId, artifactId) signals the UI to
 * bring an artifact forward. It fires on create/update and on the explicit
 * `reveal()` call (which backs the MCP `artifact_show` tool without mutating).
 *
 * Ephemeral behaviour: the caller invokes `clearSession()` from the
 * `session:removed` listener, so artifacts die with their session. This class
 * only exposes the operation.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { isBodyUnreadable } from './artifact-lazy-version.js';
import type { Artifact, ArtifactIntent, ArtifactKind, ArtifactSource } from '../types/artifact.js';

/** A manifesto's latest content; `version` lets readers notice an update. */
export interface ManifestoSnapshot { id: string; title: string; content: string; version: number }

/**
 * What one mutation touched. The persist sink uses it to write only that: an
 * id still present in the export was upserted, an id absent from it was
 * removed, and a session absent from the export lost every artifact it had.
 * `durable` asks for removals to be on disk before the call returns — for a
 * caller (the recycle-bin purge) that retries on failure and would otherwise
 * see artifacts resurrect after a restart.
 */
export interface ArtifactChange {
  sessionId: string;
  ids: string[];
  durable?: boolean;
  /**
   * Only the user's draft autosave changed. It fires every 500 ms while someone
   * types and is worth little, so it is the one change a sink may hold back for
   * a quiet window; everything else should reach disk without waiting.
   */
  draftOnly?: boolean;
}

export type ArtifactPersist = (all: Record<string, Artifact[]>, change: ArtifactChange) => void | boolean;

/** What the persist sink offers for shutdown: wait for its writes, or write them out and stop deferring. */
export interface ArtifactPersistLifecycle {
  drain(): Promise<void>;
  close(): void;
  /** Ids of artifacts that exist on disk but could not be loaded (see ArtifactStore). */
  unloadedArtifactIds?(): string[];
}

export class ArtifactManager extends EventEmitter {
  private artifacts = new Map<string, Artifact[]>(); // sessionId -> artifacts

  constructor(
    private readonly persist?: ArtifactPersist,
    private readonly now: () => number = Date.now,
    private readonly onDelete?: (artifactId: string) => void,
    /** The sink's shutdown controls: `flushPersist()` waits on its writes, `dispose()` writes the rest and stops deferring. */
    private readonly lifecycle?: ArtifactPersistLifecycle,
  ) {
    super();
  }

  /**
   * Create a NEW artifact (version 1) for a session and return it. Always mints
   * a distinct uuid — duplicate titles are permitted. Emits 'artifact:reveal'
   * so the UI brings the new artifact forward.
   *
   * `id` lets a caller supply a pre-minted uuid for the artifact. That exists so
   * side files keyed by artifact id (attachments) can be written BEFORE the
   * artifact, letting version 1 hold the real content instead of being seeded
   * empty and immediately updated.
   */
  create(
    sessionId: string, title: string, kind: ArtifactKind, content: string,
    source?: ArtifactSource, id?: string, intent: ArtifactIntent = 'normal',
  ): Artifact {
    const ts = this.now();
    const artifact: Artifact = {
      id: id ?? randomUUID(),
      sessionId,
      title,
      kind,
      versions: [{ version: 1, content, createdAt: ts }],
      createdAt: ts,
      updatedAt: ts,
      ...(source ? { source } : {}),
      intent,
    };
    if (!this.artifacts.has(sessionId)) this.artifacts.set(sessionId, []);
    this.artifacts.get(sessionId)!.push(artifact);
    this.markChanged(sessionId, [artifact.id]);
    this.emit('artifact:created', sessionId, artifact.id);
    this.emitReveal(sessionId, artifact.id);
    logger.info(`[ArtifactManager] Created artifact "${title}" for session ${sessionId}`);
    return artifact;
  }

  /**
   * Append a new version to an existing artifact. Returns it, or null if
   * unknown. Emits 'artifact:reveal' so the UI brings it forward.
   */
  update(artifactId: string, content: string, intent?: ArtifactIntent): Artifact | null {
    const found = this.find(artifactId);
    if (!found) return null;
    const { sessionId, artifact } = found;
    this.appendVersion(artifact, content);
    if (intent !== undefined) artifact.intent = intent;
    this.markChanged(sessionId, [artifact.id]);
    this.emitReveal(sessionId, artifact.id);
    return artifact;
  }

  /**
   * Autosave the user's in-progress edit. A draft is not content anyone was
   * told about, so this is a quiet change: no version, no reveal, `updatedAt`
   * untouched, and 'artifact:changed' carries NO artifact ids — listeners that
   * key off the ids (the phone's "artifact changed" notice) stay unarmed while
   * the renderer still refreshes.
   */
  setDraft(artifactId: string, content: string): boolean {
    const found = this.find(artifactId);
    if (!found) return false;
    found.artifact.draft = { content, updatedAt: this.now() };
    this.markChanged(found.sessionId, [], { persistIds: [artifactId], draftOnly: true });
    return true;
  }

  /** Throw the in-progress edit away. True when the artifact exists. */
  discardDraft(artifactId: string): boolean {
    const found = this.find(artifactId);
    if (!found) return false;
    if (found.artifact.draft) {
      delete found.artifact.draft;
      this.markChanged(found.sessionId, [], { persistIds: [artifactId], draftOnly: true });
    }
    return true;
  }

  /**
   * The user saving their edit: append `content` as the next version and spend
   * the draft it came from. Unlike `update()` — which other writers use and
   * which must leave a draft the user is still typing alone.
   */
  commitDraft(artifactId: string, content: string): Artifact | null {
    const found = this.find(artifactId);
    if (!found) return null;
    this.appendVersion(found.artifact, content);
    delete found.artifact.draft;
    this.markChanged(found.sessionId, [artifactId]);
    this.emitReveal(found.sessionId, artifactId);
    return found.artifact;
  }

  /** Change metadata without creating a new content version. */
  setIntent(artifactId: string, intent: ArtifactIntent): boolean {
    for (const [sessionId, artifacts] of this.artifacts) {
      const artifact = artifacts.find(a => a.id === artifactId);
      if (!artifact) continue;
      if ((artifact.intent ?? 'normal') === intent) return true;
      artifact.intent = intent;
      artifact.updatedAt = this.now();
      this.markChanged(sessionId, [artifactId]);
      return true;
    }
    return false;
  }

  /** Latest content for every manifesto artifact, in stable creation order. */
  getManifestosForSession(sessionId: string): ManifestoSnapshot[] {
    const snapshots: ManifestoSnapshot[] = [];
    for (const artifact of this.artifacts.get(sessionId) ?? []) {
      if ((artifact.intent ?? 'normal') !== 'manifesto') continue;
      const latest = artifact.versions[artifact.versions.length - 1];
      // A body that cannot be read right now is left out, not injected as an
      // empty manifesto under its title; it comes back once it can be read.
      if (isBodyUnreadable(latest)) continue;
      snapshots.push({ id: artifact.id, title: artifact.title, content: latest.content, version: latest.version });
    }
    return snapshots;
  }

  /**
   * Bring an existing artifact forward in the UI without mutating it. Emits
   * 'artifact:reveal' and returns true; false if the id is unknown. Backs the
   * MCP `artifact_show(id)` tool.
   */
  reveal(artifactId: string): boolean {
    for (const [sessionId, artifacts] of this.artifacts) {
      if (artifacts.some(a => a.id === artifactId)) {
        this.emitReveal(sessionId, artifactId);
        return true;
      }
    }
    return false;
  }

  /** Get a single artifact by id. */
  get(artifactId: string): Artifact | null {
    for (const artifacts of this.artifacts.values()) {
      const found = artifacts.find(a => a.id === artifactId);
      if (found) return found;
    }
    return null;
  }

  /** All artifacts for a session (copies), newest updatedAt first. */
  getForSession(sessionId: string): Artifact[] {
    return [...(this.artifacts.get(sessionId) ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Number of artifacts owned by a session. */
  count(sessionId: string): number {
    return this.artifacts.get(sessionId)?.length ?? 0;
  }

  /** Delete a single artifact by id. Returns true if found and removed. */
  delete(artifactId: string): boolean {
    for (const [sessionId, artifacts] of this.artifacts) {
      const idx = artifacts.findIndex(a => a.id === artifactId);
      if (idx >= 0) {
        artifacts.splice(idx, 1);
        if (artifacts.length === 0) this.artifacts.delete(sessionId);
        this.markChanged(sessionId, [artifactId]);
        this.onDelete?.(artifactId);
        logger.info(`[ArtifactManager] Deleted artifact ${artifactId}`);
        return true;
      }
    }
    return false;
  }

  /**
   * Keep only a session's newest `keep` artifacts of one kind, deleting older
   * ones through `delete()` so attachments and persistence follow suit.
   */
  pruneKind(sessionId: string, kind: ArtifactKind, keep: number): void {
    const stale = (this.artifacts.get(sessionId) ?? [])
      .filter(a => a.kind === kind)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(keep);
    for (const artifact of stale) this.delete(artifact.id);
  }

  /**
   * Rename an artifact. Returns true if found and renamed.
   */
  rename(artifactId: string, newTitle: string): boolean {
    for (const [sessionId, artifacts] of this.artifacts) {
      const artifact = artifacts.find(a => a.id === artifactId);
      if (artifact) {
        artifact.title = newTitle;
        artifact.updatedAt = this.now();
        this.markChanged(sessionId, [artifact.id]);
        return true;
      }
    }
    return false;
  }

  /** Remove every artifact owned by a session. */
  deleteAllForSession(sessionId: string, reportFailure = false): void {
    const artifacts = this.artifacts.get(sessionId);
    if (artifacts) {
      this.artifacts.delete(sessionId);
      for (const artifact of artifacts) this.onDelete?.(artifact.id);
      this.markChanged(sessionId, artifacts.map(a => a.id), { reportFailure });
      logger.info(`[ArtifactManager] Deleted all artifacts for session ${sessionId}`);
    }
  }

  /** Alias for deleteAllForSession, kept for call-site clarity on session close. */
  clearSession(sessionId: string, reportFailure = false): void {
    this.deleteAllForSession(sessionId, reportFailure);
  }

  /**
   * Copy every artifact of `fromSessionId` to `toSessionId` under fresh ids, so
   * a session continued elsewhere (switch CLI, clone) keeps its reports while
   * the source keeps its own. Content can embed the artifact's attachment path,
   * which is keyed by artifact id — that id is swapped so the copy points at its
   * own attachments. Returns the old→new id pairs for side stores to follow.
   */
  copySession(fromSessionId: string, toSessionId: string): Array<{ from: string; to: string }> {
    const sources = this.artifacts.get(fromSessionId) ?? [];
    if (sources.length === 0) return [];
    // A body that cannot be read comes back empty; copying that would persist a
    // blank as the copy's real content. Refuse the whole copy instead.
    for (const source of sources) {
      const bad = source.versions.find(isBodyUnreadable);
      if (bad) throw new Error(`Cannot copy artifact "${source.title}": version ${bad.version} cannot be read from disk`);
    }
    const copies = sources.map((source): Artifact => {
      const id = randomUUID();
      return {
        ...source,
        id,
        sessionId: toSessionId,
        versions: source.versions.map(v => ({ ...v, content: v.content.replaceAll(source.id, id) })),
      };
    });
    if (!this.artifacts.has(toSessionId)) this.artifacts.set(toSessionId, []);
    this.artifacts.get(toSessionId)!.push(...copies);
    this.markChanged(toSessionId, copies.map(c => c.id));
    logger.info(`[ArtifactManager] Copied ${copies.length} artifact(s) from session ${fromSessionId} to ${toSessionId}`);
    return sources.map((source, i) => ({ from: source.id, to: copies[i].id }));
  }

  /** Export all artifacts for persistence (sessions with 0 artifacts omitted). */
  exportAll(): Record<string, Artifact[]> {
    const result: Record<string, Artifact[]> = {};
    for (const [sessionId, artifacts] of this.artifacts) {
      if (artifacts.length > 0) result[sessionId] = [...artifacts];
    }
    return result;
  }

  /** Write anything the persist sink has pending and wait for it to land (app quit). */
  async flushPersist(): Promise<void> {
    await this.lifecycle?.drain();
  }

  /**
   * Ids of artifacts the store holds on disk but could not load. They are not
   * gone, so what belongs to them (attachments) is not an orphan.
   */
  unloadedArtifactIds(): string[] {
    return this.lifecycle?.unloadedArtifactIds?.() ?? [];
  }

  /** Write anything pending now, blocking, and write through from then on (the profile runtime is going away). */
  dispose(): void {
    this.lifecycle?.close();
  }

  /** Import persisted artifacts (called on startup); malformed entries dropped. */
  importAll(data: Record<string, Artifact[]>): void {
    this.artifacts.clear();
    for (const [sessionId, artifacts] of Object.entries(data)) {
      if (Array.isArray(artifacts) && artifacts.length > 0) {
        this.artifacts.set(sessionId, artifacts.map(artifact => ({ ...artifact, intent: artifact.intent ?? 'normal' })));
      }
    }
    logger.info(`[ArtifactManager] Imported artifacts for ${Object.keys(data).length} session(s)`);
  }

  private find(artifactId: string): { sessionId: string; artifact: Artifact } | null {
    for (const [sessionId, artifacts] of this.artifacts) {
      const artifact = artifacts.find(a => a.id === artifactId);
      if (artifact) return { sessionId, artifact };
    }
    return null;
  }

  /** Append the next version and advance updatedAt. Mutates the artifact in place. */
  private appendVersion(artifact: Artifact, content: string): void {
    const ts = this.now();
    const version = artifact.versions[artifact.versions.length - 1].version + 1;
    artifact.versions.push({ version, content, createdAt: ts });
    artifact.updatedAt = ts;
  }

  private emitReveal(sessionId: string, artifactId: string): void {
    this.emit('artifact:reveal', sessionId, artifactId);
  }

  /**
   * `artifactIds` is what listeners are told changed; `persistIds` is what
   * storage must rewrite. They differ for a draft, which is a quiet change to
   * listeners (no ids) but still real data the sink must save.
   */
  private markChanged(
    sessionId: string,
    artifactIds: string[],
    options: { reportFailure?: boolean; persistIds?: string[]; draftOnly?: boolean } = {},
  ): void {
    const { reportFailure = false, persistIds = artifactIds, draftOnly = false } = options;
    const saved = this.persist?.(this.exportAll(), {
      sessionId,
      ids: persistIds,
      ...(reportFailure ? { durable: true } : {}),
      ...(draftOnly ? { draftOnly: true } : {}),
    });
    if (reportFailure && saved === false) throw new Error('Failed to persist cleared session artifacts');
    this.emit('artifact:changed', sessionId, artifactIds);
  }
}
