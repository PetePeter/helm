import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { MemoryGraph, deleteMemoryAndReroute, validateGraphDepth } from './memory-graph.js';
import { MemoryPersistence } from './memory-persistence.js';
import type { MemoryDiagnostic } from './memory-persistence.js';
import { MemoryAttachmentManager } from './memory-attachment-manager.js';
import { rankMemories, type RankedMemory } from './memory-search.js';
import { isGeneralMemoryCandidate, withLiveAnswers, writeNote, type NoteInput, type NoteWriter } from './memory-kind-policy.js';
import { isSettledGuess } from './closed-plan-notes.js';
import { applyWrong, shouldAsk } from './unchecked-notes.js';
import { guessFilter, mustGuessFirst } from './plan-notes/independent-start.js';
import { canDispute, isCorrection, isDisputedPair, markDisputed, settleDisputes, tidyDisputes } from './memory-disputes.js';
import {
  cloneMemoryRecord,
  cloneMemoryState,
  readKind,
  toMemorySummary,
  toNoteDetails,
  type MemoryAttachment,
  type MemoryAttachmentInput,
  type MemoryEdgeType,
  type MemorySearchHit,
  type MemoryForest,
  type MemoryListOptions,
  type MemoryRecord,
  type MemorySearchOptions,
  type MemorySortField,
  type MemorySearchResult,
  type MemoryState,
  type MemoryTraversal,
  isMemoryEdgeType,
  validateMemoryState,
} from '../types/memory.js';

export interface MemoryManagerOptions {
  persistence?: MemoryPersistence;
  attachmentManager?: MemoryAttachmentManager;
  persist?: (state: MemoryState) => void;
  now?: () => number;
  idFactory?: () => string;
  /**
   * Ownership is DERIVED, never accepted from the caller: a session may only
   * ever write into the project it is running in.
   */
  resolveSessionProject?: (sessionId: string) => string | null;
  resolveSessionPlan?: (sessionId: string) => string | null;
  /** Guesses of a closed plan are left out of recall (see closed-plan-notes.ts). Absent = no plan ever closes. */
  isPlanClosed?: (planId: string) => boolean;
  /**
   * Sessions that may READ every project's memories (the operator). Writing
   * is untouched: `owns` stays project-fenced, so reading is never owning.
   */
  canReadAll?: (sessionId: string) => boolean;
  /**
   * Whether a project's memories may be found by sessions in OTHER projects
   * (search, get, link targets; never list, edit or delete). Absent means no
   * project is shared, which keeps the original fence.
   */
  isProjectShared?: (projectId: string) => boolean;
  /** The sessions on a plan; without it no guess is ever held back. */
  membersOfPlan?: (planId: string) => readonly string[];
  /** Hashes of project files as a session has them, kept with a check. Must not throw. */
  hashFiles?: (sessionId: string, files: readonly string[]) => Record<string, string>;
}

/** On a `memory:changed` event: the session that made the change and every note it changed. Absent for the user's own edits. */
export interface MemoryWrite {
  sessionId: string;
  noteIds: string[];
}

/** A session's own project outranks another's on an equal match. */
const OWN_PROJECT_BOOST = 2;

export interface CreateMemoryInput extends NoteInput {
  tldr: string;
  content: string;
  /** First-party flags (see MemoryRecord). */
  agentRun?: boolean;
  summary?: boolean;
}

export interface UpdateMemoryInput extends NoteInput {
  tldr?: string;
  content?: string;
  /** Why an unchecked note is wrong; empty puts it back. Goes alone: it says nothing new about the text. */
  wrong?: string;
}

/** Where a note of the user goes, and the request that asked for it. */
export interface UserNotePlace {
  planId: string;
  projectId: string | null;
  requestId?: string;
}

export class MemoryManager extends EventEmitter {
  private state: MemoryState;
  private readonly persistSink?: (state: MemoryState) => void;
  private readonly persistence?: MemoryPersistence;
  private readonly attachmentManager?: MemoryAttachmentManager;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly resolveSessionProject?: (sessionId: string) => string | null;
  private readonly resolveSessionPlan?: (sessionId: string) => string | null;
  private readonly isPlanClosed?: (planId: string) => boolean;
  private readonly canReadAll?: (sessionId: string) => boolean;
  private readonly isProjectShared?: (projectId: string) => boolean;
  private readonly membersOfPlan?: (planId: string) => readonly string[];
  private readonly hashFiles?: MemoryManagerOptions['hashFiles'];
  private persistenceDiagnostic?: MemoryDiagnostic;

