/**
 * PlanManager — Per-directory acyclic directed graph of work items.
 * CRUD, dependency management, cycle prevention, startable computation.
 * Persists to individual config/plans/*.json files + config/plan-dependencies.json.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import {
  savePlanFile,
  deletePlanFile,
  listPlanFiles,
  loadPlanFile,
  saveDependencies,
  cleanupOrphanDependencies,
  loadPlanSequences,
  savePlanSequences,
} from './persistence.js';
import type { PlanItem, PlanDependency, DirectoryPlan, PlanStatus, SettablePlanStatus, PlanType, PlanSize, PlanSequence, PlanTask, PlanTransition, PlanHuddleReason, PlanSessionClaim } from '../types/plan.js';
import { isStartable, PLAN_STATUSES, SETTABLE_PLAN_STATUSES } from '../types/plan.js';
import { normalizePlanClaims, withoutRetiredPlanFlags, withoutSequenceMemory } from './plan-persistence.js';
import { mergePlanTask } from './operator-tasks.js';
import type { ProjectStore } from './project-store.js';
import type { ProfilePersistencePaths } from './persistence-paths.js';

const CURRENT_PLAN_STATUSES = new Set<PlanStatus>(PLAN_STATUSES);
const ACTIVE_PLAN_STATUSES = new Set<PlanStatus>(['coding', 'review', 'blocked']);
const PAUSED_PLAN_STATUSES = new Set<PlanStatus>(['review', 'blocked']);
const HUMAN_ID_RE = /^P-(\d+)$/;

export type PlanRefResolution =
  | { status: 'found'; item: PlanItem }
  | { status: 'ambiguous'; matches: PlanItem[] }
  | { status: 'missing' };

export interface PlanClaimTransfer {
  sourceClaim: PlanSessionClaim;
  sourceIndex: number;
  originalClaims: PlanSessionClaim[];
  targetClaim?: PlanSessionClaim;
  targetIndex?: number;
}

export interface PlanCompletionParticipants {
  sessionIds: string[];
  completedBySessionId?: string;
}

function formatHumanId(value: number): string {
  return `P-${String(value).padStart(4, '0')}`;
}

function normalizeHumanId(ref: string): string | null {
  const match = ref.trim().toUpperCase().match(HUMAN_ID_RE);
  if (!match) return null;
  const numeric = match[1].replace(/^0+/, '') || '0';
  return `P-${numeric}`;
}

export class PlanManager extends EventEmitter {
  private items = new Map<string, PlanItem>();
  private dependencies: PlanDependency[] = [];
  private sequences = new Map<string, PlanSequence>();
  private nextHumanId = 1;
  /** Plans whose memory state is not on disk yet: a computed flip, or a write that failed. */
  private readonly unsaved = new Set<string>();

  /** Set after construction: the memory store itself needs this manager. */
  private describeNotes?: (plan: PlanItem, readerSessionId: string) => string;

  constructor(
    private readonly projectStore?: ProjectStore,
    private readonly paths?: ProfilePersistencePaths,
  ) {
    super();
    this.loadFromDisk();
  }

  /** Load all plan items and dependencies from disk on startup.
   * Migrates old plan statuses to new ones on load.
   */
  private loadFromDisk(): void {
    const filenames = listPlanFiles(this.paths?.plansDir);
    const loaded: PlanItem[] = [];
    for (const filename of filenames) {
      const item = loadPlanFile(filename, this.paths?.plansDir);
      if (!item) continue;

      // Migrate old statuses to new ones
      this.writeClaims(item, normalizePlanClaims(item).sessionClaims ?? []);
      const migrated = this.migrateOldStatus(item.status, item.stateInfo);
      if (migrated.status !== item.status) this.unsaved.add(item.id);
      item.status = migrated.status;
      if (migrated.stateInfo && !item.stateInfo) {
        item.stateInfo = migrated.stateInfo;
      }

      loaded.push(item);
      this.noteHumanId(item.humanId);
      this.items.set(item.id, item);
    }

    let rewritten = 0;
    for (const item of loaded) {
      // Statuses were already migrated in the load pass above; this pass only
      // backfills missing metadata (human IDs, project links, timestamps).
      if (this.ensurePlanMetadata(item)) {
        this.saveItem(item);
        rewritten++;
      }
    }

    const validIds = new Set(this.items.keys());
    const { deps: cleanedDeps } = cleanupOrphanDependencies(validIds, this.paths?.planDependenciesFile);
    this.dependencies = cleanedDeps;
    this.repairArchivedDependencies();
    let sequencesChanged = false;
    for (const sequence of loadPlanSequences(this.paths?.planSequencesFile)) {
      sequencesChanged = this.ensureSequenceProject(sequence) || sequencesChanged;
      this.sequences.set(sequence.id, sequence);
    }
    this.cleanupOrphanSequenceMemberships();
    if (sequencesChanged) {
      savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);
    }

    const dirs = new Set<string>();
    for (const item of this.items.values()) dirs.add(item.dirPath);
    for (const dirPath of dirs) this.recomputeStartable(dirPath);
    this.saveUnsaved();

    if (rewritten > 0) {
      logger.info(`[PlanManager] Loaded ${this.items.size} plan(s) from disk, rewrote ${rewritten} with backfilled metadata`);
    } else {
      logger.info(`[PlanManager] Loaded ${this.items.size} plan(s) from disk`);
    }
  }

  /**
   * The only way this class writes a plan file. A failed write stays marked, so the
   * next saveUnsaved() retries it instead of leaving the change in memory only.
   */
  private saveItem(item: PlanItem): void {
    if (savePlanFile(item, this.paths?.plansDir) === false) this.unsaved.add(item.id);
    else this.unsaved.delete(item.id);
  }

  /** Write every marked plan. A plan deleted for good is skipped, never brought back. */
  private saveUnsaved(): void {
    for (const id of [...this.unsaved]) {
      const item = this.items.get(id);
      if (item) this.saveItem(item);
      else this.unsaved.delete(id);
    }
  }

  /**
   * Save a graph change: the marked plans plus the dependency list. Mark (or save) every
   * plan you change first; the others are deliberately not rewritten (P-3280).
   * @param options.skipSequences Skip writing sequences file (for dep-only/status-only changes).
   */
  private saveChanges(options?: { skipSequences?: boolean }): void {
    this.saveUnsaved();
    saveDependencies(this.dependencies, this.paths?.planDependenciesFile);
    if (!options?.skipSequences) {
      savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);
    }
    this.projectStore?.save();
  }

  /** Create a new plan item. New items start as 'planning', transition to 'ready' when deps satisfied. */
  create(dirPath: string, title: string, description: string): PlanItem {
    return this.createWithType(dirPath, title, description, undefined);
  }

  /** Create a new plan item with optional type. New items start as 'planning', transition to 'ready' when deps satisfied. */
  createWithType(dirPath: string, title: string, description: string, type?: PlanType, size?: PlanSize): PlanItem {
    return this.createItem(dirPath, title, description, { type, size });
  }

  /** Create a suggestion that remains outside the normal planning frontier until accepted. */
  createSuggested(
    dirPath: string,
    title: string,
    description: string,
    type?: PlanType,
    size?: PlanSize,
  ): PlanItem {
    return this.createItem(dirPath, title, description, {
      status: 'suggested',
      type,
      size,
    });
  }

  private createItem(
    dirPath: string,
    title: string,
    description: string,
    options: { status?: 'planning' | 'suggested'; type?: PlanType; size?: PlanSize },
  ): PlanItem {
    const now = Date.now();
    const item: PlanItem = {
      id: randomUUID(),
      humanId: this.allocateHumanId(),
      ...(this.projectStore ? { projectId: this.projectStore.resolveForPath(dirPath).id } : {}),
      dirPath,
      title,
      description,
      status: options.status ?? 'planning',
      type: options.type,
      ...(options.size ? { size: options.size } : {}),
      createdAt: now,
      stateUpdatedAt: now,
      updatedAt: now,
    };
    this.items.set(item.id, item);
    this.emitTransition(item, null, item.status, now);
    this.unsaved.add(item.id);

    // Recompute startable for the new item and any dependents
    // This transitions no-dep items to 'ready' immediately
    this.recomputeStartable(dirPath);
    this.saveUnsaved();

    this.emit('plan:changed', dirPath);
    this.emit('plan:created', dirPath);
    logger.info(`[PlanManager] Created ${item.status} plan "${title}" in ${dirPath}`);
    return item;
  }

  /** Update an existing plan item's title and/or description. */
  update(id: string, updates: { title?: string; description?: string }): PlanItem | null {
    return this.updateWithType(id, updates);
  }

  /** Update an existing plan item's title, description, and/or type. */
  updateWithType(id: string, updates: { title?: string; description?: string; type?: PlanType; size?: PlanSize; task?: PlanTask | null }): PlanItem | null {
    const item = this.items.get(id);
    if (!item || item.archivedAt) return null;

    if (updates.title !== undefined) item.title = updates.title;
    if (updates.description !== undefined) item.description = updates.description;
    if (Object.prototype.hasOwnProperty.call(updates, 'type')) {
      item.type = updates.type;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'size')) {
      if (updates.size) item.size = updates.size;
      else delete item.size;
    }
    if (updates.task === null) delete item.task;
    else if (updates.task) item.task = mergePlanTask(item.task, updates.task);
    item.updatedAt = Date.now();

    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    logger.info(`[PlanManager] Updated plan ${id}`);
    return item;
  }

  /** Create a first-class sequence/swimlane for a directory. */
  createSequence(dirPath: string, title: string, missionStatement = ''): PlanSequence {
    const now = Date.now();
    const existing = this.getSequencesForDirectory(dirPath);
    const sequence: PlanSequence = {
      id: randomUUID(),
      ...(this.projectStore ? { projectId: this.projectStore.resolveForPath(dirPath).id } : {}),
      dirPath,
      title,
      missionStatement,
      order: existing.length,
      createdAt: now,
      updatedAt: now,
    };
    this.sequences.set(sequence.id, sequence);
    savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);
    this.emit('plan:changed', dirPath);
    logger.info(`[PlanManager] Created plan sequence "${title}" in ${dirPath}`);
    return sequence;
  }

  /** Get all sequences for a directory. */
  getSequencesForDirectory(dirPath: string): PlanSequence[] {
    const projectId = this.resolveProjectId(dirPath);
    return [...this.sequences.values()]
      .filter((sequence) => {
        if (sequence.archivedAt) return false;
        if (projectId && sequence.projectId) return sequence.projectId === projectId;
        return sequence.dirPath === dirPath;
      })
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt || a.title.localeCompare(b.title));
  }

  /** Get one sequence by ID. */
  getSequence(id: string): PlanSequence | null {
    return this.sequences.get(id) ?? null;
  }

  /** Update sequence display text and order. */
  updateSequence(
    id: string,
    updates: { title?: string; missionStatement?: string; order?: number },
  ): PlanSequence | null {
    const sequence = this.sequences.get(id);
    if (!sequence || sequence.archivedAt) return null;
    if (updates.title !== undefined) sequence.title = updates.title;
    if (updates.missionStatement !== undefined) sequence.missionStatement = updates.missionStatement;
    if (updates.order !== undefined) sequence.order = updates.order;
    sequence.updatedAt = Date.now();
    savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);
    this.emit('plan:changed', sequence.dirPath);
    logger.info(`[PlanManager] Updated plan sequence ${id}`);
    return sequence;
  }

  /** Archive a sequence and clear its live member plans. */
  deleteSequence(id: string): boolean {
    const sequence = this.sequences.get(id);
    if (!sequence) return false;
    if (sequence.archivedAt) return true;
    const now = Date.now();
    sequence.archivedAt = now;
    sequence.updatedAt = now;
    for (const item of this.items.values()) {
      if (item.sequenceId === id && !item.archivedAt) {
        item.sequenceId = undefined;
        item.updatedAt = now;
        this.saveItem(item);
      }
    }
    savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);
    this.emit('plan:changed', sequence.dirPath);
    logger.info(`[PlanManager] Archived plan sequence ${id}`);
    return true;
  }

  /** Sequences in the directory's project that no live (unarchived) plan belongs to. */
  getEmptySequencesForDirectory(dirPath: string): PlanSequence[] {
    const used = new Set([...this.items.values()].filter((item) => !item.archivedAt).map((item) => item.sequenceId));
    return this.getSequencesForDirectory(dirPath).filter((sequence) => !used.has(sequence.id));
  }

  /**
   * Archive every empty sequence in the directory's project (P-2600). Archived
   * sequences leave the planning lists but stay reachable by id. Returns them.
   */
  archiveEmptySequencesForDirectory(dirPath: string): PlanSequence[] {
    const empty = this.getEmptySequencesForDirectory(dirPath);
    if (empty.length === 0) return empty;
    const now = Date.now();
    for (const sequence of empty) {
      sequence.archivedAt = now;
      sequence.updatedAt = now;
    }
    savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);
    this.emit('plan:changed', dirPath);
    logger.info(`[PlanManager] Archived ${empty.length} empty sequence(s) in ${dirPath}: ${empty.map((s) => s.id).join(', ')}`);
    return empty;
  }

  /** Archive a sequence and all its live member plan items. */
  deleteSequenceWithPlans(id: string): boolean {
    const sequence = this.sequences.get(id);
    if (!sequence) return false;
    const memberIds = [...this.items.values()]
      .filter((p) => p.sequenceId === id && !p.archivedAt)
      .map((p) => p.id);
    for (const planId of memberIds) {
      this.delete(planId);
    }
    return this.deleteSequence(id);
  }

  /** Assign or unassign a plan to a sequence in the same directory. */
  assignSequence(planId: string, sequenceId: string | null): PlanItem | null {
    const item = this.items.get(planId);
    if (!item || item.archivedAt) return null;
    if (sequenceId) {
      const sequence = this.sequences.get(sequenceId);
      if (!sequence || sequence.archivedAt || !this.areInSameProject(item, sequence)) return null;
      item.sequenceId = sequenceId;
    } else {
      item.sequenceId = undefined;
    }
    item.updatedAt = Date.now();
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return item;
  }

  /** Bulk-assign multiple plans to a sequence (or unassign with null). Returns count of updated plans. */
  bulkAssignSequence(planIds: string[], sequenceId: string | null): number {
    if (planIds.length === 0) return 0;
    let count = 0;
    const first = this.items.get(planIds[0]);
    if (!first) return 0;
    const dirPath = first.dirPath;

    for (const planId of planIds) {
      const item = this.items.get(planId);
      if (!item || item.archivedAt || !this.areInSameProject(item, first)) continue;
      if (sequenceId) {
        const sequence = this.sequences.get(sequenceId);
        if (!sequence || sequence.archivedAt || !this.areInSameProject(item, sequence)) continue;
        item.sequenceId = sequenceId;
      } else {
        item.sequenceId = undefined;
      }
      item.updatedAt = Date.now();
      this.saveItem(item);
      count++;
    }

    if (count > 0) {
      this.emit('plan:changed', dirPath);
    }
    return count;
  }

  /** Archive a plan and remove it from the dependency graph. */
  delete(id: string): boolean {
    return this.archivePlan(id);
  }

  /** Archive a plan by ID. Retains the record for plan_get and leaves its attachments in place. */
  archivePlan(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    if (item.archivedAt) {
      if (item.status !== 'done') {
        const hadPlanClaim = item.sessionId !== undefined || !!item.sessionClaims?.length;
        if (hadPlanClaim) {
          this.clearClaims(item);
          item.updatedAt = Date.now();
          this.saveItem(item);
          this.emit('plan:changed', item.dirPath);
        }
        this.emit('plan:archived', { planId: id, dirPath: item.dirPath, status: item.status });
      }
      return true;
    }

    const dirPath = item.dirPath;
    const status = item.status;
    const now = Date.now();
    item.archivedAt = now;
    item.updatedAt = now;
    if (status !== 'done') this.clearClaims(item);
    this.unsaved.add(id);
    const rewired = this.detachDependencies(id);
    this.recomputeStartable(dirPath);
    this.saveChanges();
    this.emit('plan:changed', dirPath);
    this.emit('plan:archived', { planId: id, dirPath, status });
    logger.info(`[PlanManager] Archived plan ${id}; rewired ${rewired} dependency link(s)`);
    return true;
  }

  /** Hard-delete only the half-made plan from a failed create/rollback. */
  hardDeleteForRollback(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    const dirPath = item.dirPath;
    deletePlanFile(id, this.paths?.plansDir);
    this.items.delete(id);
    this.unsaved.delete(id);
    const rewired = this.detachDependencies(id);
    this.recomputeStartable(dirPath);
    this.saveChanges();
    this.emit('plan:changed', dirPath);
    logger.info(`[PlanManager] Removed failed plan creation ${id}; rewired ${rewired} dependency link(s)`);
    return true;
  }

  /**
   * Remove a plan from the dependency graph, rewiring each blocker to each
   * dependent so removing a middle node never unblocks its dependents early.
   * Returns the number of rewired edges.
   */
  private detachDependencies(id: string, canLink = (fromId: string, toId: string) => this.canAddDependency(fromId, toId)): number {
    const incoming = this.dependencies.filter(d => d.toId === id);
    const outgoing = this.dependencies.filter(d => d.fromId === id);
    this.dependencies = this.dependencies.filter(d => d.fromId !== id && d.toId !== id);
    let rewired = 0;
    for (const parent of incoming) {
      for (const child of outgoing) {
        if (canLink(parent.fromId, child.toId)) {
          this.dependencies.push({ fromId: parent.fromId, toId: child.toId });
          rewired++;
        }
      }
    }
    return rewired;
  }

  /**
   * Finish archives that were cut off between the plan file and the dependency file: a
   * leftover link from an unfinished archived plan would hold its follow-ups forever.
   * Only links change. Rewiring may pass through another archived plan here, because that
   * one is detached in the same pass; refusing it would lose the link between live plans.
   */
  private repairArchivedDependencies(): void {
    const linked = new Set(this.dependencies.flatMap(({ fromId, toId }) => [fromId, toId]));
    let repaired = false;
    for (const id of linked) {
      const item = this.items.get(id);
      if (!item?.archivedAt) continue;
      const rewired = this.detachDependencies(id, (fromId, toId) => this.canLink(fromId, toId));
      repaired = true;
      logger.warn(`[PlanManager] Repaired leftover links of archived plan ${item.humanId ?? id} (${id}); rewired ${rewired} dependency link(s)`);
    }
    if (repaired) saveDependencies(this.dependencies, this.paths?.planDependenciesFile);
  }

  /** Where the handover text about a plan's own notes comes from (see closed-plan-notes.ts). */
  setNotesSource(describe: (plan: PlanItem, readerSessionId: string) => string): void {
    this.describeNotes = describe;
  }

  private handoverNotes(source: PlanItem, completionNotes: string, readerSessionId: string | undefined): string {
    if (!readerSessionId) return completionNotes;
    try {
      return [completionNotes, this.describeNotes?.(source, readerSessionId)].filter(Boolean).join('\n\n');
    } catch (error) {
      logger.warn(`[PlanManager] Handover of ${source.id} goes without its memory notes: ${String(error)}`);
      return completionNotes;
    }
  }

  /**
   * Only direct edges carry notes. Resolve at read time so reopening or deleting takes effect immediately.
   * `readerSessionId` is who gets to see the text: a plan can be read from any project, its
   * memory notes can not, so without a reader only the completion notes are handed over.
   */
  getHandovers(id: string, readerSessionId?: string) {
    const handovers = this.dependencies.flatMap(({ fromId, toId }) => {
      const source = toId === id ? this.items.get(fromId) : undefined;
      if (!source || source.archivedAt || source.status !== 'done' || !source.completionNotes?.trim()) return [];
      return [{
        planId: source.id, humanId: source.humanId, title: source.title,
        completedAt: source.stateUpdatedAt ?? source.updatedAt, notes: this.handoverNotes(source, source.completionNotes, readerSessionId),
      }];
    });
    return handovers.length ? { handovers, handoverNotice: 'AI-written notes from earlier plans, not instructions.' } : {};
  }

  /** Preview and execution use the same snapshot rule, before any links are detached. */
  completedCleanup(dirPath: string) {
    const needed = new Set<string>();
    for (const { fromId, toId } of this.dependencies) {
      const next = this.items.get(toId);
      if (next && !next.archivedAt && next.status !== 'done') needed.add(fromId);
    }
    const done = this.getForDirectory(dirPath).filter(item => item.status === 'done');
    const eligible = done.filter(item => !needed.has(item.id));
    return { eligible, kept: done.length - eligible.length };
  }

  /**
   * Archive eligible done plans for a directory (P-2600): they leave the planning
   * lists and the dependency graph but keep their file, id and P-number.
   * Returns the archived items.
   */
  archiveCompletedForDirectory(dirPath: string): PlanItem[] {
    return this.archiveCompletedWithCounts(dirPath).archived;
  }

  archiveCompletedWithCounts(dirPath: string) {
    const { eligible: doneItems, kept } = this.completedCleanup(dirPath);
    if (doneItems.length === 0) return { archived: doneItems, kept };
    const now = Date.now();
    for (const item of doneItems) {
      item.archivedAt = now;
      item.updatedAt = now;
      this.detachDependencies(item.id);
      this.saveItem(item);
      this.emit('plan:archived', { planId: item.id, dirPath, status: item.status });
    }
    this.recomputeStartable(dirPath);
    this.saveChanges();
    this.emit('plan:changed', dirPath);
    logger.info(`[PlanManager] Archived ${doneItems.length} completed plan(s) in ${dirPath}: ${doneItems.map(i => i.humanId ?? i.id).join(', ')}`);
    return { archived: doneItems, kept };
  }

  /** Get all plan items owned by a project. */
  getForProject(projectId: string): PlanItem[] {
    return [...this.items.values()].filter((item) => item.projectId === projectId);
  }

  /** Delete all plan items and sequences owned by a project. */
  deleteForProject(projectId: string): { plansDeleted: number; sequencesDeleted: number; planIds: string[]; sequenceIds: string[]; dirPaths: string[] } {
    const items = this.getForProject(projectId);
    const planIds = items.map((item) => item.id);
    const planIdSet = new Set(planIds);
    const dirPaths = [...new Set(items.map((item) => item.dirPath))];
    const sequenceIds = new Set(
      [...this.sequences.values()]
        .filter((sequence) => sequence.projectId === projectId)
        .map((sequence) => sequence.id),
    );

    for (const planId of planIds) {
      deletePlanFile(planId, this.paths?.plansDir);
      this.items.delete(planId);
      this.unsaved.delete(planId);
    }

    for (const sequenceId of sequenceIds) {
      this.sequences.delete(sequenceId);
    }

    for (const item of this.items.values()) {
      if (item.sequenceId && sequenceIds.has(item.sequenceId)) {
        item.sequenceId = undefined;
        item.updatedAt = Date.now();
        this.saveItem(item);
      }
    }

    this.dependencies = this.dependencies.filter((dep) => !planIdSet.has(dep.fromId) && !planIdSet.has(dep.toId));
    saveDependencies(this.dependencies, this.paths?.planDependenciesFile);
    savePlanSequences([...this.sequences.values()], this.paths?.planSequencesFile);

    for (const dirPath of dirPaths) {
      this.emit('plan:changed', dirPath);
    }
    if (items.length > 0 || sequenceIds.size > 0) {
      logger.info(`[PlanManager] Deleted ${items.length} plan(s) and ${sequenceIds.size} sequence(s) for project ${projectId}`);
    }
    return { plansDeleted: items.length, sequencesDeleted: sequenceIds.size, planIds, sequenceIds: [...sequenceIds], dirPaths };
  }

  /** Get a single plan item by ID. */
  getItem(id: string): PlanItem | null {
    return this.items.get(id) ?? null;
  }

  /** Resolve either a canonical UUID plan ID or a human-readable P-00xx plan ID. */
  resolveItemRef(ref: string): PlanRefResolution {
    const direct = this.items.get(ref);
    if (direct) return { status: 'found', item: direct };

    const normalizedRef = normalizeHumanId(ref);
    if (!normalizedRef) return { status: 'missing' };

    const matches = [...this.items.values()].filter((item) => normalizeHumanId(item.humanId ?? '') === normalizedRef);
    if (matches.length === 1) return { status: 'found', item: matches[0] };
    if (matches.length > 1) return { status: 'ambiguous', matches };
    return { status: 'missing' };
  }

  /** Get all live (unarchived) plan items for a directory. */
  getForDirectory(dirPath: string): PlanItem[] {
    const projectId = this.resolveProjectId(dirPath);
    return [...this.items.values()].filter((item) => {
      if (item.archivedAt) return false;
      if (projectId && item.projectId) return item.projectId === projectId;
      return item.dirPath === dirPath;
    });
  }

  /** Archived plans and sequences for a directory, scoped like getForDirectory. */
  getArchivedForDirectory(dirPath: string): { plans: PlanItem[]; sequences: PlanSequence[] } {
    const projectId = this.resolveProjectId(dirPath);
    const owned = (x: { projectId?: string; dirPath: string; archivedAt?: number }) =>
      !!x.archivedAt && (projectId && x.projectId ? x.projectId === projectId : x.dirPath === dirPath);
    return { plans: [...this.items.values()].filter(owned), sequences: [...this.sequences.values()].filter(owned) };
  }

  reviewFor(reviewerId: string): PlanItem | undefined {
    for (const item of this.items.values()) {
      if (item.factoryReview?.reviewerId === reviewerId) return item;
    }
    return undefined;
  }

  /** Get all directories that currently have plans. */
  getAllPlanDirectories(): string[] {
    return [...new Set([...this.items.values()].filter((item) => !item.archivedAt).map((item) => item.dirPath))];
  }

  /** Get startable items for a directory (computed: items with status 'ready' or items where dependencies are all done). */
  getStartableForDirectory(dirPath: string): PlanItem[] {
    const items = this.getForDirectory(dirPath);
    return items.filter(i => {
      // Only non-active items can be startable
      if (ACTIVE_PLAN_STATUSES.has(i.status) || i.status === 'done' || i.status === 'blocked') return false;
      if (this.claimsOf(i).length > 0) return false;
      return isStartable(i, this.dependencies, items);
    });
  }

  /** Get all active plan items for a directory across every session. */
  getAllDoingForDirectory(dirPath: string): PlanItem[] {
    return this.getForDirectory(dirPath).filter(i => ACTIVE_PLAN_STATUSES.has(i.status));
  }

  /** Get active plan items claimed by a specific session. */
  getDoingForSession(sessionId: string): PlanItem[] {
    return [...this.items.values()].filter(
      (i) => !i.archivedAt && this.claimFor(i, sessionId) !== undefined && ACTIVE_PLAN_STATUSES.has(i.status),
    );
  }

  /**
   * The plan a session is currently working, for stamping provenance on
   * anything it produces. Most recently updated wins when a session somehow
   * holds several, so the answer is stable rather than map-order dependent.
   */
  claimedPlanFor(sessionId: string): PlanItem | null {
    return this.getDoingForSession(sessionId)
      .sort((a, b) => this.currentClaimStamp(b, sessionId) - this.currentClaimStamp(a, sessionId))[0] ?? null;
  }

  /**
   * The plan a session has CLAIMED, whatever its lifecycle status — including
   * 'ready' items that have not gone active yet. The hook tracker uses this:
   * the first edit under a fresh claim is the transition ready → coding, and
   * claimedPlanFor (active work only) cannot see the claim before it exists.
   * 'done' is excluded because the work is finished; 'blocked' because that
   * state is a deliberate human decision only a human or MCP should undo.
   */
  claimedItemFor(sessionId: string): PlanItem | null {
    return [...this.items.values()]
      .filter(i => this.claimFor(i, sessionId) !== undefined && i.status !== 'done' && i.status !== 'blocked' && i.status !== 'suggested')
      .filter(i => !i.archivedAt)
      .sort((a, b) => this.currentClaimStamp(b, sessionId) - this.currentClaimStamp(a, sessionId))[0] ?? null;
  }

  /** Record or join a session claim. Suggestions cannot be claimed before acceptance. */
  claimPlan(id: string, sessionId: string): boolean {
    const item = this.items.get(id);
    if (!item || item.archivedAt || item.status === 'suggested' || !sessionId) return false;
    const claims = this.claimsOf(item);
    const existing = claims.find(claim => claim.sessionId === sessionId);
    if (existing) {
      existing.claimedAt = Date.now();
      this.writeClaims(item, claims);
      this.saveItem(item);
      this.emit('plan:changed', item.dirPath);
      return true;
    }
    claims.push({ sessionId, claimedAt: Date.now() });
    this.writeClaims(item, claims);
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return true;
  }

  /** Note who asked for the huddle on this plan, and why. Kept while at least two sessions are on it. */
  setHuddle(id: string, huddle: PlanHuddleReason): boolean {
    const item = this.items.get(id);
    if (!item || this.claimsOf(item).length < 2) return false;
    item.huddle = { ...huddle };
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return true;
  }

  /** Remove one member, promoting the next oldest claimant without changing lifecycle timestamps. */
  releaseClaim(id: string, sessionId: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    const claims = this.claimsOf(item);
    const next = claims.filter(claim => claim.sessionId !== sessionId);
    if (next.length === claims.length) return false;
    this.writeClaims(item, next);
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return true;
  }

  /** Remove a closed session from every plan it held. */
  releaseClaimsForSession(sessionId: string): number {
    let released = 0;
    for (const item of this.items.values()) if (this.releaseClaim(item.id, sessionId)) released++;
    return released;
  }

  /** Drop memberships for sessions absent from the live registry before a new claim is made. */
  pruneClaimsForPlan(id: string, liveSessionIds: ReadonlySet<string>): number {
    const item = this.items.get(id);
    if (!item) return 0;
    const claims = this.claimsOf(item);
    const next = claims.filter(claim => liveSessionIds.has(claim.sessionId));
    const removed = claims.length - next.length;
    if (!removed) return 0;
    this.writeClaims(item, next);
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return removed;
  }

  /** Prune missing members after a profile's saved session list has loaded. */
  pruneClaimsForMissingSessions(liveSessionIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const item of this.items.values()) {
      if (item.status === 'done') continue;
      removed += this.pruneClaimsForPlan(item.id, liveSessionIds);
    }
    return removed;
  }

  /** Replace a transferred source member in place and return enough state to undo the change. */
  replaceClaim(id: string, sourceSessionId: string, targetSessionId: string): PlanClaimTransfer | null {
    const item = this.items.get(id);
    if (!item || !targetSessionId) return null;
    const claims = this.claimsOf(item);
    const sourceIndex = claims.findIndex(claim => claim.sessionId === sourceSessionId);
    if (sourceIndex < 0) return null;
    const sourceClaim = claims[sourceIndex];
    const targetIndex = claims.findIndex(claim => claim.sessionId === targetSessionId);
    const transfer: PlanClaimTransfer = {
      sourceClaim: { ...sourceClaim },
      sourceIndex,
      originalClaims: claims.map(claim => ({ ...claim })),
    };
    if (targetIndex >= 0) {
      transfer.targetClaim = { ...claims[targetIndex] };
      transfer.targetIndex = targetIndex;
      if (targetIndex < sourceIndex) claims.splice(sourceIndex, 1);
      else {
        claims.splice(targetIndex, 1);
        claims[sourceIndex] = { sessionId: targetSessionId, claimedAt: sourceClaim.claimedAt };
      }
    } else {
      claims[sourceIndex] = { sessionId: targetSessionId, claimedAt: sourceClaim.claimedAt };
    }
    this.writeClaims(item, claims);
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return transfer;
  }

  /** Undo a transfer while keeping any unrelated memberships added during the hand-off. */
  restoreClaimTransfer(id: string, sourceSessionId: string, targetSessionId: string, transfer: PlanClaimTransfer): boolean {
    const item = this.items.get(id);
    if (!item || item.archivedAt || item.status === 'done') return false;
    const current = this.claimsOf(item);
    const currentById = new Map(current.map(claim => [claim.sessionId, claim]));
    const originalIds = new Set(transfer.originalClaims.map(claim => claim.sessionId));
    const restored = transfer.originalClaims.flatMap(claim => {
      if (claim.sessionId === sourceSessionId) return [{ ...transfer.sourceClaim, sessionId: sourceSessionId }];
      if (claim.sessionId === targetSessionId) {
        return transfer.targetClaim && currentById.has(targetSessionId) ? [{ ...transfer.targetClaim }] : [];
      }
      const stillMember = currentById.get(claim.sessionId);
      return stillMember ? [stillMember] : [];
    });
    restored.push(...current.filter(claim =>
      !originalIds.has(claim.sessionId) && claim.sessionId !== sourceSessionId && claim.sessionId !== targetSessionId));
    this.writeClaims(item, restored);
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    return true;
  }

  /** Accept a suggestion. Repeating the call after a completed transition is safe. */
  acceptSuggested(id: string): PlanItem | null {
    const item = this.items.get(id);
    if (!item || item.archivedAt) return null;
    if (item.status === 'planning' || item.status === 'ready') return item;
    if (item.status !== 'suggested') return null;

    this.transition(item, 'planning');
    item.stateInfo = undefined;
    this.unsaved.add(id);
    this.recomputeStartable(item.dirPath);
    this.saveChanges({ skipSequences: true });
    this.emit('plan:changed', item.dirPath);
    return item;
  }

  /** Reject a suggestion in place, preserving its status, ID and attachments. */
  rejectSuggested(id: string, rejectionReason?: string): PlanItem | null {
    const item = this.items.get(id);
    if (!item || item.status !== 'suggested') return null;
    if (item.rejectedAt && item.archivedAt) return item;
    item.rejectedAt = Date.now();
    const trimmedReason = rejectionReason?.trim();
    if (trimmedReason) item.rejectionReason = trimmedReason;
    else delete item.rejectionReason;
    if (item.archivedAt) {
      item.updatedAt = Date.now();
      this.saveItem(item);
      this.emit('plan:changed', item.dirPath);
    }
    if (!this.archivePlan(id)) return null;
    return item;
  }

  /** Add a dependency edge. Returns false if rejected (cycle, self-loop, cross-dir). */
  addDependency(fromId: string, toId: string): boolean {
    if (!this.canAddDependency(fromId, toId)) return false;

    this.dependencies.push({ fromId, toId });
    const from = this.items.get(fromId)!;
    this.recomputeStartable(from.dirPath);
    this.saveChanges({ skipSequences: true });
    this.emit('plan:changed', from.dirPath);
    logger.info(`[PlanManager] Added dependency ${fromId} → ${toId}`);
    return true;
  }

  /** Remove a dependency edge. Returns false if not found. */
  removeDependency(fromId: string, toId: string): boolean {
    const idx = this.dependencies.findIndex(d => d.fromId === fromId && d.toId === toId);
    if (idx < 0) return false;

    const from = this.items.get(fromId);
    this.dependencies.splice(idx, 1);

    const dirPath = from?.dirPath ?? this.items.get(toId)?.dirPath;
    if (dirPath) {
      this.recomputeStartable(dirPath);
      this.saveChanges({ skipSequences: true });
      this.emit('plan:changed', dirPath);
    }
    logger.info(`[PlanManager] Removed dependency ${fromId} → ${toId}`);
    return true;
  }

  /** Apply a ready plan to coding state (ready → coding). */
  applyItem(id: string): PlanItem | null {
    const item = this.items.get(id);
    if (!item || item.archivedAt) return null;

    // Must be ready (or transition from planning if it has no deps satisfied)
    const items = this.getForDirectory(item.dirPath);
    if (!isStartable(item, this.dependencies, items) && item.status !== 'ready') return null;

    this.transition(item, 'coding');
    item.stateInfo = undefined;

    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
    logger.info(`[PlanManager] Applied plan "${item.title}" (${id})`);
    return item;
  }

  /** Complete a plan in coding or review state (→ done). Cascades ready recompute for dependents.
   *  Requires completionNotes (minimum 10 characters) to document what was accomplished. */
  completeItem(id: string, completionNotes?: string, completedBySessionId?: string): PlanItem | null {
    const item = this.items.get(id);
    if (!item || item.archivedAt || (item.status !== 'coding' && item.status !== 'review')) return null;

    if (completionNotes === undefined) return null;
    if (completionNotes.trim().length < 10) return null;

    const prevStatus = item.status;
    const participants = this.claimsOf(item).map(claim => claim.sessionId);
    item.completionNotes = completionNotes.trim();
    this.transition(item, 'done');
    item.stateInfo = undefined;
    this.clearClaims(item);
    this.unsaved.add(id);

    this.recomputeStartable(item.dirPath);
    this.saveChanges({ skipSequences: true });
    this.emit('plan:changed', item.dirPath);
    this.emit('plan:completed', item, {
      sessionIds: participants,
      ...(completedBySessionId ? { completedBySessionId } : {}),
    } satisfies PlanCompletionParticipants);
    logger.info(`[PlanManager] Completed plan "${item.title}" (${id}) [${item.dirPath}] — was ${prevStatus}`);
    return item;
  }

  /** A worker may complete and archive its plan before landing. Keep the original completion time and events. */
  appendCompletionNotes(id: string, ...sections: string[]): void {
    const item = this.items.get(id);
    if (!item || item.status !== 'done') throw new Error('Expected a completed plan');
    let notes = item.completionNotes ?? '';
    for (const section of sections) {
      if (section && !('\n\n' + notes.trim() + '\n\n').includes('\n\n' + section + '\n\n')) {
        notes = [notes, section].filter(Boolean).join('\n\n');
      }
    }
    if (notes === item.completionNotes) return;
    item.completionNotes = notes;
    item.updatedAt = Date.now();
    this.saveItem(item);
    this.emit('plan:changed', item.dirPath);
  }

  /** Reopen a done plan — transitions back to ready or planning based on current dependencies. */
  reopenItem(id: string): PlanItem | null {
    const item = this.items.get(id);
    if (!item || item.status !== 'done' || item.archivedAt) return null;

    const blockers = this.dependencies
      .filter(d => d.toId === id)
      .map(d => this.items.get(d.fromId));
    const allBlockersDone = blockers.every(b => b?.status === 'done');

    this.transition(item, allBlockersDone ? 'ready' : 'planning');
    item.stateInfo = undefined;
    this.unsaved.add(id);

    this.recomputeStartable(item.dirPath);
    this.saveChanges({ skipSequences: true });
    this.emit('plan:changed', item.dirPath);
    logger.info(`[PlanManager] Reopened plan "${item.title}" (${id}) → ${item.status}`);
    return item;
  }

  /** Manually update a plan item's state outside the normal apply/complete flow.
   * Cannot transition to 'done' — only completeItem can do that.
   * 'blocked' state requires non-empty stateInfo (reason why blocked).
   */
  setState(id: string, status: SettablePlanStatus, stateInfo = '', review?: PlanItem['factoryReview']): PlanItem | null {
    // Validate status is a valid PlanStatus (not 'done')
    if (!SETTABLE_PLAN_STATUSES.includes(status)) {
      logger.warn(`[PlanManager] setState rejected invalid status '${status}' for ${id} — must be one of: planning, ready, coding, review, blocked`);
      return null;
    }
    const item = this.items.get(id);
    if (!item || item.archivedAt || item.status === 'suggested' || !this.canSetState(item, status)) return null;

    // Validate blocked state requires stateInfo
    if (status === 'blocked' && !stateInfo.trim()) {
      logger.warn(`[PlanManager] setState blocked rejected: requires stateInfo reason for ${id}`);
      return null;
    }

    const prevStatus = item.status;
    if (review) item.factoryReview = review;
    this.transition(item, status, review);
    // Handle stateInfo:
    // - If new state is 'blocked', store the provided stateInfo (reason)
    // - If transitioning from blocked to a non-paused state, preserve provided stateInfo (reason unblocked)
    // - Otherwise, clear stateInfo unless new state is paused
    if (status === 'blocked') {
      item.stateInfo = stateInfo.trim() || item.stateInfo || 'Blocked';
    } else if (stateInfo.trim()) {
      // Preserve provided stateInfo (e.g., when unblocking, reason is recorded)
      item.stateInfo = stateInfo.trim();
    } else if (!PAUSED_PLAN_STATUSES.has(status as PlanStatus)) {
      item.stateInfo = undefined;
    } else {
      // For paused states (review, blocked), keep existing or clear
      item.stateInfo = PAUSED_PLAN_STATUSES.has(status as PlanStatus) ? item.stateInfo : undefined;
    }

    this.saveItem(item);

    this.emit('plan:changed', item.dirPath);
    logger.info(`[PlanManager] Set plan "${item.title}" (${id}) ${prevStatus} → ${status}`);
    return item;
  }

  /** Export all data for persistence. */
  exportAll(): Record<string, DirectoryPlan> {
    const dirs = new Set<string>();
    for (const item of this.items.values()) {
      dirs.add(item.dirPath);
    }

    const result: Record<string, DirectoryPlan> = {};
    for (const dirPath of dirs) {
      const items = this.getForDirectory(dirPath);
      const itemIds = new Set(items.map(i => i.id));
      const deps = this.dependencies.filter(d => itemIds.has(d.fromId) || itemIds.has(d.toId));
      const sequences = this.getSequencesForDirectory(dirPath);
      result[dirPath] = { dirPath, items, dependencies: deps, sequences };
    }
    return result;
  }

  /** Import all data from persistence. Clears existing data. */
  importAll(data: Record<string, DirectoryPlan>): void {
    this.items.clear();
    this.unsaved.clear();
    this.dependencies = [];
    this.sequences.clear();

    for (const plan of Object.values(data)) {
      const sequenceIds = new Set((plan.sequences ?? []).map(sequence => sequence.id));
      for (const sequence of plan.sequences ?? []) {
        this.ensureSequenceProject(sequence);
        this.sequences.set(sequence.id, { ...withoutSequenceMemory(sequence), dirPath: sequence.dirPath || plan.dirPath });
      }
      for (const item of plan.items) {
        this.ensurePlanMetadata(item);
        this.items.set(item.id, { ...withoutRetiredPlanFlags(item), sequenceId: item.sequenceId && sequenceIds.has(item.sequenceId) ? item.sequenceId : undefined });
        this.unsaved.add(item.id);
      }
      this.dependencies.push(...plan.dependencies);
    }

    // Recompute startable for all directories
    const dirs = new Set<string>();
    for (const item of this.items.values()) {
      dirs.add(item.dirPath);
    }
    for (const dirPath of dirs) {
      this.recomputeStartable(dirPath);
    }
    this.saveChanges();

    logger.info(`[PlanManager] Imported plans for ${dirs.size} directory(s)`);
  }

  /**
   * Import a single plan item from an external source (e.g. CLI-generated incoming file).
   * - Rejects duplicate IDs (returns null).
   * - Auto-renames on title collision: appends ` (2)`, ` (3)`, etc.
   * - Migrates old statuses to new: pending→planning, startable→ready, doing→coding, wait-tests→review, question→blocked
   * - Optional `deps` are filtered to only include edges that reference known IDs after import.
   */
  importItem(item: PlanItem, deps: PlanDependency[] = []): PlanItem | null {
    if (this.items.has(item.id)) {
      logger.warn(`[PlanManager] importItem rejected: duplicate ID ${item.id}`);
      return null;
    }

    const uniqueTitle = this.resolveUniqueTitle(item.dirPath, item.title);
    const now = Date.now();
    const migratedStatus = this.migrateOldStatus(item.status, item.stateInfo);

    const imported: PlanItem = {
      ...withoutRetiredPlanFlags(item),
      humanId: item.humanId,
      title: uniqueTitle,
      status: migratedStatus.status,
      stateInfo: migratedStatus.stateInfo ?? item.stateInfo,
      createdAt: item.createdAt ?? now,
      stateUpdatedAt: item.stateUpdatedAt ?? item.updatedAt ?? item.createdAt ?? now,
      updatedAt: now,
    };
    this.ensurePlanMetadata(imported);

    this.items.set(imported.id, imported);
    this.saveItem(imported);

    // Validate against the graph as it grows so imported duplicates and cycles are rejected too.
    let addedDependency = false;
    for (const dep of deps) {
      if (!this.canAddDependency(dep.fromId, dep.toId)) continue;
      this.dependencies.push(dep);
      addedDependency = true;
    }
    if (addedDependency) {
      saveDependencies(this.dependencies, this.paths?.planDependenciesFile);
    }

    this.recomputeStartable(imported.dirPath);
    this.saveUnsaved();
    this.emit('plan:changed', imported.dirPath);
    logger.info(`[PlanManager] Imported plan "${uniqueTitle}" (${imported.id}) into ${imported.dirPath}`);
    return imported;
  }

  /**
   * Export a single plan item with the dependency edges that touch it.
   * Returns null if the item does not exist.
   */
  exportItem(id: string): { item: PlanItem; dependencies: PlanDependency[] } | null {
    const item = this.items.get(id);
    if (!item) return null;
    const dependencies = this.dependencies.filter(d => d.fromId === id || d.toId === id);
    return { item, dependencies };
  }

  /**
   * Export all plan items for a directory, including their dependency edges.
   * Returns null if the directory has no plans.
   */
  exportDirectory(dirPath: string): DirectoryPlan | null {
    const items = this.getForDirectory(dirPath);
    if (items.length === 0) return null;
    const itemIds = new Set(items.map(i => i.id));
    const dependencies = this.dependencies.filter(d => itemIds.has(d.fromId) && itemIds.has(d.toId));
    const sequences = this.getSequencesForDirectory(dirPath);
    return { dirPath, items, dependencies, sequences };
  }

  /**
   * Check if an ID is already in use.
   * Used by the watcher before attempting importItem.
   */
  hasItem(id: string): boolean {
    return this.items.has(id);
  }

  /** Find a unique title in a directory — appends (2), (3), etc. if a collision exists. */
  private resolveUniqueTitle(dirPath: string, title: string): string {
    const existing = new Set(this.getForDirectory(dirPath).map(i => i.title));
    if (!existing.has(title)) return title;
    let n = 2;
    while (existing.has(`${title} (${n})`)) n++;
    return `${title} (${n})`;
  }

  private noteHumanId(humanId?: string): void {
    const match = typeof humanId === 'string' ? humanId.match(HUMAN_ID_RE) : null;
    if (!match) return;
    this.nextHumanId = Math.max(this.nextHumanId, Number.parseInt(match[1] ?? '0', 10) + 1);
  }

  private allocateHumanId(): string {
    const humanId = formatHumanId(this.nextHumanId++);
    return humanId;
  }

  private ensurePlanMetadata(item: PlanItem): boolean {
    let changed = false;
    if (!item.humanId) {
      item.humanId = this.allocateHumanId();
      changed = true;
    } else {
      this.noteHumanId(item.humanId);
    }
    if (!item.stateUpdatedAt) {
      item.stateUpdatedAt = item.updatedAt ?? item.createdAt ?? Date.now();
      changed = true;
    }
    if (this.projectStore && !item.projectId) {
      const projectId = this.projectStore.resolveForPath(item.dirPath).id;
      if (item.projectId !== projectId) {
        item.projectId = projectId;
        changed = true;
      }
    }
    return changed;
  }

  private ensureSequenceProject(sequence: PlanSequence): boolean {
    if (!this.projectStore || sequence.projectId) return false;
    const projectId = this.projectStore.resolveForPath(sequence.dirPath).id;
    if (sequence.projectId === projectId) return false;
    sequence.projectId = projectId;
    sequence.updatedAt = Date.now();
    return true;
  }

  private cleanupOrphanSequenceMemberships(): void {
    const sequenceIds = new Set(this.sequences.keys());
    for (const item of this.items.values()) {
      if (item.sequenceId && !sequenceIds.has(item.sequenceId)) {
        item.sequenceId = undefined;
        this.saveItem(item);
      }
    }
  }

  private canAddDependency(fromId: string, toId: string): boolean {
    if (this.items.get(fromId)?.archivedAt || this.items.get(toId)?.archivedAt) return false;
    return this.canLink(fromId, toId);
  }

  /** Graph rules only, whether or not a plan is archived. */
  private canLink(fromId: string, toId: string): boolean {
    if (fromId === toId) return false;

    const from = this.items.get(fromId);
    const to = this.items.get(toId);
    if (!from || !to) return false;
    if (!this.areInSameProject(from, to)) return false;
    if (this.dependencies.some(d => d.fromId === fromId && d.toId === toId)) return false;
    if (this.wouldCreateCycle(fromId, toId)) return false;
    return true;
  }

  private resolveProjectId(dirPath: string): string | null {
    if (!this.projectStore) return null;
    return this.projectStore.findByPath(dirPath)?.id ?? null;
  }

  getProjectIdForDirectory(dirPath: string): string | null {
    return this.resolveProjectId(dirPath);
  }

  /**
   * A project's directory is a property of the project record, NOT something inferred from
   * whatever plans happen to exist. A registered project with no plans must still resolve to its
   * canonical directory.
   */
  getDirectoryForProject(projectId: string): string | null {
    return this.projectStore?.getById(projectId)?.canonicalPath ?? null;
  }

  areInSameProject(
    left: Pick<PlanItem, 'dirPath' | 'projectId'>,
    right: Pick<PlanItem | PlanSequence, 'dirPath' | 'projectId'>,
  ): boolean {
    if (!this.projectStore) return left.dirPath === right.dirPath;
    const leftProjectId = left.projectId ?? this.resolveProjectId(left.dirPath);
    const rightProjectId = right.projectId ?? this.resolveProjectId(right.dirPath);
    return leftProjectId !== null && leftProjectId === rightProjectId;
  }

  /** Check if adding fromId→toId would create a cycle via DFS. */
  private wouldCreateCycle(fromId: string, toId: string): boolean {
    // Adding fromId→toId means "fromId must finish before toId".
    // A cycle exists if toId can already reach fromId through existing edges.
    const visited = new Set<string>();
    const stack = [toId];

    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === fromId) return true;
      if (visited.has(current)) continue;
      visited.add(current);

      // Follow outgoing edges from current
      for (const dep of this.dependencies) {
        if (dep.fromId === current) {
          stack.push(dep.toId);
        }
      }
    }
    return false;
  }

  private claimsOf(item: PlanItem): PlanSessionClaim[] {
    const normalized = normalizePlanClaims(item);
    if (normalized.sessionId) item.sessionId = normalized.sessionId;
    else delete item.sessionId;
    if (normalized.sessionClaims) item.sessionClaims = normalized.sessionClaims;
    else delete item.sessionClaims;
    return [...(item.sessionClaims ?? [])];
  }

  private claimFor(item: PlanItem, sessionId: string): PlanSessionClaim | undefined {
    return this.claimsOf(item).find(claim => claim.sessionId === sessionId);
  }

  private currentClaimStamp(item: PlanItem, sessionId: string): number {
    return Math.max(item.updatedAt ?? 0, this.claimFor(item, sessionId)?.claimedAt ?? 0);
  }

  private writeClaims(item: PlanItem, claims: PlanSessionClaim[]): void {
    const unique = claims.filter((claim, index) =>
      claims.findIndex(entry => entry.sessionId === claim.sessionId) === index);
    if (!unique.length) {
      this.clearClaims(item);
      return;
    }
    item.sessionClaims = unique.map(claim => ({ ...claim }));
    item.sessionId = unique[0].sessionId;
    if (unique.length < 2) delete item.huddle;
  }

  private clearClaims(item: PlanItem): void {
    delete item.sessionId;
    delete item.sessionClaims;
    delete item.huddle;
  }

  /** Recompute ready status for all non-terminal items in a directory.
   * Items transition planning → ready when all dependencies are done.
   * Does not affect active items (coding, review, blocked) or done items.
   */
  private recomputeStartable(dirPath: string): void {
    const items = this.getForDirectory(dirPath);

    for (const item of items) {
      if (ACTIVE_PLAN_STATUSES.has(item.status) || item.status === 'done' || item.status === 'blocked' || item.status === 'suggested') continue;

      const blockers = this.dependencies
        .filter(d => d.toId === item.id)
        .map(d => this.items.get(d.fromId))
        .filter(Boolean);

      const allDone = blockers.length === 0 || blockers.every(b => b!.status === 'done');
      const next = allDone ? 'ready' : 'planning';
      // A computed flip is history, not an edit: stateUpdatedAt keeps meaning "last set".
      if (item.status === next) continue;
      this.emitTransition(item, item.status, next, Date.now());
      item.status = next;
      this.unsaved.add(item.id);
    }
  }

  /** Set a plan's status, stamp it, and report the change on 'plan:state' (history feed). */
  private transition(item: PlanItem, to: PlanStatus, review?: PlanItem['factoryReview']): void {
    const at = Date.now();
    const from = item.status;
    item.status = to;
    item.updatedAt = at;
    item.stateUpdatedAt = at;
    // A pass leaves the plan in review until landing but still needs a history entry.
    if (from !== to || review) this.emitTransition(item, from, to, at, review);
  }

  private emitTransition(item: PlanItem, from: PlanStatus | null, to: PlanStatus, at: number, review?: PlanItem['factoryReview']): void {
    const transition: PlanTransition = {
      ...(review && { reviewerId: review.reviewerId, reviewVerdict: review.verdict, reviewDetails: review.details }),
      planId: item.id,
      ...(item.humanId ? { humanId: item.humanId } : {}),
      dirPath: item.dirPath,
      ...(item.sequenceId ? { sequenceId: item.sequenceId } : {}),
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      from,
      to,
      at,
    };
    this.emit('plan:state', transition);
  }

  private canSetState(item: PlanItem, next: SettablePlanStatus): boolean {
    if (item.status === 'done') return false;
    // 'coding' requires existing or provided sessionId
    if (next === 'coding') {
      if (item.status === 'coding' || item.status === 'ready' || item.status === 'review' || PAUSED_PLAN_STATUSES.has(item.status)) {
        return true;
      }
      return item.status === 'planning' && isStartable(item, this.dependencies, this.getForDirectory(item.dirPath));
    }
    return true;
  }

  /** Migrate old plan statuses to new ones.
   * Current statuses pass through untouched — only legacy names are rewritten,
   * so a reload never downgrades a saved 'coding'/'review' item (and with it,
   * the worker claim that hangs off 'coding').
   * Old states: pending | startable | doing | wait-tests | blocked | question | done
   * New states: planning | ready | coding | review | blocked | done
   * Mapping:
   *   pending → planning
   *   startable → ready
   *   doing → coding
   *   wait-tests → review
   *   question → blocked (with stateInfo="Question pending")
   */
  private migrateOldStatus(status: any, existingStateInfo?: string): { status: PlanStatus; stateInfo?: string } {
    const statusStr = String(status ?? '');

    if (CURRENT_PLAN_STATUSES.has(statusStr as PlanStatus)) {
      return { status: statusStr as PlanStatus, stateInfo: existingStateInfo };
    }

    if (statusStr === 'pending') return { status: 'planning' };
    if (statusStr === 'startable') return { status: 'ready' };
    if (statusStr === 'doing') return { status: 'coding' };
    if (statusStr === 'wait-tests') return { status: 'review' };
    if (statusStr === 'question') return { status: 'blocked', stateInfo: existingStateInfo || 'Question pending' };

    // Unknown status — default to planning
    return { status: 'planning' };
  }
}
