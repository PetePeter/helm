<script setup lang="ts">
import {
  closeConfirm, getCloseConfirmCallback, setCloseConfirmCallback,
  getCloseConfirmCancelCallback, setCloseConfirmCancelCallback,
  contextMenu,
  hideContextMenu,
  planDeleteConfirm, getPlanDeleteCallback, setPlanDeleteCallback,
  bulkCleanup, getBulkCleanupCallback,
  quickSpawn, getQuickSpawnCallback, closeQuickSpawn,
  dirPicker, closeDirPicker,
  formModal, getFormModalResolve,
  runtimeGroupName, getRuntimeGroupNameCallback, closeRuntimeGroupNameModal,
  runtimeGroupClose, getRuntimeGroupCloseCallback, closeRuntimeGroupCloseModal,
  runtimeGroupMove, closeRuntimeGroupMoveSubmenu,
} from '../../stores/modal-bridge.js';
import { computed } from 'vue';
import { useRolePicker } from '../../composables/useRolePicker.js';
import { ADHOC } from '../settings/tools/role-form.js';
import { useRuntimeGroupActions } from '../../composables/useRuntimeGroupActions.js';
import type { ScheduledTask, ScheduledTaskHistoryEntry } from '../../../src/types/scheduled-task.js';
import CloseConfirmModal from '../modals/CloseConfirmModal.vue';
import PlanDeleteConfirmModal from '../modals/PlanDeleteConfirmModal.vue';
import QuickSpawnModal from '../modals/QuickSpawnModal.vue';
import ContextMenu from '../modals/ContextMenu.vue';
import DirPickerModal from '../modals/DirPickerModal.vue';
import FormModal from '../modals/FormModal.vue';
import BindingEditorModal from '../modals/BindingEditorModal.vue';
import EscProtectionModal from '../modals/EscProtectionModal.vue';
import BulkCleanupModal from '../modals/BulkCleanupModal.vue';
import BroadcastModal from '../modals/BroadcastModal.vue';
import RuntimeGroupNameModal from '../modals/RuntimeGroupNameModal.vue';
import RuntimeGroupCloseDialog from '../modals/RuntimeGroupCloseDialog.vue';
import RuntimeGroupMoveSubmenu from '../modals/RuntimeGroupMoveSubmenu.vue';
import ScheduledTasksTab from '../settings/pages/ScheduledTasksTab.vue';
import ToastNotification from '../ToastNotification.vue';
import type { ContextMenuAction } from '../../../src/types/context-menu.js';

defineProps<{
  cliTypes: string[];
  contextMenuTargetSessionId: string | null;
  contextMenuSelectedText: string;
  contextMenuHasSelection: boolean;
  contextMenuPosition?: { x: number; y: number } | null;
  contextMenuIsInGrid: boolean;
  contextMenuGroupName?: string | null;
  contextMenuMode?: 'terminal' | 'session' | 'chat';
  contextMenuSessionFlags?: { locked: boolean; frozen: boolean; keepWarm: boolean; hidden: boolean; remote: boolean; hooked: boolean; factoryMember: boolean };
  bindingEditorVisible: boolean;
  bindingEditorButton: string;
  bindingEditorProfileName: string;
  bindingEditorBinding: any;
  schedulerPopupVisible: boolean;
  schedulerPopupTaskId: string | null;
  schedulerPopupPrefill?: Partial<ScheduledTaskHistoryEntry> | null;
}>();

const emit = defineEmits<{
  'close-session': [sessionId: string];
  'context-menu-action': [action: ContextMenuAction];
  'dir-select': [path: string, cliType: string, machineId: string, roleId: string];
  /** "Choose another tool" in the role warning: reopen Quick Spawn on this tool. */
  'choose-tool': [cliType: string];
  'update:bindingEditorVisible': [visible: boolean];
  'binding-save': [binding: any];
  'update:schedulerPopupVisible': [visible: boolean];
  'task-created': [task: ScheduledTask];
  'task-updated': [task: ScheduledTask];
  'task-cancelled': [taskId: string];
}>();


function onCancelClose(): void {
  closeConfirm.visible = false;
  closeConfirm.mode = 'session';
  getCloseConfirmCancelCallback()?.();
  setCloseConfirmCallback(null);
  setCloseConfirmCancelCallback(null);
}

