import type { PlanManager } from './plan-manager.js';

/** Bulk directory cleanup shared by desktop IPC and MCP. */
export interface PlanCleanupCounts {
  donePlans: number;
  emptySequences: number;
}

/** Counts shown before the user confirms a cleanup. */
export function getPlanCleanupCounts(planManager: PlanManager, dirPath: string): PlanCleanupCounts {
  return {
    donePlans: planManager.completedCleanup(dirPath).eligible.length,
    emptySequences: planManager.getEmptySequencesForDirectory(dirPath).length,
  };
}

/** Archives done plans except those with unfinished direct follow-ups. */
export function clearCompletedPlans(planManager: PlanManager, dirPath: string): number {
  return clearCompletedWithCounts(planManager, dirPath).archived;
}

export function clearCompletedWithCounts(planManager: PlanManager, dirPath: string) {
  const { archived, kept } = planManager.archiveCompletedWithCounts(dirPath);
  return { archived: archived.length, kept };
}

/** Archives every sequence in the directory with no live member plans. */
export function clearEmptySequences(planManager: PlanManager, dirPath: string): number {
  return planManager.archiveEmptySequencesForDirectory(dirPath).length;
}
