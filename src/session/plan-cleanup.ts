import type { PlanManager } from './plan-manager.js';
import type { ContextManager } from './context-manager.js';

/**
 * Bulk directory cleanup (P-0805), shared by the desktop IPC handlers and the
 * MCP tools (P-0812) so the phone and the desktop clear exactly the same set.
 * Clearing archives (P-2600): items leave planning but stay findable by id.
 * Order matters for "Clear unused": sequences go first, because archiving one
 * releases its context bindings — that is what makes those contexts unreferenced.
 */

export interface PlanCleanupCounts {
  donePlans: number;
  emptySequences: number;
  unreferencedContexts: number;
  /** What "Clear unused" archives: unreferenced contexts plus contexts bound only to empty sequences. */
  unusedContexts: number;
}

/** Counts shown before the user confirms a cleanup — computed without mutating anything. */
export function getPlanCleanupCounts(
  planManager: PlanManager,
  contextManager: ContextManager | undefined,
  dirPath: string,
): PlanCleanupCounts {
  const projectId = planManager.getProjectIdForDirectory(dirPath);
  const emptySequenceIds = new Set(planManager.getEmptySequencesForDirectory(dirPath).map(s => s.id));
  const contexts = projectId && contextManager ? contextManager.listForProject(projectId) : [];
  const bindingsOf = (id: string) => contextManager?.getBindingsForContext(id) ?? [];
  return {
    donePlans: planManager.completedCleanup(dirPath).eligible.length,
    emptySequences: emptySequenceIds.size,
    unreferencedContexts: contexts.filter(c => bindingsOf(c.id).length === 0).length,
    unusedContexts: contexts.filter(c => bindingsOf(c.id).every(
      b => b.targetType === 'sequence' && emptySequenceIds.has(b.targetId),
    )).length,
  };
}

/**
 * Archives the directory's done plans and releases their context bindings.
 * Attachments stay, so an archived plan can still be viewed whole. Returns the count archived.
 */
export function clearCompletedPlans(
  planManager: PlanManager,
  contextManager: ContextManager | undefined,
  dirPath: string,
): number {
  return clearCompletedWithCounts(planManager, contextManager, dirPath).archived;
}

export function clearCompletedWithCounts(
  planManager: PlanManager,
  contextManager: ContextManager | undefined,
  dirPath: string,
) {
  const { archived, kept } = planManager.archiveCompletedWithCounts(dirPath);
  for (const item of archived) contextManager?.removeBindingsForTarget('plan', item.id);
  return { archived: archived.length, kept };
}

/** Archives plan-less sequences and releases their context bindings. Returns the count archived. */
export function clearEmptySequences(
  planManager: PlanManager,
  contextManager: ContextManager | undefined,
  dirPath: string,
): number {
  const archived = planManager.archiveEmptySequencesForDirectory(dirPath);
  for (const sequence of archived) contextManager?.removeBindingsForTarget('sequence', sequence.id);
  return archived.length;
}

/** Archives the directory's project contexts that have no bindings left. Returns the count archived. */
export function clearUnreferencedContexts(
  planManager: PlanManager,
  contextManager: ContextManager | undefined,
  dirPath: string,
): number {
  const projectId = planManager.getProjectIdForDirectory(dirPath);
  return projectId ? contextManager?.archiveUnreferencedForProject(projectId) ?? 0 : 0;
}