  constructor(options: MemoryManagerOptions = {}) {
    super();
    this.resolveSessionProject = options.resolveSessionProject;
    this.resolveSessionPlan = options.resolveSessionPlan;
    this.isPlanClosed = options.isPlanClosed;
    this.canReadAll = options.canReadAll;
    this.isProjectShared = options.isProjectShared;
    this.membersOfPlan = options.membersOfPlan;
    this.hashFiles = options.hashFiles;
    this.persistence = options.persistence;
    this.attachmentManager = options.attachmentManager;
    this.persistSink = options.persist ?? (options.persistence ? (state) => options.persistence!.save(state) : undefined);
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    const loaded = options.persistence?.load();
    this.persistenceDiagnostic = loaded?.diagnostic;
    this.state = cloneMemoryState(loaded?.state ?? { records: [], edges: [] });
    tidyDisputes(this.state);
    validateMemoryState(this.state);
    if (loaded && !loaded.diagnostic && (loaded.version ?? 1) < 2) this.backfillProjects();
    if (this.attachmentManager && !loaded?.diagnostic) {
      this.attachmentManager.reconcile(this.state);
      this.attachmentManager.repairOrphans(new Set(this.state.records.map((record) => record.id)));
    }
  }

  /**
   * v1 → v2 upgrade: adopt each memory into its writing session's project,
   * where that session still resolves. Without it, everything written before
   * the upgrade would still be purged with its session — precisely what
   * project scope exists to stop. Memories whose session is already gone stay
   * unscoped; inventing a project for them would be a guess.
   */
  private backfillProjects(): void {
    if (!this.resolveSessionProject) return;
    let changed = false;
    for (const record of this.state.records) {
      if (record.projectId !== undefined || record.sessionId === undefined) continue;
      const projectId = this.resolveSessionProject(record.sessionId);
      if (projectId) {
        record.projectId = projectId;
        changed = true;
      }
    }
    // Best effort: a store too unhealthy to write to must still be readable.
    if (changed) try { this.persistSink?.(cloneMemoryState(this.state)); } catch { /* ignored */ }
  }

  /**
   * What a session may see: its own memories, plus every memory belonging to
   * the project it is running in. A project-less session keeps the original
   * session-private behaviour exactly.
   */
  private isVisible(record: MemoryRecord, sessionId: string, projectId: string | null): boolean {
    if (record.sessionId === sessionId) return true;
    return projectId !== null && record.projectId === projectId;
  }

  /** What every read starts from. Writes use `state`, so what is stored never changes by being read. */
  private readRecords(): MemoryRecord[] {
    return withLiveAnswers(this.state.records);
  }

  private candidateRecords(includeDormant: boolean): MemoryRecord[] {
    const records = this.readRecords();
    return includeDormant ? records : records.filter((record) => record.dormantSince === undefined);
  }

  /** Not a guess whose plan has closed, and not marked wrong. Asking for one by id does not come through here. */
  private inRecall = (record: MemoryRecord): boolean => !record.wrong && !isSettledGuess(record, this.isPlanClosed);

  private scopedRecords(sessionId: string, includeDormant = false): MemoryRecord[] {
    const projectId = this.resolveSessionProject?.(sessionId) ?? null;
    return this.candidateRecords(includeDormant)
      .filter((record) => this.isVisible(record, sessionId, projectId));
  }

  /** What a session may READ: its own scope, or everything for a read-all session. */
  private readableRecords(sessionId: string, includeDormant = false): MemoryRecord[] {
    if (!this.canReadAll?.(sessionId)) return this.scopedRecords(sessionId, includeDormant);
    return this.candidateRecords(includeDormant);
  }

  /**
   * What a session may FIND: what it may read, plus every memory in another
   * project that shares. Findable is not ownable: `owns` is untouched.
   */
  private findableRecords(sessionId: string, includeDormant = false): MemoryRecord[] {
    const readable = this.readableRecords(sessionId, includeDormant);
    const shared = this.isProjectShared;
    if (!shared) return readable;
    const readableIds = new Set(readable.map((record) => record.id));
    return [...readable, ...this.candidateRecords(includeDormant).filter((record) =>
      !readableIds.has(record.id)
      && record.projectId !== undefined && shared(record.projectId))];
  }

  /**
   * Which guesses to hold back from a session. Every read shows everything
   * unless it asks for this, so nothing internal can lose a note through it.
   */
  private heldBack(sessionId: string, hideGuesses: boolean | undefined): (record: MemoryRecord) => boolean {
    if (!hideGuesses || !this.membersOfPlan) return () => false;
    return guessFilter(this.state.records, this.membersOfPlan, sessionId);
  }

  isHeldBack(sessionId: string, id: string): boolean {
    const record = this.state.records.find((item) => item.id === id);
    return record !== undefined && this.heldBack(sessionId, true)(record);
  }

  /** Whether a session on a shared plan still owes its own first guess. */
  mustGuessFirst(sessionId: string, planId: string): boolean {
    return mustGuessFirst(this.state.records, this.membersOfPlan?.(planId) ?? [], sessionId, planId);
  }

  /**
   * Change the pool fields of some notes in one save. Not an edit: `updatedAt`
   * stays, so taking a note does not make somebody's pending update fail.
   */
  changePool(ids: readonly string[], change: (record: MemoryRecord, state: MemoryState) => void, sessionId?: string): void {
    this.mutate((candidate) => {
      for (const record of candidate.records) if (ids.includes(record.id)) change(record, candidate);
      return { type: 'pool', ids: [...ids], ...writtenBy(sessionId, [...ids]) };
    });
  }

  /** Whether the caller's project owns neither the record nor its session. */
  private foreignTo(sessionId: string): (record: MemoryRecord) => boolean {
    const ownProject = this.resolveSessionProject?.(sessionId) ?? null;
    return (record) => record.sessionId !== sessionId && (ownProject === null || record.projectId !== ownProject);
  }

