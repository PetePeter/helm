/**
 * Plans store — per-directory plan item state for Vue components.
 *
 * Provides reactive access to plan "doing" and "startable" counts
 * per session and per directory, and a per-directory mirror of plans and
 * sequences for views that read plans outside the plan screen (the Factory
 * board). The mirror owns ONE `plan:changed` subscription. Wraps plan IPC calls.
 */

import { defineStore } from 'pinia';
import { ref, shallowRef } from 'vue';
import type { PlanItem, PlanSequence } from '../../src/types/plan.js';
import { eventsClient, plansClient } from '../ipc/clients.js';

/** The plan IPC the mirror reads. Tests swap in a fake through `setPlanDataSource`. */
export interface PlanDataSource {
  planGetItem(id: string): Promise<PlanItem | null | undefined>;
  planList(dirPath: string): Promise<PlanItem[]>;
  planSequenceList(dirPath: string): Promise<PlanSequence[]>;
  onPlanChanged(callback: (dirPath: string) => void): () => void;
}

export interface DirPlans {
  items: PlanItem[];
  sequences: PlanSequence[];
}

let source: PlanDataSource = {
  planGetItem: id => plansClient.planGetItem(id),
  planList: dir => plansClient.planList(dir),
  planSequenceList: dir => plansClient.planSequenceList?.(dir) ?? Promise.resolve([]),
  onPlanChanged: cb => eventsClient.onPlanChanged?.(cb) ?? (() => {}),
};

export function setPlanDataSource(next: PlanDataSource): void {
  source = next;
}

export const usePlansStore = defineStore('plans', () => {
  /** Count of "doing" plan items per session id — drives badge rendering. */
  const doingCounts = ref<Map<string, number>>(new Map());

  /** Count of "startable" plan items per session id. */
  const startableCounts = ref<Map<string, number>>(new Map());

  /** Plans and sequences per directory, for every directory a view asked for. */
  const byDir = shallowRef<ReadonlyMap<string, DirPlans>>(new Map());
  /** Plan id → its directory, so a view holding only plan ids can name the directory. */
  const dirOfPlan = new Map<string, string>();
  let unsubscribe: (() => void) | null = null;

  // ── Actions ──────────────────────────────────────────────────────────

  async function loadDir(dirPath: string): Promise<void> {
    const [items, sequences] = await Promise.all([source.planList(dirPath), source.planSequenceList(dirPath)]);
    for (const item of items) dirOfPlan.set(item.id, dirPath);
    byDir.value = new Map(byDir.value).set(dirPath, { items, sequences });
  }

  /**
   * Mirror the directories holding these plans, and keep them fresh. Idempotent;
   * the first call subscribes to `plan:changed` once for the whole store.
   */
  function subscribe(): void {
    if (unsubscribe) return;
    unsubscribe = source.onPlanChanged(dirPath => {
      if (byDir.value.has(dirPath)) void loadDir(dirPath).catch(() => {});
    });
  }

  /** Mirror one directory and keep it fresh (a factory's project, whose listed sequences no member may hold). Idempotent. */
  async function trackDir(dirPath: string): Promise<void> {
    subscribe();
    if (!byDir.value.has(dirPath)) await loadDir(dirPath).catch(() => {});
  }

  async function trackPlans(planIds: readonly string[]): Promise<void> {
    subscribe();
    const unknown = planIds.filter(id => !dirOfPlan.has(id));
    const found = await Promise.all(unknown.map(id => source.planGetItem(id).catch(() => null)));
    const dirs = new Set(found.filter((item): item is PlanItem => !!item).map(item => item.dirPath));
    await Promise.all([...dirs].filter(dir => !byDir.value.has(dir)).map(dir => loadDir(dir).catch(() => {})));
  }

  function stopTracking(): void {
    unsubscribe?.();
    unsubscribe = null;
    byDir.value = new Map();
    dirOfPlan.clear();
  }

  function setDoingCount(sessionId: string, count: number) {
    if (count > 0) {
      doingCounts.value.set(sessionId, count);
    } else {
      doingCounts.value.delete(sessionId);
    }
  }

  function setStartableCount(sessionId: string, count: number) {
    if (count > 0) {
      startableCounts.value.set(sessionId, count);
    } else {
      startableCounts.value.delete(sessionId);
    }
  }

  function getDoingCount(sessionId: string): number {
    return doingCounts.value.get(sessionId) ?? 0;
  }

  function getStartableCount(sessionId: string): number {
    return startableCounts.value.get(sessionId) ?? 0;
  }

  function clearCounts() {
    doingCounts.value.clear();
    startableCounts.value.clear();
  }

  return {
    byDir,
    trackPlans,
    trackDir,
    stopTracking,
    doingCounts,
    startableCounts,
    setDoingCount,
    setStartableCount,
    getDoingCount,
    getStartableCount,
    clearCounts,
  };
});
