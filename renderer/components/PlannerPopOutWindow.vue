<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import PlanScreen from './panels/PlanScreen.vue';
import ItemEditor from './panels/ItemEditor.vue';
import { useItemEditor } from '../composables/useItemEditor.js';
import { eventsClient, sessionsClient } from '../ipc/clients.js';
import {
  showPlanScreen,
  hidePlanScreen,
  refreshCanvasIfVisible,
  planScreenState,
  planSessionNames,
  watchTaskTimers,
  openPlanRef,
  onPlanAddDependency,
  onPlanAddNode,
  onPlanAssignSequence,
  onPlanCleanup,
  onPlanCreateSequence,
  onPlanDeleteSequence,
  onPlanDeleteSequenceWithPlans,
  onPlanExportDirectory,
  onPlanOpenExternal,
  onPlanNodeApply,
  onPlanNodeClick,
  onPlanNodeComplete,
  onPlanNodeDelete,
  onPlanNodeEdit,
  onPlanRemoveDependency,
  onPlanUpdateSequence,
  toggleHasAttachmentFilter,
  toggleRelatedFocus,
  toggleStatusFilter,
  toggleTypeFilter,
  resetFilters,
  setTextFilter,
  setPlanEditorOpener,
  setItemEditorCloser,
  setItemEditorVisibilityChecker,
  setPlanChangesChecker,
} from '../plans/plan-screen.js';
import { useAppStore } from '../stores/app.js';
import { loadStoredSessions } from '../session-store.js';

const props = defineProps<{ dirPath: string }>();
const appStore = useAppStore();
let disposed = false;
let sessionLoadGeneration = 0;
let appliedSessionLoad = 0;

const {
  itemEditorVisible,
  itemEditorSessionId,
  itemEditorLabel,
  itemEditorText,
  itemEditorPlanId,
  itemEditorPlanStatus,
  itemEditorPlanStateInfo,
  itemEditorPlanType,
  itemEditorPlanSize,
  itemEditorPlanHumanId,
  itemEditorPlanCreatedAt,
  itemEditorPlanStateUpdatedAt,
  itemEditorPlanCallbacks,
  itemEditorCompletionNotes,
  itemEditorRef,
  openPlanEditor,
  closeItemEditor,
  onPlanSave,
  onPlanApply,
  onPlanDone,
  onPlanDelete,
  hasUnsavedChanges,
} = useItemEditor();

let offPlanChanged: (() => void) | null = null;
let planChangeTimer: ReturnType<typeof setTimeout> | null = null;
let offSessionUpdated: (() => void) | null = null;
let offSessionSpawned: (() => void) | null = null;
let offSessionRemoved: (() => void) | null = null;
let sessionReloadTimer: ReturnType<typeof setTimeout> | null = null;
let sessionReloadMaxTimer: ReturnType<typeof setTimeout> | null = null;
const SESSION_RELOAD_DEBOUNCE_MS = 50;
const SESSION_RELOAD_MAX_WAIT_MS = 250;

async function loadSessions(): Promise<void> {
  const generation = ++sessionLoadGeneration;
  const sessions = await loadStoredSessions();
  const activeSessionId = (await sessionsClient.sessionGetActive())?.id ?? null;
  // Superseded reads still apply: under constant activity a newer one is always pending.
  if (disposed || generation < appliedSessionLoad) return;
  appliedSessionLoad = generation;
  appStore.setSessions(sessions);
  appStore.setActiveSessionId(activeSessionId);
}

function flushSessionReload(): void {
  if (sessionReloadTimer) clearTimeout(sessionReloadTimer);
  if (sessionReloadMaxTimer) clearTimeout(sessionReloadMaxTimer);
  sessionReloadTimer = null;
  sessionReloadMaxTimer = null;
  void loadSessions();
}

function scheduleSessionReload(): void {
  if (sessionReloadTimer) clearTimeout(sessionReloadTimer);
  else sessionReloadMaxTimer = setTimeout(flushSessionReload, SESSION_RELOAD_MAX_WAIT_MS);
  sessionReloadTimer = setTimeout(flushSessionReload, SESSION_RELOAD_DEBOUNCE_MS);
}

async function closeWindow(): Promise<void> {
  hidePlanScreen();
  window.close();
}