function onConfirmClose(): void {
  closeConfirm.visible = false;
  const cb = getCloseConfirmCallback();
  if (cb) {
    cb(closeConfirm.sessionId);
  } else {
    emit('close-session', closeConfirm.sessionId);
  }
  closeConfirm.mode = 'session';
  setCloseConfirmCallback(null);
  setCloseConfirmCancelCallback(null);
}

function onPlanDeleteConfirm(): void {
  planDeleteConfirm.visible = false;
  const cb = getPlanDeleteCallback();
  setPlanDeleteCallback(null);
  cb?.();
}

function onPlanDeleteCancel(): void {
  planDeleteConfirm.visible = false;
  setPlanDeleteCallback(null);
}

function onBulkCleanupConfirm(): void {
  bulkCleanup.visible = false;
  getBulkCleanupCallback()?.();
}



function onQuickSpawnSelect(cliType: string, machineId?: string): void {
  const cb = getQuickSpawnCallback();
  closeQuickSpawn();
  cb?.(cliType, machineId);
}

// The role row is for this PC only: a remote spawn goes through the peer, which takes no role.
const rolePicker = useRolePicker(() => dirPicker.visible && !dirPicker.machineId, () => dirPicker.cliType, () => dirPicker.roleId);
const dirPickerRoles = computed(() => dirPicker.machineId ? undefined : rolePicker.options.value);

function onDirPickerSelect(path: string, machineId = ''): void {
  const { cliType, roleId } = dirPicker;
  closeDirPicker();
  emit('dir-select', path, cliType, machineId, machineId ? ADHOC : roleId);
}

function onDirPickerChooseTool(): void {
  emit('choose-tool', dirPicker.cliType);
}

function onFormModalSave(values: Record<string, string>): void {
  formModal.visible = false;
  getFormModalResolve()?.(values);
}

function onFormModalCancel(): void {
  formModal.visible = false;
  getFormModalResolve()?.(null);
}

function onRuntimeGroupNameSubmit(name: string, color?: string): void {
  const cb = getRuntimeGroupNameCallback();
  closeRuntimeGroupNameModal();
  cb?.(name, color);
}

function onRuntimeGroupNameCancel(): void {
  closeRuntimeGroupNameModal();
}

function onRuntimeGroupCloseConfirm(mode: 'keep' | 'closeAll'): void {
  const cb = getRuntimeGroupCloseCallback();
  closeRuntimeGroupCloseModal();
  cb?.(mode);
}

function onRuntimeGroupCloseCancel(): void {
  closeRuntimeGroupCloseModal();
}

const runtimeGroupActions = useRuntimeGroupActions();

function onRuntimeGroupMovePick(groupId: string): void {
  const sessionId = runtimeGroupMove.sessionId;
  closeRuntimeGroupMoveSubmenu();
  if (sessionId) void runtimeGroupActions.moveToGroup(groupId, sessionId);
}

function onRuntimeGroupMoveNewGroup(): void {
  const sessionId = runtimeGroupMove.sessionId;
  closeRuntimeGroupMoveSubmenu();
  if (sessionId) runtimeGroupActions.promptCreate(sessionId);
}

function onRuntimeGroupMoveCancel(): void {
  closeRuntimeGroupMoveSubmenu();
}
</script>

