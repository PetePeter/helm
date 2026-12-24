/**
 * usePlanEditorLinks — the plan editor's Sequence and Blocked-by fields.
 *
 * The editor opens from several places (session plan chip, planner list,
 * canvas, + Add) that do not share loaded planner data, so it loads the
 * plan's own folder itself. Edits apply immediately through the same IPC the
 * canvas uses; the main process broadcasts plan changes, so every planner
 * view refreshes on its own. The plan itself follows those broadcasts too, as
 * `live`; the editor decides which of its fields may take the new value.
 */
import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { PlanDependency, PlanItem, PlanSequence } from '../../src/types/plan.js';
import { eventsClient, plansClient } from '../ipc/clients.js';
import type { PlanClaims } from '../plans/plan-team.js';

export function usePlanEditorLinks(planId: Ref<string | null>, active: Ref<boolean>) {
  const items = ref<PlanItem[]>([]);
  const deps = ref<PlanDependency[]>([]);
  const sequences = ref<PlanSequence[]>([]);
  const sequenceId = ref<string | null>(null);
  const error = ref('');
  /** The plan as the main process has it, following changes made elsewhere. */
  const live = shallowRef<PlanItem | null>(null);
  /** Archived or deleted while open: nothing can be saved any more. */
  const gone = ref(false);
  const claims = computed<PlanClaims>(() => ({ sessionId: live.value?.sessionId, sessionClaims: live.value?.sessionClaims, huddle: live.value?.huddle }));
  let loadToken = 0;
  let planToken = 0;

  async function load(): Promise<void> {
    const id = planId.value;
    const token = ++loadToken;
    if (!id || !active.value) { items.value = []; deps.value = []; sequences.value = []; sequenceId.value = null; return; }
    try {
      const item = await plansClient.planGetItem?.(id) as PlanItem | null;
      if (!item || token !== loadToken) return;
      const [list, depList, seqList] = await Promise.all([
        plansClient.planList?.(item.dirPath),
        plansClient.planDeps?.(item.dirPath),
        plansClient.planSequenceList?.(item.dirPath) ?? Promise.resolve([]),
      ]);
      if (token !== loadToken) return;
      items.value = list ?? [];
      deps.value = depList ?? [];
      sequences.value = [...(seqList ?? [])].sort((a: PlanSequence, b: PlanSequence) => a.order - b.order);
      sequenceId.value = item.sequenceId ?? null;
      error.value = '';
    } catch {
      if (token === loadToken) error.value = 'Could not load links';
    }
  }

  /** Read the plan as it is now. Resolves once `live` holds it, or a newer read has taken over. */
  async function refreshPlan(): Promise<void> {
    const id = planId.value;
    const token = ++planToken;
    if (!id || !active.value) return;
    try {
      const item = await plansClient.planGetItem?.(id) as PlanItem | null | undefined;
      if (token !== planToken || item === undefined) return;
      gone.value = !item || !!item.archivedAt;
      if (item) live.value = item;
    } catch { /* keep the last known plan */ }
  }

  const blockerIds = computed(() => new Set(deps.value.filter(d => d.toId === planId.value).map(d => d.fromId)));
  const blockers = computed(() => items.value.filter(item => blockerIds.value.has(item.id)));

  /** Plans that may block this one: not itself, not already a blocker, and not downstream of it (no cycles). */
  const blockerCandidates = computed(() => {
    const self = planId.value;
    const downstream = new Set<string>();
    const queue = self ? [self] : [];
    while (queue.length) {
      const from = queue.pop()!;
      for (const dep of deps.value) {
        if (dep.fromId === from && !downstream.has(dep.toId)) { downstream.add(dep.toId); queue.push(dep.toId); }
      }
    }
    return items.value.filter(item => item.id !== self && !blockerIds.value.has(item.id) && !downstream.has(item.id));
  });

  async function run(action: () => unknown, failure: string): Promise<void> {
    try { await action(); error.value = ''; } catch { error.value = failure; }
    await load();
  }

  function setSequence(next: string | null): Promise<void> {
    const id = planId.value;
    if (!id || next === sequenceId.value) return Promise.resolve();
    return run(() => plansClient.planSequenceAssign?.(id, next), 'Could not change sequence');
  }

  function addBlocker(fromId: string): Promise<void> {
    const id = planId.value;
    if (!id || !fromId) return Promise.resolve();
    return run(() => plansClient.planAddDep?.(fromId, id), 'Could not add blocker');
  }

  function removeBlocker(fromId: string): Promise<void> {
    const id = planId.value;
    if (!id) return Promise.resolve();
    return run(() => plansClient.planRemoveDep?.(fromId, id), 'Could not remove blocker');
  }

  watch([planId, active], () => { live.value = null; gone.value = false; void load(); void refreshPlan(); }, { immediate: true });
  const offPlanChanged = eventsClient.onPlanChanged?.(() => { void refreshPlan(); });
  onScopeDispose(() => offPlanChanged?.());

  return { live, gone, refreshPlan, claims, sequences, sequenceId, blockers, blockerCandidates, error, setSequence, addBlocker, removeBlocker };
}