  /** Whether a session may operate on a record at all — dormancy is no bar. */
  private owns(sessionId: string, id: string): boolean {
    return this.scopedRecords(sessionId, true).some((record) => record.id === id);
  }

  /**
   * Forget, or remember again. Deliberately not an update: it must not advance
   * `updatedAt`, or hiding a memory would make it look like the freshest thing
   * in the store.
   */
  setDormant(id: string, dormant: boolean): boolean {
    const current = this.state.records.find((record) => record.id === id);
    if (!current) return false;
    if ((current.dormantSince !== undefined) === dormant) return true;
    const timestamp = this.now();
    this.mutate((candidate) => {
      const record = candidate.records.find((item) => item.id === id)!;
      if (dormant) {
        record.dormantSince = timestamp;
        delete record.taken;
      } else delete record.dormantSince;
      return { type: 'dormant', id, dormant, ...(current.sessionId ? { sessionId: current.sessionId } : {}) };
    });
    return true;
  }

  setDormantForSession(sessionId: string, id: string, dormant: boolean): boolean {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, id)) return false;
    return this.setDormant(id, dormant);
  }

  create(input: CreateMemoryInput): MemoryRecord {
    return this.createRecord(undefined, input);
  }

  createForSession(sessionId: string, input: CreateMemoryInput): MemoryRecord {
    assertSessionId(sessionId);
    return this.createRecord(sessionId, input);
  }

  /** A note the user writes on a plan: it has a place, but no session as its author. */
  createForUser(input: CreateMemoryInput, place: UserNotePlace): MemoryRecord {
    return this.createRecord(undefined, input, place);
  }

  private createRecord(
    sessionId: string | undefined,
    input: CreateMemoryInput,
    place?: UserNotePlace,
  ): MemoryRecord {
    // Provenance is resolved here and nowhere else. It cannot be reconstructed
    // later — a plan's sessionId is overwritten by whoever claims it next.
    const projectId = sessionId ? this.resolveSessionProject?.(sessionId) ?? null : place?.projectId ?? null;
    const planId = sessionId ? this.resolveSessionPlan?.(sessionId) ?? null : place?.planId ?? null;
    const timestamp = this.now();
    const record = writeNote({
      id: this.idFactory(),
      ...(sessionId ? { sessionId } : {}),
      tldr: input.tldr,
      content: input.content,
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(projectId ? { projectId } : {}),
      ...(planId ? { planId } : {}),
      ...(place?.requestId ? { userRequestId: place.requestId } : {}),
      ...(input.agentRun ? { agentRun: true } : {}),
      ...(input.summary ? { summary: true } : {}),
      attachments: [],
    }, input, this.writer(timestamp, sessionId, planId));
    this.mutate((candidate) => {
      candidate.records.push(record);
      return { type: 'create', id: record.id, ...(sessionId ? { sessionId } : {}), ...writtenBy(sessionId, [record.id]) };
    });
    return cloneMemoryRecord(record);
  }

  private writer(at: number, sessionId: string | undefined, planId: string | null): NoteWriter {
    const hashFiles = this.hashFiles;
    return { at, sessionId, planId, ...(sessionId && hashFiles ? { hashFiles: (files) => hashFiles(sessionId, files) } : {}) };
  }

  /** `sessionId` is who is writing: verifying a note is stamped with it and its plan. */
  update(id: string, updates: UpdateMemoryInput, expectedUpdatedAt?: number, sessionId?: string): MemoryRecord | null {
    const current = this.state.records.find((record) => record.id === id);
    if (!current) return null;
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      throw new Error(`Memory ${id} was updated concurrently. Expected updatedAt=${expectedUpdatedAt}, current updatedAt=${current.updatedAt}. Re-read it before updating.`);
    }
    if (updates.wrong !== undefined) {
      if (Object.keys(updates).length > 1) throw new Error('Pass wrong on its own. To correct the note, pass the new text and a kind instead.');
      return this.setWrong(id, updates.wrong, sessionId);
    }
    const timestamp = this.now();
    const planId = sessionId ? this.resolveSessionPlan?.(sessionId) ?? null : null;
    const next = writeNote(cloneMemoryRecord(current), updates, this.writer(timestamp, sessionId, planId));
    next.updatedAt = timestamp;
    this.mutate((candidate) => {
      const index = candidate.records.findIndex((record) => record.id === id);
      candidate.records[index] = next;
      const corrected = isCorrection(current, next);
      if (corrected) settleDisputes(candidate, id);
      return {
        type: 'update', id, ...(current.sessionId ? { sessionId: current.sessionId } : {}),
        ...writtenBy(sessionId, [id, ...(corrected ? current.disputedWith ?? [] : [])]),
      };
    });
    return this.getRecord(id);
  }

  /**
   * Mark an unchecked note wrong, or with an empty reason put it back. Like
   * dormancy not an edit: `updatedAt` stays. Without a session it is the user.
   */
  setWrong(id: string, reason: string, sessionId?: string): MemoryRecord | null {
    const current = this.state.records.find((record) => record.id === id);
    if (!current) return null;
    if (!current.wrong && !reason.trim()) return this.getRecord(id);
    const writer = { at: this.now(), sessionId, planId: sessionId ? this.resolveSessionPlan?.(sessionId) ?? null : null };
    this.mutate((candidate) => {
      applyWrong(candidate.records.find((record) => record.id === id)!, reason, writer);
      return { type: 'wrong', id, ...writtenBy(sessionId, [id]) };
    });
    return this.getRecord(id);
  }

  /** The user puts a wrong note back from the window of a session that may change it. */
  putBackForSession(sessionId: string, id: string): boolean {
    assertSessionId(sessionId);
    return this.owns(sessionId, id) && this.setWrong(id, '') !== null;
  }

  /** Whether reading this note now should come with the question to settle it. */
  shouldAskToSettle(sessionId: string, id: string): boolean {
    const record = this.state.records.find((item) => item.id === id);
    return record !== undefined && this.owns(sessionId, id) && shouldAsk(record, sessionId);
  }

  updateForSession(sessionId: string, id: string, updates: UpdateMemoryInput, expectedUpdatedAt?: number): MemoryRecord | null {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, id)) return null;
    return this.update(id, updates, expectedUpdatedAt, sessionId);
  }

  getRecordForSession(sessionId: string, id: string, options: MemoryListOptions = {}): MemoryRecord | null {
    assertSessionId(sessionId);
    const record = this.findableRecords(sessionId, options.includeDormant).find((item) => item.id === id);
    if (!record) return null;
    this.stampAccess([record.id], options.byUser ? undefined : sessionId);
    return this.getRecord(id);
  }

  listRecordsForSession(sessionId: string, options: MemoryListOptions = {}): MemoryRecord[] {
    assertSessionId(sessionId);
    const heldBack = this.heldBack(sessionId, options.hideGuesses);
    // Asking for a plan's notes asks for its guesses too, closed or not, but not for wrong notes.
    const inScope = (record: MemoryRecord) => options.includeSettled === true
      || (options.planId !== undefined ? !record.wrong : this.inRecall(record));
    const records = this.readableRecords(sessionId, options.includeDormant)
      .filter((record) => matchesFilter(record, options) && inScope(record) && !heldBack(record))
      .map(cloneMemoryRecord);
    return options.sortBy ? sortRecords(records, options.sortBy, options.order ?? 'desc') : records;
  }

  /**
   * A session reads one memory: the read is recorded, and wakes it if it was
   * set aside. Only the memory asked for counts as read, not its neighbours.
   */
  readForSession(sessionId: string, id: string, graphDepth = 0, hideGuesses = false): MemoryTraversal | null {
    assertSessionId(sessionId);
    validateGraphDepth(graphDepth);
    const current = this.findableRecords(sessionId, true).find((record) => record.id === id);
    if (!current) return null;
    const stamped = this.stampAccess([id], sessionId);
    if (stamped && current.dormantSince !== undefined) {
      this.emit('memory:changed', { type: 'dormant', id, dormant: false, ...(current.sessionId ? { sessionId: current.sessionId } : {}) });
    }
    return this.traverseForSession(sessionId, id, graphDepth, true, hideGuesses);
  }

  getForSession(sessionId: string, rootId: string, graphDepth = 0, hideGuesses = false): MemoryTraversal | null {
    assertSessionId(sessionId);
    return this.traverseForSession(sessionId, rootId, graphDepth, false, hideGuesses);
  }

  /**
   * `recall` is a session reading: it may start from a memory that is set aside, and guesses of
   * closed plans and wrong notes stay missing. A graph or export shows those. Dormant neighbours stay missing in both.
   */
  private traverseForSession(sessionId: string, rootId: string, graphDepth: number, recall: boolean, hideGuesses: boolean): MemoryTraversal | null {
    const heldBack = this.heldBack(sessionId, hideGuesses);
    const heldIds = new Set(this.state.records.filter(heldBack).map((record) => record.id));
    const scopedRecords = this.findableRecords(sessionId, recall)
      .filter((record) => !heldIds.has(record.id) && (record.id === rootId
        || (record.dormantSince === undefined && (!recall || this.inRecall(record)))));
    if (!scopedRecords.some((record) => record.id === rootId)) return null;
    const allowedIds = new Set(scopedRecords.map((record) => record.id));
    return new MemoryGraph({
      records: scopedRecords,
      // An owned source may point at a missing or foreign target. The graph
      // intentionally keeps that edge so the renderer can show a missing
      // marker without ever receiving the foreign record.
      // A guess that is held back is not missing, so its edge is left out.
      edges: this.state.edges.filter((edge) => allowedIds.has(edge.fromId) && !heldIds.has(edge.toId)),
    }).traverse(rootId, graphDepth);
  }

  /**
   * The session's whole graph, for canvas rendering.
   *
   * Unlike `getForSession`, dangling edges are dropped rather than kept as
   * `missing` markers: the forest has no node to anchor the far end of such an
   * edge to, so drawing it would produce a line to nowhere.
   */
  forestForSession(sessionId: string, options: MemoryListOptions = {}): MemoryForest {
    assertSessionId(sessionId);
    const heldBack = this.heldBack(sessionId, options.hideGuesses);
    const scoped = this.readableRecords(sessionId, options.includeDormant)
      .filter((record) => matchesFilter(record, options) && !heldBack(record));
    const ownedIds = new Set(scoped.map((record) => record.id));
    return {
      records: scoped.map(toMemorySummary),
      edges: this.state.edges
        .filter((edge) => ownedIds.has(edge.fromId) && ownedIds.has(edge.toId))
        .map((edge) => ({ ...edge })),
    };
  }

  searchForSession(sessionId: string, query: string, options: MemorySearchOptions = {}): MemorySearchResult {
    assertSessionId(sessionId);
    const heldBack = this.heldBack(sessionId, options.hideGuesses);
    const scopedRecords = this.findableRecords(sessionId, options.includeDormant)
      .filter((record) => matchesFilter(record, options)
        && (options.includeSettled === true || this.inRecall(record)) && !heldBack(record));
    const regexMode = options.regex === true;
    const isForeign = this.foreignTo(sessionId);
    const ranked = regexMode
      ? regexMatches(scopedRecords, compileRegex(query))
      : rankMemories(scopedRecords, query, { boost: (record) => (isForeign(record) ? 1 : OWN_PROJECT_BOOST) });
    return toSearchResult(query, regexMode, ranked, scopedRecords, isForeign, options.limit);
  }

  /**
   * The memories closest to one the session just wrote, so it can link them:
   * the graph only grows if writing a memory surfaces its neighbours.
   * Already-linked memories are left out; they need no prompt.
   */
  similarForSession(sessionId: string, id: string, limit: number, hideGuesses = false): MemorySearchHit[] {
    assertSessionId(sessionId);
    const record = this.findableRecords(sessionId, true).find((item) => item.id === id);
    if (!record || !isGeneralMemoryCandidate(record)) return [];
    const linked = new Set(this.state.edges
      .filter((edge) => edge.fromId === id || edge.toId === id)
      .flatMap((edge) => [edge.fromId, edge.toId]));
    const heldBack = this.heldBack(sessionId, hideGuesses);
    const candidates = this.findableRecords(sessionId)
      .filter((item) => isGeneralMemoryCandidate(item) && this.inRecall(item) && !heldBack(item)
        && item.id !== id && !linked.has(item.id));
    const byId = new Map(candidates.map((item) => [item.id, item]));
    const isForeign = this.foreignTo(sessionId);
    return rankMemories(candidates, `${record.tldr} ${record.content}`, { loose: false })
      .slice(0, limit)
      .map((hit) => toSearchHit(hit, byId.get(hit.id)!, isForeign));
  }

  delete(id: string): boolean {
    const current = this.state.records.find((record) => record.id === id);
    if (!current) return false;
    const transaction = this.attachmentManager?.stageDeleteForMemory(id);
    try {
      transaction?.commitMetadata();
      this.mutate((candidate) => {
        const rerouted = deleteMemoryAndReroute(candidate, id);
        candidate.records = rerouted.records;
        candidate.edges = rerouted.edges;
        return { type: 'delete', id, ...(current.sessionId ? { sessionId: current.sessionId } : {}) };
      });
      transaction?.finalize();
    } catch (error) {
      if (transaction) this.rollbackAttachmentTransaction(transaction, error);
      throw error;
    }
    return true;
  }

  deleteForSession(sessionId: string, id: string): boolean {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, id)) return false;
    const visibleIds = new Set(this.scopedRecords(sessionId, true).map((record) => record.id));
    const transaction = this.attachmentManager?.stageDeleteForMemory(id);
    try {
      transaction?.commitMetadata();
      this.mutate((candidate) => {
        const ownedIds = visibleIds;
        const incoming = candidate.edges
          .filter((edge) => edge.toId === id && ownedIds.has(edge.fromId))
          .map((edge) => edge.fromId);
        const outgoing = candidate.edges
          .filter((edge) => edge.fromId === id && ownedIds.has(edge.toId))
          .map((edge) => edge.toId);
        candidate.records = candidate.records.filter((record) => record.id !== id);
        candidate.edges = candidate.edges.filter((edge) => edge.fromId !== id && edge.toId !== id);
        const existingKeys = new Set(candidate.edges.map((edge) => `${edge.fromId}\u0000${edge.toId}`));
        for (const fromId of incoming) {
          for (const toId of outgoing) {
            const key = `${fromId}\u0000${toId}`;
            if (fromId !== toId && !existingKeys.has(key)) {
              candidate.edges.push({ fromId, toId });
              existingKeys.add(key);
            }
          }
        }
        return { type: 'delete', id, sessionId };
      });
      transaction?.finalize();
    } catch (error) {
      if (transaction) this.rollbackAttachmentTransaction(transaction, error);
      throw error;
    }
    return true;
  }

  /** The source must be owned; the target need only be findable. A cross-project link is how projects share. */
  linkForSession(sessionId: string, fromId: string, toId: string, type?: MemoryEdgeType): boolean {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, fromId)) return false;
    if (!this.findableRecords(sessionId, true).some((record) => record.id === toId)) return false;
    return this.link(fromId, toId, sessionId, type);
  }

  unlinkForSession(sessionId: string, fromId: string, toId: string): boolean {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, fromId)) return false;
    if (!this.state.edges.some((edge) => edge.fromId === fromId && edge.toId === toId)) return false;
    return this.unlink(fromId, toId, sessionId);
  }

  addAttachmentForSession(sessionId: string, memoryId: string, input: MemoryAttachmentInput): MemoryAttachment {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, memoryId)) throw new Error(`Memory not found: ${memoryId}`);
    return this.addAttachment(memoryId, input);
  }

  deleteAttachmentForSession(sessionId: string, memoryId: string, attachmentId: string): boolean {
    assertSessionId(sessionId);
    if (!this.owns(sessionId, memoryId)) return false;
    return this.deleteAttachment(memoryId, attachmentId);
  }

  /**
   * Drop a dead session's memories — except the project-scoped ones, which are
   * knowledge about the project rather than about the terminal that learned it.
   */
  purgeSession(sessionId: string): number {
    assertSessionId(sessionId);
    const ownedIds = new Set(this.state.records
      .filter((record) => record.sessionId === sessionId && record.projectId === undefined)
      .map((record) => record.id));
    return this.purgeIds(ownedIds, { type: 'session-purge', sessionId, count: ownedIds.size });
  }

  /** Remove every memory belonging to a project, when the project itself goes. */
  purgeProject(projectId: string): number {
    if (typeof projectId !== 'string' || projectId.trim() === '') {
      throw new Error('projectId must be a non-empty string');
    }
    const ownedIds = new Set(this.state.records
      .filter((record) => record.projectId === projectId)
      .map((record) => record.id));
    return this.purgeIds(ownedIds, { type: 'project-purge', projectId, count: ownedIds.size });
  }

  private purgeIds(ownedIds: Set<string>, event: unknown): number {
    if (ownedIds.size === 0) return 0;
    const transaction = this.attachmentManager?.stageDeleteForMemories(ownedIds);
    try {
      transaction?.commitMetadata();
      this.mutate((candidate) => {
        candidate.records = candidate.records.filter((record) => !ownedIds.has(record.id));
        candidate.edges = candidate.edges.filter((edge) => !ownedIds.has(edge.fromId) && !ownedIds.has(edge.toId));
        return event;
      });
      transaction?.finalize();
    } catch (error) {
      if (transaction) this.rollbackAttachmentTransaction(transaction, error);
      throw error;
    }
    return ownedIds.size;
  }

  /** Remove project-less memories whose owning session is no longer recoverable. */
  pruneOrphanedSessions(retainedSessionIds: Set<string>): number {
    const orphanedIds = new Set(this.state.records
      // Project memories are exempt: their owning session being gone is the
      // normal case, not an orphaning.
      .filter((record) => record.sessionId !== undefined && record.projectId === undefined
        && !retainedSessionIds.has(record.sessionId))
      .map((record) => record.id));
    if (orphanedIds.size === 0) return 0;

    const transaction = this.attachmentManager?.stageDeleteForMemories(orphanedIds);
    try {
      transaction?.commitMetadata();
      this.mutate((candidate) => {
        candidate.records = candidate.records.filter((record) => !orphanedIds.has(record.id));
        candidate.edges = candidate.edges.filter((edge) => !orphanedIds.has(edge.fromId) && !orphanedIds.has(edge.toId));
        return { type: 'orphan-session-purge', count: orphanedIds.size };
      });
      transaction?.finalize();
    } catch (error) {
      if (transaction) this.rollbackAttachmentTransaction(transaction, error);
      throw error;
    }
    return orphanedIds.size;
  }

  link(fromId: string, toId: string, sessionId?: string, type?: MemoryEdgeType): boolean {
    if (type !== undefined && !isMemoryEdgeType(type)) throw new Error(`Unknown memory edge type: ${String(type)}`);
    if (!this.state.records.some((record) => record.id === fromId)
      || !this.state.records.some((record) => record.id === toId)) return false;
    const existing = this.state.edges.find((edge) => edge.fromId === fromId && edge.toId === toId);
    const [from, to] = [fromId, toId].map((id) => this.state.records.find((record) => record.id === id));
    const disputes = type === 'contradicts' && canDispute(from, to);
    // The link outlives a settled dispute, so linking the pair again must be able to mark it again.
    if (existing && existing.type === type && (!disputes || isDisputedPair(this.state, fromId, toId))) return true;
    this.mutate((candidate) => {
      // Re-linking retypes: one edge per ordered pair, whatever it says.
      candidate.edges = candidate.edges.filter((edge) => !(edge.fromId === fromId && edge.toId === toId));
      candidate.edges.push({ fromId, toId, ...(type ? { type } : {}) });
      if (disputes) markDisputed(candidate, fromId, toId);
      else if (existing?.type === 'contradicts') settleDisputes(candidate, fromId, toId);
      return { type: 'link', fromId, toId, ...(sessionId ? { sessionId } : {}), ...writtenBy(sessionId, [fromId, toId]) };
    });
    return true;
  }

  unlink(fromId: string, toId: string, sessionId?: string): boolean {
    const removed = this.state.edges.find((edge) => edge.fromId === fromId && edge.toId === toId);
    if (!removed) return false;
    this.mutate((candidate) => {
      if (removed.type === 'contradicts') settleDisputes(candidate, fromId, toId);
      candidate.edges = candidate.edges.filter((edge) => !(edge.fromId === fromId && edge.toId === toId));
      return { type: 'unlink', fromId, toId, ...(sessionId ? { sessionId } : {}), ...writtenBy(sessionId, [fromId, toId]) };
    });
    return true;
  }

  addAttachment(memoryId: string, input: MemoryAttachmentInput): MemoryAttachment {
    if (!this.state.records.some((record) => record.id === memoryId)) throw new Error(`Memory not found: ${memoryId}`);
    if (!this.attachmentManager) throw new Error('Memory attachment storage is not configured');
    const attachment = this.attachmentManager.add(memoryId, input);
    try {
      this.mutate((candidate) => {
        const record = candidate.records.find((item) => item.id === memoryId)!;
        record.attachments.push({ ...attachment });
        return { type: 'attachment-add', id: attachment.id, sessionId: record.sessionId };
      });
    } catch (error) {
      try { this.attachmentManager!.delete(memoryId, attachment.id); } catch { /* best effort compensation */ }
      throw error;
    }
    return { ...attachment };
  }

  deleteAttachment(memoryId: string, attachmentId: string): boolean {
    const record = this.state.records.find((item) => item.id === memoryId);
    if (!record || !record.attachments.some((attachment) => attachment.id === attachmentId)) return false;
    if (!this.attachmentManager) throw new Error('Memory attachment storage is not configured');
    const transaction = this.attachmentManager.stageDelete(memoryId, attachmentId);
    if (!transaction) throw new Error(`Attachment not found: ${attachmentId}`);
    try {
      transaction.commitMetadata();
      this.mutate((candidate) => {
        const next = candidate.records.find((item) => item.id === memoryId)!;
        next.attachments = next.attachments.filter((attachment) => attachment.id !== attachmentId);
        return { type: 'attachment-delete', id: attachmentId, sessionId: record.sessionId };
      });
      transaction.finalize();
    } catch (error) {
      this.rollbackAttachmentTransaction(transaction, error);
      throw error;
    }
    return true;
  }

  get(rootId: string, graphDepth = 0): MemoryTraversal {
    validateGraphDepth(graphDepth);
    return new MemoryGraph({ ...this.state, records: this.readRecords() }).traverse(rootId, graphDepth);
  }

  search(query: string, options: MemorySearchOptions = {}): MemorySearchResult {
    const regexMode = options.regex === true;
    const records = this.readRecords();
    const ranked = regexMode ? regexMatches(records, compileRegex(query)) : rankMemories(records, query);
    return toSearchResult(query, regexMode, ranked, records, () => false, options.limit);
  }

  getRecord(id: string): MemoryRecord | null {
    const record = this.readRecords().find((item) => item.id === id);
    return record ? cloneMemoryRecord(record) : null;
  }

  /**
   * The graph edges, read-only (G5 adjacency). A copy — callers must not be
   * able to mutate the graph through it. Cheap at real store sizes.
   */
  listEdges(): Array<{ fromId: string; toId: string }> {
    return this.state.edges.map((edge) => ({ ...edge }));
  }

  listRecords(): MemoryRecord[] {
    return this.readRecords().map(cloneMemoryRecord);
  }

  /** Every note linked to a plan: created or last verified by it. */
  listPlanRecords(planId: string): MemoryRecord[] {
    return this.readRecords().filter((record) => matchesFilter(record, { planId })).map(cloneMemoryRecord);
  }

  /** The same, but only what this session could also find with a search. */
  listPlanRecordsForSession(sessionId: string, planId: string): MemoryRecord[] {
    assertSessionId(sessionId);
    return this.findableRecords(sessionId, true).filter((record) => matchesFilter(record, { planId })).map(cloneMemoryRecord);
  }

  /** A project's shared knowledge: live ones only. */
  listProjectRecords(projectId: string): MemoryRecord[] {
    return this.readRecords()
      .filter((record) => record.projectId === projectId && record.dormantSince === undefined)
      .map(cloneMemoryRecord);
  }

  exportState(): MemoryState {
    return cloneMemoryState(this.state);
  }

  repairPersistence(): ReturnType<MemoryPersistence['repair']> | null {
    const result = this.persistence?.repair() ?? null;
    if (result?.repaired) this.persistenceDiagnostic = undefined;
    return result;
  }

  /**
   * Record that memories were read or matched.
   *
   * Deliberately not routed through `mutate`: this is bookkeeping, not a
   * content change. It emits no `memory:changed` (the renderer would refresh on
   * every read, and a read during a render would loop), and it never throws —
   * a read must still succeed when the store is too unhealthy to write to.
   * Returns whether the stamp was saved.
   */
  private stampAccess(ids: string[], readerSessionId?: string): boolean {
    if (ids.length === 0 || this.persistenceDiagnostic) return false;
    const targets = new Set(ids);
    const timestamp = this.now();
    const candidate = cloneMemoryState(this.state);
    for (const record of candidate.records) {
      if (!targets.has(record.id)) continue;
      record.lastAccessedAt = timestamp;
      // Being read is retrieval succeeding — the opposite of being forgotten.
      delete record.dormantSince;
      if (readerSessionId === undefined) continue;
      // The author already holds the fact in context; re-reading it is not
      // evidence anyone else found it worth retrieving.
      if (record.sessionId === readerSessionId) continue;
      // The last reader is not in the list when an older version counted it.
      const readers = new Set(record.recallSessionIds);
      if (record.lastRecallSessionId) readers.add(record.lastRecallSessionId);
      if (!readers.has(readerSessionId)) {
        record.recallSessionCount = (record.recallSessionCount ?? 0) + 1;
        record.recallSessionIds = [...readers, readerSessionId];
        record.lastRecallSessionId = readerSessionId;
      }
    }
    try {
      this.persistSink?.(cloneMemoryState(candidate));
    } catch {
      return false;
    }
    this.state = candidate;
    return true;
  }

  private mutate<T>(build: (candidate: MemoryState) => T): T {
    if (this.persistenceDiagnostic) {
      throw new Error(
        `Memory store is ${this.persistenceDiagnostic.kind}: ${this.persistenceDiagnostic.message} ` +
        'Call repairPersistence() before mutating memories.',
      );
    }
    const candidate = cloneMemoryState(this.state);
    const event = build(candidate);
    tidyDisputes(candidate);
    validateMemoryState(candidate);
    this.persistSink?.(cloneMemoryState(candidate));
    this.state = candidate;
    this.emit('memory:changed', event);
    return event;
  }

  private rollbackAttachmentTransaction(
    transaction: import('./memory-attachment-manager.js').MemoryAttachmentDeleteTransaction,
    originalError: unknown,
  ): void {
    try {
      transaction.rollback();
    } catch (rollbackError) {
      throw new Error(`${String(originalError)}; attachment rollback failed: ${String(rollbackError)}`);
    }
  }
}