onMounted(async () => {
  document.title = `${props.dirPath} - Plans`;
  setPlanEditorOpener(openPlanEditor);
  setItemEditorCloser(closeItemEditor);
  setItemEditorVisibilityChecker(() => itemEditorVisible.value);
  setPlanChangesChecker(hasUnsavedChanges);

  offSessionUpdated = eventsClient.onSessionUpdated?.(scheduleSessionReload) ?? null;
  offSessionSpawned = eventsClient.onSessionSpawned?.(scheduleSessionReload) ?? null;
  offSessionRemoved = eventsClient.onSessionRemoved?.(scheduleSessionReload) ?? null;
  window.addEventListener('focus', loadSessions);

  await loadSessions();
  if (disposed) return;
  await showPlanScreen(props.dirPath);
  if (disposed) return;

  // Any folder: opened on a worktree this lists its project's plans, whose
  // folder is not this window's own. Debounced to coalesce rapid events.
  offPlanChanged = eventsClient.onPlanChanged(() => {
    if (planChangeTimer) clearTimeout(planChangeTimer);
    planChangeTimer = setTimeout(() => {
      planChangeTimer = null;
      void refreshCanvasIfVisible();
    }, 50);
  });
});

const stopTaskTimers = watchTaskTimers();
onUnmounted(() => {
  disposed = true;
  stopTaskTimers();
  offPlanChanged?.();
  if (planChangeTimer) clearTimeout(planChangeTimer);
  offSessionUpdated?.();
  offSessionSpawned?.();
  offSessionRemoved?.();
  if (sessionReloadTimer) clearTimeout(sessionReloadTimer);
  if (sessionReloadMaxTimer) clearTimeout(sessionReloadMaxTimer);
  window.removeEventListener('focus', loadSessions);
  closeItemEditor();
  hidePlanScreen();
});
</script>

<template>
  <div class="planner-popout-window">
    <ItemEditor
      v-if="itemEditorVisible"
      ref="itemEditorRef"
      :visible="itemEditorVisible"
      :session-id="itemEditorSessionId"
      :initial-label="itemEditorLabel"
      :initial-text="itemEditorText"
      :plan-id="itemEditorPlanId"
      :plan-status="itemEditorPlanStatus"
      :plan-state-info="itemEditorPlanStateInfo"
      :plan-type="itemEditorPlanType"
      :plan-size="itemEditorPlanSize"
      :plan-human-id="itemEditorPlanHumanId"
      :plan-created-at="itemEditorPlanCreatedAt"
      :plan-state-updated-at="itemEditorPlanStateUpdatedAt"
      :plan-callbacks="itemEditorPlanCallbacks"
      :completion-notes="itemEditorCompletionNotes"
      @close="closeItemEditor"
      @plan-save="onPlanSave"
      @plan-apply="onPlanApply"
      @plan-done="onPlanDone"
      @plan-delete="onPlanDelete"
    />
    <PlanScreen
      :visible="true"
      :dir-path="planScreenState.currentDir"
      :items="planScreenState.items"
      :deps="planScreenState.deps"
      :sequences="planScreenState.sequences"
      :layout="planScreenState.layout"
      :selected-id="planScreenState.selectedId"
      :selected-ids="planScreenState.selectedIds"
      :notice="planScreenState.notice"
      :related-focus-root-id="planScreenState.relatedFocusRootId"
      :related-focus-ids="planScreenState.relatedFocusIds"
      :related-transient-ids="planScreenState.relatedTransientIds"
      :filters="planScreenState.filters"
      :text-filter="planScreenState.textFilter"
      :attachment-has-any="planScreenState.attachmentHasAny"
      :task-next-checks="planScreenState.taskNextChecks"
      :session-names="planSessionNames()"
      :can-open-session="false"
      @task-watch="openPlanRef"
      :can-pop-out="false"
      @close="closeWindow()"
      @add-node="onPlanAddNode()"
      @export-dir="onPlanExportDirectory()"
      @open-plan-external="onPlanOpenExternal()"
      @cleanup="onPlanCleanup()"
      @create-sequence="onPlanCreateSequence"
      @assign-sequence="onPlanAssignSequence"
      @update-sequence="onPlanUpdateSequence"
      @delete-sequence="onPlanDeleteSequence"
      @delete-sequence-with-plans="onPlanDeleteSequenceWithPlans"
      @node-click="onPlanNodeClick"
      @edit-node="onPlanNodeEdit"
      @apply-node="onPlanNodeApply"
      @complete-node="onPlanNodeComplete"
      @delete-node="onPlanNodeDelete"
      @add-dep="onPlanAddDependency"
      @remove-dep="onPlanRemoveDependency"
      @toggle-related-focus="toggleRelatedFocus()"
      @toggle-type-filter="toggleTypeFilter"
      @toggle-status-filter="toggleStatusFilter"
      @toggle-has-attachment-filter="toggleHasAttachmentFilter"
      @reset-filters="resetFilters()"
      @set-text-filter="setTextFilter"
    />
  </div>
</template>

<style scoped>
.planner-popout-window {
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
</style>