<template>
  <CloseConfirmModal
    v-model:visible="closeConfirm.visible"
    :session-name="closeConfirm.sessionName"
    :count="closeConfirm.count"
    :mode="closeConfirm.mode"
    @confirm="onConfirmClose"
    @cancel="onCancelClose"
  />

  <PlanDeleteConfirmModal
    v-model:visible="planDeleteConfirm.visible"
    :plan-title="planDeleteConfirm.planTitle"
    :item-kind="planDeleteConfirm.itemKind"
    :title="planDeleteConfirm.title"
    :message="planDeleteConfirm.message"
    :confirm-label="planDeleteConfirm.confirmLabel"
    @confirm="onPlanDeleteConfirm"
    @cancel="onPlanDeleteCancel"
  />

  <BulkCleanupModal
    v-model:visible="bulkCleanup.visible"
    :title="bulkCleanup.title"
    :lines="bulkCleanup.lines"
    :dir-name="bulkCleanup.dirName"
    @confirm="onBulkCleanupConfirm"
    @cancel="bulkCleanup.visible = false"
  />

  <QuickSpawnModal
    v-model:visible="quickSpawn.visible"
    :cli-types="cliTypes"
    :preselected-cli-type="quickSpawn.preselectedCliType"
    :machine-aware="quickSpawn.machineAware"
    @select="onQuickSpawnSelect"
    @cancel="closeQuickSpawn()"
  />

  <ContextMenu
    v-model:visible="contextMenu.visible"
    :has-selection="contextMenuHasSelection"
    :target-session-id="contextMenuTargetSessionId"
    :selected-text="contextMenuSelectedText"
    :position="contextMenuPosition"
    :is-in-grid="contextMenuIsInGrid"
    :current-group-name="contextMenuGroupName ?? null"
    :mode="contextMenuMode"
    :session-flags="contextMenuSessionFlags"
    @action="emit('context-menu-action', $event)"
    @cancel="hideContextMenu()"
  />

  <DirPickerModal
    v-model:visible="dirPicker.visible"
    :cli-type="dirPicker.cliType"
    :items="dirPicker.items"
    :preselected-path="dirPicker.preselectedPath"
    :machine-id="dirPicker.machineId"
    :loading="dirPicker.loading"
    :error="dirPicker.error"
    :roles="dirPickerRoles"
    v-model:role-id="dirPicker.roleId"
    :role-warning="rolePicker.warning.value"
    @select="onDirPickerSelect"
    @choose-tool="onDirPickerChooseTool"
    @cancel="closeDirPicker()"
  />

  <FormModal
    v-model:visible="formModal.visible"
    :title="formModal.title"
    :fields="formModal.fields"
    @save="onFormModalSave"
    @cancel="onFormModalCancel"
  />


  <BindingEditorModal
    :visible="bindingEditorVisible"
    :button-name="bindingEditorButton"
    :profile-name="bindingEditorProfileName"
    :binding="bindingEditorBinding"
    @update:visible="emit('update:bindingEditorVisible', $event)"
    @save="emit('binding-save', $event)"
    @cancel="emit('update:bindingEditorVisible', false)"
  />

  <RuntimeGroupNameModal
    :visible="runtimeGroupName.visible"
    :mode="runtimeGroupName.mode"
    :initial-name="runtimeGroupName.initialName"
    :initial-color="runtimeGroupName.initialColor"
    @submit="onRuntimeGroupNameSubmit"
    @cancel="onRuntimeGroupNameCancel"
    @update:visible="runtimeGroupName.visible = $event"
  />

  <RuntimeGroupCloseDialog
    :visible="runtimeGroupClose.visible"
    :group-name="runtimeGroupClose.groupName"
    :member-count="runtimeGroupClose.memberCount"
    @confirm="onRuntimeGroupCloseConfirm"
    @cancel="onRuntimeGroupCloseCancel"
    @update:visible="runtimeGroupClose.visible = $event"
  />

  <RuntimeGroupMoveSubmenu
    :visible="runtimeGroupMove.visible"
    :current-group-id="runtimeGroupMove.currentGroupId"
    :groups="runtimeGroupMove.groups"
    @pick="onRuntimeGroupMovePick"
    @new-group="onRuntimeGroupMoveNewGroup"
    @cancel="onRuntimeGroupMoveCancel"
    @update:visible="runtimeGroupMove.visible = $event"
  />

  <BroadcastModal />

  <EscProtectionModal />


  <div
    v-if="schedulerPopupVisible"
    class="scheduler-popup-backdrop"
    @click.self="emit('update:schedulerPopupVisible', false)"
  >
    <div class="scheduler-popup">
      <ScheduledTasksTab
        popup
        :initial-create="schedulerPopupTaskId === null"
        :initial-edit-task-id="schedulerPopupTaskId"
        :initial-prefill="schedulerPopupPrefill ?? null"
        @task-created="emit('task-created', $event)"
        @task-updated="emit('task-updated', $event)"
        @task-cancelled="emit('task-cancelled', $event)"
        @close="emit('update:schedulerPopupVisible', false)"
      />
    </div>
  </div>

  <ToastNotification />
</template>

<style scoped>
.scheduler-popup-backdrop {
  position: fixed;
  inset: 0;
  z-index: 900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.45);
}

.scheduler-popup {
  width: min(760px, calc(100vw - 48px));
  max-height: calc(100vh - 48px);
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-primary);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
}
</style>