function writtenBy(sessionId: string | undefined, noteIds: string[]): { written?: MemoryWrite } {
  return sessionId ? { written: { sessionId, noteIds } } : {};
}

const SORT_FIELDS: Record<MemorySortField, keyof MemoryRecord> = {
  created: 'createdAt',
  updated: 'updatedAt',
  accessed: 'lastAccessedAt',
};

/**
 * Sort by a timestamp, with never-set values pinned to the end in BOTH
 * directions. Treating absent as 0 would rank never-read memories as the oldest
 * things in the store — precisely what a trim would delete first.
 */
function sortRecords(records: MemoryRecord[], sortBy: MemorySortField, order: 'asc' | 'desc'): MemoryRecord[] {
  const field = SORT_FIELDS[sortBy];
  const direction = order === 'asc' ? 1 : -1;
  return records.sort((a, b) => {
    const left = a[field] as number | undefined;
    const right = b[field] as number | undefined;
    if (left === undefined && right === undefined) return a.id.localeCompare(b.id);
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return (left - right) * direction || a.id.localeCompare(b.id);
  });
}

function matchesFilter(record: MemoryRecord, { kind, planId, ids }: Pick<MemoryListOptions, 'kind' | 'planId' | 'ids'>): boolean {
  return (ids === undefined || ids.has(record.id))
    && (kind === undefined || readKind(record) === kind)
    && (planId === undefined || record.planId === planId || record.verifiedByPlanId === planId);
}

/** Regex mode is a filter, not a ranking: matches in id order, all scored 1. */
function regexMatches(records: readonly MemoryRecord[], expression: RegExp): RankedMemory[] {
  return records
    .filter((record) => expression.test(record.tldr) || expression.test(record.content))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((record) => ({ id: record.id, score: 1 }));
}

/**
 * A search answers with what each match is, never its content: one essay-sized
 * memory per hit would flood the caller, who fetches the one it wants instead.
 */
function toSearchResult(
  query: string,
  regex: boolean,
  ranked: readonly RankedMemory[],
  records: readonly MemoryRecord[],
  isForeign: (record: MemoryRecord) => boolean,
  limit?: number,
): MemorySearchResult {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('limit must be a positive integer');
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  return {
    query,
    regex,
    matched: ranked.length,
    hits: ranked.slice(0, limit).map((hit) => toSearchHit(hit, byId.get(hit.id)!, isForeign)),
  };
}

function toSearchHit(hit: RankedMemory, record: MemoryRecord, isForeign: (record: MemoryRecord) => boolean): MemorySearchHit {
  return {
    id: hit.id,
    tldr: record.tldr,
    score: hit.score,
    ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
    foreign: isForeign(record),
    ...toNoteDetails(record),
    ...(record.dormantSince !== undefined ? { dormant: true } : {}),
  };
}

function compileRegex(query: string): RegExp {
  try {
    return new RegExp(query);
  } catch (error) {
    throw new Error(`Invalid regular expression: ${String(error)}`);
  }
}

function assertSessionId(sessionId: string): void {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new Error('sessionId must be a non-empty string');
}
