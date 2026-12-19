<script setup lang="ts">
import AppButton from '../common/AppButton.vue';
/**
 * ItemEditor.vue — The one large overlay editor for plan items and contexts
 * (session plan chip, planner list, canvas, + Add): fields left, body right.
 */
import { ref, computed, watch, nextTick, toRef } from 'vue';
import type { PlanStatus } from '../../../src/types/plan.js';
import type { PlanAttachment } from '../../../src/types/plan-attachment.js';
import { formatDateTime } from '../../utils/date-format.js';
import { getDisplayTitle } from '../../types.js';
import { PLAN_SIZES, PLAN_SIZE_EFFORT, type PlanSize } from '../../../src/types/plan.js';
import PromptTextarea from '../common/PromptTextarea.vue';
import Badge from '../common/Badge.vue';
import PlanChip from '../chips/PlanChip.vue';
import { attachmentsClient, dialogClient } from '../../ipc/clients.js';
import { usePlanEditorLinks } from '../../composables/usePlanEditorLinks.js';
import { copyPlanRef } from '../../composables/useCopyPlanRef.js';

type ContextBoundPlan = {
  id: string;
  title: string;
  humanId?: string;
  type?: 'bug' | 'feature' | 'research';
  status?: PlanStatus;
};

export interface PlanCallbacks {
  onSave: (updates: { title: string; description: string; status: PlanStatus; stateInfo?: string; type?: 'bug' | 'feature' | 'research'; size?: PlanSize; autoImplement?: boolean; completionRecap?: boolean }) => void;
  onDelete: () => void;
  onDone?: () => void;
  onApply?: () => void;
  onAccept?: () => void;
  onReject?: () => void;
  onClose?: () => void;
}

export interface ContextCallbacks {
  onSave: (updates: { title: string; content: string; type: string; permission: 'readonly' | 'writable' }) => void;
  onDelete: () => void;
  onUnbind?: (targetType: 'plan' | 'sequence', targetId: string) => void;
  onBind?: (targetType: 'plan' | 'sequence', targetId: string) => void;
  onClose?: () => void;
}

export interface ItemEditorProps {
  visible: boolean;
  mode: 'plan' | 'context';
  sessionId: string;
  initialLabel?: string;
  initialText?: string;
  planId?: string | null;
  planStatus?: PlanStatus;
  planStateInfo?: string;
  planHumanId?: string;
  planCreatedAt?: number | null;
  planStateUpdatedAt?: number | null;
  planType?: 'bug' | 'feature' | 'research';
  planSize?: PlanSize;
  planAutoImplement?: boolean;
  planCompletionRecap?: boolean;
  planCallbacks?: PlanCallbacks | null;
  contextId?: string | null;
  contextType?: string;
  contextPermission?: 'readonly' | 'writable';
  contextCallbacks?: ContextCallbacks | null;
  contextBoundPlans?: ContextBoundPlan[];
  contextBoundSequences?: Array<{ id: string; title: string }>;
  /** Plans and sequences the context can be bound to now (not already bound). */
  contextBindTargets?: { plans: ContextBoundPlan[]; sequences: Array<{ id: string; title: string }> };
  contextPendingUnbindCount?: number;
  completionNotes?: string;
}

const props = withDefaults(defineProps<ItemEditorProps>(), {
  initialLabel: '',
  initialText: '',
  planId: null,
  planStatus: 'planning',
  planStateInfo: '',
  planHumanId: '',
  planCreatedAt: null,
  planStateUpdatedAt: null,
  planType: undefined,
  planSize: undefined,
  planAutoImplement: false,
  planCompletionRecap: false,
  planCallbacks: null,
  contextId: null,
  contextType: 'Knowledge',
  contextPermission: 'readonly',
  contextCallbacks: null,
  contextBoundPlans: undefined,
  contextBoundSequences: undefined,
  contextBindTargets: undefined,
  contextPendingUnbindCount: 0,
  completionNotes: '',
});

const emit = defineEmits<{
  'update:visible': [visible: boolean];
  close: [];
  'plan-save': [updates: { title: string; description: string; status: PlanStatus; stateInfo?: string; type?: 'bug' | 'feature' | 'research'; size?: PlanSize; autoImplement?: boolean; completionRecap?: boolean }];
  'plan-apply': [];
  'plan-done': [];
  'plan-delete': [];
  'context-save': [updates: { title: string; content: string; type: string; permission: 'readonly' | 'writable' }];
  'context-delete': [];
}>();

const label = ref(props.initialLabel);
const text = ref(props.initialText);
const status = ref<PlanStatus>(props.planStatus);
const stateInfo = ref(props.planStateInfo);
const type = ref<'bug' | 'feature' | 'research' | undefined>(props.planType);
const size = ref<PlanSize | undefined>(props.planSize);
const autoImplement = ref(Boolean(props.planAutoImplement));
const completionRecap = ref(false);
const saveStatus = ref<'clean' | 'unsaved' | 'saving' | 'saved'>('clean');
const autoSaveTimer = ref<ReturnType<typeof setTimeout> | null>(null);
const focusIndex = ref(0);
const hydratingFromProps = ref(false);

const origLabel = ref(props.initialLabel);
const origText = ref(props.initialText);
const origStatus = ref<PlanStatus>(props.planStatus);
const origStateInfo = ref(props.planStateInfo);
const origType = ref<'bug' | 'feature' | 'research' | undefined>(props.planType);
const origSize = ref<PlanSize | undefined>(props.planSize);
const origAutoImplement = ref(Boolean(props.planAutoImplement));
const origCompletionRecap = ref(false);
const ctxType = ref(props.contextType);
const ctxPermission = ref<'readonly' | 'writable'>(props.contextPermission);
const origCtxType = ref(props.contextType);
const origCtxPermission = ref(props.contextPermission);
const ctxTypeInputRef = ref<HTMLInputElement | null>(null);
const ctxPermissionSelectRef = ref<HTMLSelectElement | null>(null);

const labelInputRef = ref<HTMLInputElement | null>(null);
const stateSelectRef = ref<HTMLSelectElement | null>(null);
const stateInfoRef = ref<HTMLInputElement | null>(null);
const typeSelectRef = ref<HTMLSelectElement | null>(null);
const autoImplementRef = ref<HTMLInputElement | null>(null);
const sizeSelectRef = ref<HTMLSelectElement | null>(null);
const completionRecapRef = ref<HTMLInputElement | null>(null);
const fieldsRef = ref<HTMLElement | null>(null);
const bodyPromptRef = ref<InstanceType<typeof PromptTextarea> | null>(null);

const attachments = ref<PlanAttachment[]>([]);
const attachmentsLoading = ref(false);
const attachmentBusyId = ref<string | null>(null);
const attachmentError = ref('');

const isPlan = computed(() => props.mode === 'plan');
const links = usePlanEditorLinks(toRef(props, 'planId'), computed(() => props.visible && props.mode === 'plan'));
const blockerPick = ref('');
const bindPick = ref('');
const isContext = computed(() => props.mode === 'context');
const hasContextBindings = computed(() =>
  isContext.value && ((props.contextBoundPlans?.length ?? 0) + (props.contextBoundSequences?.length ?? 0)) > 0,
);
const activePlanStatus = computed<PlanStatus>(() => (
  stateSelectRef.value?.disabled ? props.planStatus : status.value
));

const titleText = computed(() => {
  if (isContext.value) return 'Edit Context';
  const statusLabels: Record<string, string> = {
    planning: '⏸ Planning', ready: '▶ Ready', coding: '🔄 Coding', review: '⏳ Review', blocked: '⛔ Blocked', done: '✓ Done', suggested: '💡 Suggested',
  };
  return `🗺️ Edit Plan · ${statusLabels[activePlanStatus.value] ?? activePlanStatus.value}`;
});

const showPlanStateSelect = computed(() => isPlan.value);
const showPlanStateInfo = computed(() => isPlan.value);
const requiresStateInfo = computed(() => isPlan.value && (status.value === 'blocked' || status.value === 'done'));
const canSavePlan = computed(() => {
  if (!requiresStateInfo.value) return true;
  const trimmed = stateInfo.value.trim();
  return status.value === 'done' ? trimmed.length >= 10 : trimmed.length > 0;
});

const showDoneButton = computed(() => isPlan.value && !!props.planCallbacks?.onDone && (activePlanStatus.value === 'coding' || activePlanStatus.value === 'review'));
const showSuggestionActions = computed(() => isPlan.value && props.planStatus === 'suggested');
const showApplyButton = computed(() => (!!props.planCallbacks?.onApply && (activePlanStatus.value === 'ready' || activePlanStatus.value === 'coding' || activePlanStatus.value === 'review')));
const applyButtonText = computed(() => (activePlanStatus.value === 'coding' || activePlanStatus.value === 'review') ? '↻ Apply Again' : '▶ Apply');

const STATUS_ICONS: Record<PlanStatus, string> = {
  planning: '⚪',
  ready: '🔵',
  coding: '🟢',
  review: '⏳',
  blocked: '⛔',
  done: '✅',
  suggested: '💡',
};

const hasUnsavedChanges = computed(() => {
  if (isContext.value) return label.value !== origLabel.value || text.value !== origText.value || ctxType.value !== origCtxType.value || ctxPermission.value !== origCtxPermission.value || props.contextPendingUnbindCount > 0;
  return label.value !== origLabel.value || text.value !== origText.value || status.value !== origStatus.value || stateInfo.value !== origStateInfo.value || type.value !== origType.value || size.value !== origSize.value || autoImplement.value !== origAutoImplement.value || completionRecap.value !== origCompletionRecap.value;
});

const SAVE_STATUS_TEXT: Record<typeof saveStatus.value, string> = { clean: '', unsaved: '● Unsaved', saving: '◑ Saving…', saved: '✓ Saved' };
const saveStatusText = computed(() => SAVE_STATUS_TEXT[saveStatus.value]);

const planMetaText = computed(() => {
  if (!isPlan.value) return '';
  const parts: string[] = [];
  if (props.planHumanId) parts.push(props.planHumanId);
  if (props.planCreatedAt) parts.push(`Created ${formatDateTime(props.planCreatedAt)}`);
  if (props.planStateUpdatedAt) parts.push(`State ${formatDateTime(props.planStateUpdatedAt)}`);
  return parts.join('  ·  ');
});

type FocusableTarget = HTMLElement | { focus: () => void };

const focusableElements = computed<FocusableTarget[]>(() => {
  const elements: (HTMLElement | null)[] = [labelInputRef.value];
  if (showPlanStateSelect.value) {
    elements.push(typeSelectRef.value);
    elements.push(sizeSelectRef.value);
    elements.push(stateSelectRef.value);
    if (showPlanStateInfo.value) elements.push(stateInfoRef.value);
    elements.push(autoImplementRef.value);
    elements.push(completionRecapRef.value);
  }
  if (isContext.value) {
    elements.push(ctxTypeInputRef.value);
    elements.push(ctxPermissionSelectRef.value);
  }
  const focusables: FocusableTarget[] = elements.filter(Boolean) as HTMLElement[];
  for (const el of fieldsRef.value?.querySelectorAll<HTMLElement>('[data-editor-link]') ?? []) focusables.push(el);
  if (bodyPromptRef.value) focusables.push(bodyPromptRef.value);
  return focusables;
});

watch(() => props.visible, (visible) => {
  if (visible) {
    hydratingFromProps.value = true;
    label.value = props.initialLabel;
    text.value = props.initialText;
    status.value = props.planStatus;
    stateInfo.value = props.planStateInfo;
    type.value = props.planType;
    size.value = props.planSize;
    autoImplement.value = Boolean(props.planAutoImplement);
    completionRecap.value = props.planCompletionRecap ?? false;
    origLabel.value = props.initialLabel;
    origText.value = props.initialText;
    origStatus.value = props.planStatus;
    origStateInfo.value = props.planStateInfo;
    origType.value = props.planType;
    origSize.value = props.planSize;
    origAutoImplement.value = Boolean(props.planAutoImplement);
    origCompletionRecap.value = props.planCompletionRecap ?? false;
    if (isContext.value) {
      ctxType.value = props.contextType;
      ctxPermission.value = props.contextPermission;
      origCtxType.value = props.contextType;
      origCtxPermission.value = props.contextPermission;
    }
    saveStatus.value = 'clean';
    focusIndex.value = 0;
    nextTick(() => {
      hydratingFromProps.value = false;
      applyFocus();
    });
  } else {
    hydratingFromProps.value = false;
    if (autoSaveTimer.value) {
      clearTimeout(autoSaveTimer.value);
      autoSaveTimer.value = null;
    }
  }
}, { immediate: true });

watch(() => props.initialLabel, (val) => { if (props.visible) label.value = val; });
watch(() => props.initialText, (val) => { if (props.visible) text.value = val; });
watch(() => props.planId, () => {
  if (!props.visible || !isPlan.value) return;
  hydratingFromProps.value = true;
  label.value = props.initialLabel;
  text.value = props.initialText;
  status.value = props.planStatus;
  stateInfo.value = props.planStateInfo;
  type.value = props.planType;
  size.value = props.planSize;
  autoImplement.value = Boolean(props.planAutoImplement);
  completionRecap.value = (props as any).planCompletionRecap ?? false;
  origLabel.value = props.initialLabel;
  origText.value = props.initialText;
  origStatus.value = props.planStatus;
  origStateInfo.value = props.planStateInfo;
  origType.value = props.planType;
  origSize.value = props.planSize;
  origAutoImplement.value = Boolean(props.planAutoImplement);
  origCompletionRecap.value = (props as any).planCompletionRecap ?? false;
  saveStatus.value = 'clean';
  nextTick(() => { hydratingFromProps.value = false; });
});

watch(() => props.contextId, () => {
  if (!props.visible || !isContext.value) return;
  hydratingFromProps.value = true;
  label.value = props.initialLabel;
  text.value = props.initialText;
  ctxType.value = props.contextType;
  ctxPermission.value = props.contextPermission;
  origLabel.value = props.initialLabel;
  origText.value = props.initialText;
  origCtxType.value = props.contextType;
  origCtxPermission.value = props.contextPermission;
  saveStatus.value = 'clean';
  nextTick(() => { hydratingFromProps.value = false; });
});

watch([label, text, status, stateInfo, type, size, autoImplement, completionRecap, ctxType, ctxPermission, () => props.contextPendingUnbindCount], () => {
  if (!props.visible || hydratingFromProps.value) return;
  if (saveStatus.value === 'clean' || saveStatus.value === 'saved') saveStatus.value = 'unsaved';
  scheduleAutoSave();
}, { flush: 'post' });

function applyFocus(): void {
  const elements = focusableElements.value;
  if (focusIndex.value >= elements.length) focusIndex.value = 0;
  elements[focusIndex.value]?.focus();
}

function handleButton(button: string): boolean {
  const dir = button === 'DPadUp' || button === 'ArrowUp' ? 'up' : button === 'DPadDown' || button === 'ArrowDown' ? 'down' : null;
  if (dir === 'down') { focusIndex.value = (focusIndex.value + 1) % focusableElements.value.length; applyFocus(); return true; }
  if (dir === 'up') { const len = focusableElements.value.length; focusIndex.value = (focusIndex.value - 1 + len) % len; applyFocus(); return true; }
  if (button === 'A') { const active = document.activeElement; if (active?.tagName === 'BUTTON') (active as HTMLButtonElement).click(); return true; }
  if (button === 'B') { emit('close'); return true; }
  return false;
}

function onSave(): void {
  if (isContext.value) {
    emit('context-save', { title: label.value, content: text.value, type: ctxType.value, permission: ctxPermission.value });
    emit('close');
  } else {
    if (!canSavePlan.value) { stateInfoRef.value?.focus(); return; }
    emit('plan-save', { title: label.value, description: text.value, status: status.value, stateInfo: stateInfo.value.trim(), type: type.value, size: size.value, autoImplement: autoImplement.value, completionRecap: completionRecap.value });
    emit('close');
  }
}

function onApply(): void {
  emit('plan-apply');
}

function onDone(): void {
  status.value = 'done';
  if (!canSavePlan.value) { stateInfoRef.value?.focus(); return; }
  emit('plan-save', { title: label.value, description: text.value, status: 'done', stateInfo: stateInfo.value.trim(), type: type.value, size: size.value, autoImplement: autoImplement.value, completionRecap: completionRecap.value });
  emit('close');
}

function onAcceptSuggestion(): void {
  props.planCallbacks?.onAccept?.();
}

function onRejectSuggestion(): void {
  props.planCallbacks?.onReject?.();
}

function onDelete(): void {
  if (isContext.value) emit('context-delete');
  else emit('plan-delete');
}

function onSequenceChange(e: Event): void {
  void links.setSequence((e.target as HTMLSelectElement).value || null);
}

function onBlockerPick(): void {
  const id = blockerPick.value;
  blockerPick.value = '';
  if (id) void links.addBlocker(id);
}

/** Bind-to-now value is `plan:<id>` or `sequence:<id>`. */
function onBindPick(): void {
  const [targetType, targetId] = bindPick.value.split(':') as ['plan' | 'sequence', string];
  bindPick.value = '';
  if (targetId) props.contextCallbacks?.onBind?.(targetType, targetId);
}

const hasBindTargets = computed(() => ((props.contextBindTargets?.plans.length ?? 0) + (props.contextBindTargets?.sequences.length ?? 0)) > 0);

function onContextUnbind(targetType: 'plan' | 'sequence', targetId: string): void {
  props.contextCallbacks?.onUnbind?.(targetType, targetId);
}
function onCancel(): void { emit('close'); }

function getBoundPlanStatus(plan: ContextBoundPlan): PlanStatus {
  return plan.status ?? 'planning';
}

function getBoundPlanLabel(plan: ContextBoundPlan): string {
  const title = getDisplayTitle(plan.title, plan.type);
  return plan.humanId ? `${plan.humanId} ${title}` : title;
}

function scheduleAutoSave(): void {
  if (autoSaveTimer.value) clearTimeout(autoSaveTimer.value);
  autoSaveTimer.value = setTimeout(() => {
    autoSaveTimer.value = null;
    if (hasUnsavedChanges.value) doAutoSave();
  }, 500);
}

function doAutoSave(): void {
  if (isContext.value) {
    if (!props.contextCallbacks?.onSave) return;
    saveStatus.value = 'saving';
    props.contextCallbacks.onSave({ title: label.value, content: text.value, type: ctxType.value, permission: ctxPermission.value });
    origLabel.value = label.value; origText.value = text.value; origCtxType.value = ctxType.value; origCtxPermission.value = ctxPermission.value; saveStatus.value = 'saved';
  } else {
    if (!props.planCallbacks?.onSave || !canSavePlan.value) return;
    saveStatus.value = 'saving';
    props.planCallbacks.onSave({ title: label.value, description: text.value, status: status.value, stateInfo: stateInfo.value.trim(), type: type.value, size: size.value, autoImplement: autoImplement.value, completionRecap: completionRecap.value });
    origLabel.value = label.value; origText.value = text.value; origStatus.value = status.value; origStateInfo.value = stateInfo.value.trim(); origType.value = type.value; origSize.value = size.value; origAutoImplement.value = autoImplement.value; origCompletionRecap.value = completionRecap.value; saveStatus.value = 'saved';
  }
  setTimeout(() => { if (saveStatus.value === 'saved') saveStatus.value = 'clean'; }, 2000);
}

function getHasUnsavedChanges(): boolean { return hasUnsavedChanges.value; }

function onKeyDown(e: KeyboardEvent): void {
  if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onSave(); }
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onSave(); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onEscape(); }
}

/** Esc persists pending edits (autosave semantics), then dismisses the editor. */
function onEscape(): void {
  if (autoSaveTimer.value) { clearTimeout(autoSaveTimer.value); autoSaveTimer.value = null; }
  if (hasUnsavedChanges.value) doAutoSave();
  emit('close');
}

/** Bare Enter must not submit from the single-line title; other keys bubble to the panel. */
function onLabelKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) e.preventDefault();
}

function onStateSelectChange(): void {}

function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes >= 1024 * 1024) return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
  if (sizeBytes >= 1024) return `${Math.round(sizeBytes / 1024)} KB`;
  return `${sizeBytes} B`;
}

async function loadAttachments(): Promise<void> {
  const planId = props.planId;
  if (!planId || !isPlan.value) { attachments.value = []; return; }
  attachmentsLoading.value = true; attachmentError.value = '';
  try { attachments.value = await attachmentsClient.planAttachmentList?.(planId) ?? []; }
  catch { attachmentError.value = 'Could not load attachments'; attachments.value = []; }
  finally { attachmentsLoading.value = false; }
}

async function addAttachment(): Promise<void> {
  const planId = props.planId;
  if (!planId) return;
  attachmentError.value = '';
  const filePath = await dialogClient.dialogShowOpenFile?.([{ name: 'All Files', extensions: ['*'] }]);
  if (!filePath) return;
  const result = await attachmentsClient.planAttachmentAddFile?.(planId, filePath);
  if (!result) { attachmentError.value = 'Could not attach file (max 10 MB)'; return; }
  await loadAttachments();
}

async function openAttachment(att: PlanAttachment): Promise<void> {
  const planId = props.planId;
  if (!planId) return;
  attachmentBusyId.value = att.id; attachmentError.value = '';
  try { const ok = await attachmentsClient.planAttachmentOpen?.(planId, att.id); if (!ok) attachmentError.value = 'Could not open attachment'; }
  finally { attachmentBusyId.value = null; }
}

async function deleteAttachment(att: PlanAttachment): Promise<void> {
  const planId = props.planId;
  if (!planId) return;
  attachmentBusyId.value = att.id; attachmentError.value = '';
  try { const ok = await attachmentsClient.planAttachmentDelete?.(planId, att.id); if (!ok) { attachmentError.value = 'Could not delete attachment'; return; } await loadAttachments(); }
  finally { attachmentBusyId.value = null; }
}

watch([() => props.planId, () => props.visible], ([, visible]) => {
  if (visible && isPlan.value) void loadAttachments();
  else attachments.value = [];
}, { immediate: true });

defineExpose({ handleButton, hasUnsavedChanges: getHasUnsavedChanges });
</script>

<template>
  <div v-if="visible" class="item-editor-backdrop" @mousedown.self="onEscape">
  <div
    class="item-editor"
    :class="{ 'item-editor--plan': isPlan, 'item-editor--context': isContext }"
    role="dialog"
    aria-modal="true"
    @keydown="onKeyDown"
  >
    <div class="item-editor-header">
      <span class="item-editor-title">{{ titleText }}</span>
      <span v-if="saveStatus !== 'clean'" class="plan-save-status" :class="`plan-save-status--${saveStatus}`">{{ saveStatusText }}</span>
      <button type="button" class="item-editor-close" title="Close (Esc)" aria-label="Close" @click="onEscape">✕</button>
    </div>
    <div v-if="planMetaText" class="item-editor-plan-meta">{{ planMetaText }}</div>

    <div class="item-editor-columns">
      <div ref="fieldsRef" class="item-editor-fields">
        <label class="item-editor-field">
          <span class="item-editor-field__label">Title</span>
          <input ref="labelInputRef" v-model="label" type="text" class="item-editor-label" placeholder="Title..." maxlength="100" @keydown="onLabelKeyDown" />
        </label>

        <template v-if="isPlan">
          <div class="item-editor-field-row">
            <label class="item-editor-field">
              <span class="item-editor-field__label">Type</span>
              <select ref="typeSelectRef" v-model="type" class="item-editor-plan-select item-editor-type-select">
                <option :value="undefined">None</option><option value="bug">Bug</option><option value="feature">Feature</option><option value="research">Research</option>
              </select>
            </label>
            <label class="item-editor-field">
              <span class="item-editor-field__label">Size</span>
              <select ref="sizeSelectRef" v-model="size" class="item-editor-plan-select item-editor-type-select">
                <option :value="undefined">None</option>
                <option v-for="option in PLAN_SIZES" :key="option" :value="option">{{ option }} · {{ PLAN_SIZE_EFFORT[option] }}</option>
              </select>
            </label>
            <label class="item-editor-field">
              <span class="item-editor-field__label">Status</span>
              <select v-if="props.planStatus !== 'suggested'" ref="stateSelectRef" v-model="status" class="item-editor-plan-select item-editor-status-select" @change="onStateSelectChange">
                <option value="planning">⏸ Planning</option><option value="ready">▶ Ready</option><option value="coding">🔄 Coding</option><option value="review">⏳ Review</option><option value="blocked">⛔ Blocked</option><option value="done">✓ Done</option>
              </select>
              <span v-else class="item-editor-suggested-status">💡 Suggested</span>
            </label>
          </div>
          <label class="item-editor-field">
            <span class="item-editor-field__label">State info</span>
            <input ref="stateInfoRef" v-model="stateInfo" type="text" class="item-editor-plan-info" :placeholder="status === 'done' ? 'Required completion notes...' : requiresStateInfo ? 'Required blocker reason...' : 'Add state context...'" maxlength="200" />
          </label>

          <label v-if="planId" class="item-editor-field">
            <span class="item-editor-field__label">Sequence</span>
            <select data-editor-link class="item-editor-plan-select item-editor-sequence-select" :value="links.sequenceId.value ?? ''" @change="onSequenceChange">
              <option value="">— None —</option>
              <option v-for="seq in links.sequences.value" :key="seq.id" :value="seq.id">{{ seq.title }}</option>
            </select>
          </label>

          <div v-if="planId" class="item-editor-field">
            <span class="item-editor-field__label">Blocked by</span>
            <div v-if="links.blockers.value.length" class="item-editor-chips item-editor-blockers">
              <PlanChip v-for="b in links.blockers.value" :key="b.id" :title="getBoundPlanLabel(b)" :status="b.status" compact :interactive="false" class="context-bound-badge">
                <span>{{ STATUS_ICONS[b.status] }}</span>
                <span class="context-bound-badge-label">{{ getBoundPlanLabel(b) }}</span>
                <button type="button" class="context-bound-badge-remove" :title="`Unblock from ${b.title}`" @click="links.removeBlocker(b.id)">&times;</button>
              </PlanChip>
            </div>
            <select data-editor-link v-model="blockerPick" class="item-editor-plan-select item-editor-blocker-select" :disabled="links.blockerCandidates.value.length === 0" @change="onBlockerPick">
              <option value="">+ Add blocker…</option>
              <option v-for="c in links.blockerCandidates.value" :key="c.id" :value="c.id">{{ getBoundPlanLabel(c) }}</option>
            </select>
          </div>
          <div v-if="links.error.value" class="item-editor-attachments__error">{{ links.error.value }}</div>

          <div class="item-editor-checks">
            <label class="item-editor-plan-checkbox">
              <input ref="autoImplementRef" v-model="autoImplement" type="checkbox">
              <span>Auto-implement</span>
            </label>
            <label class="item-editor-plan-checkbox" title="When this plan is marked done, the hub verifies you recently read the plan, then writes its Acceptance Criteria into your terminal — forcing re-verification">
              <input ref="completionRecapRef" v-model="completionRecap" type="checkbox">
              <span>Completion recap <span class="tooltip-icon">ⓘ</span></span>
            </label>
          </div>

          <div v-if="planStatus === 'done' && completionNotes" class="item-editor__completion-notes">
            <label>Completion Notes</label>
            <p class="item-editor__completion-notes-text">{{ completionNotes }}</p>
          </div>

          <div v-if="planId" class="item-editor-attachments">
            <div class="item-editor-attachments__header"><span class="item-editor-attachments__title">Attachments</span><AppButton variant="secondary" size="sm" @click="addAttachment">Attach File</AppButton></div>
            <div v-if="attachmentError" class="item-editor-attachments__error">{{ attachmentError }}</div>
            <div v-if="attachmentsLoading" class="item-editor-attachments__empty">Loading…</div>
            <div v-else-if="attachments.length === 0" class="item-editor-attachments__empty">No attachments</div>
            <div v-else class="item-editor-attachments__list">
              <div v-for="att in attachments" :key="att.id" class="item-editor-attachments__row">
                <span class="item-editor-attachments__name">{{ att.filename }}</span><span class="item-editor-attachments__size">{{ formatAttachmentSize(att.sizeBytes) }}</span>
                <AppButton variant="secondary" size="sm" :disabled="attachmentBusyId === att.id" @click="openAttachment(att)">Open</AppButton>
                <AppButton variant="danger" size="sm" :disabled="attachmentBusyId === att.id" @click="deleteAttachment(att)">Delete</AppButton>
              </div>
            </div>
          </div>
        </template>

        <template v-if="isContext">
          <div class="item-editor-field-row">
            <label class="item-editor-field">
              <span class="item-editor-field__label">Type</span>
              <input ref="ctxTypeInputRef" v-model="ctxType" type="text" class="item-editor-plan-select item-editor-type-select" placeholder="Type..." maxlength="50" list="context-type-options" />
              <datalist id="context-type-options">
                <option value="Testing" /><option value="Coding" /><option value="Review" /><option value="Knowledge" />
              </datalist>
            </label>
            <label class="item-editor-field">
              <span class="item-editor-field__label">Permission</span>
              <select ref="ctxPermissionSelectRef" v-model="ctxPermission" class="item-editor-plan-select item-editor-permission-select">
                <option value="readonly">readonly</option><option value="writable">writable</option>
              </select>
            </label>
          </div>

          <div class="item-editor-field context-bound">
            <span class="item-editor-field__label">Bound to</span>
            <div v-if="hasContextBindings" class="context-bound-list">
              <PlanChip
                v-for="plan in (contextBoundPlans ?? [])"
                :key="`bp-${plan.id}`"
                :title="getBoundPlanLabel(plan)"
                :status="getBoundPlanStatus(plan)"
                compact
                :interactive="false"
                class="context-bound-badge"
              >
                <span>{{ STATUS_ICONS[getBoundPlanStatus(plan)] }}</span>
                <span class="context-bound-badge-label">{{ getBoundPlanLabel(plan) }}</span>
                <button type="button" class="context-bound-badge-remove" @click="onContextUnbind('plan', plan.id)">&times;</button>
              </PlanChip>
              <Badge v-for="seq in (contextBoundSequences ?? [])" :key="`bs-${seq.id}`" class="context-bound-badge" tone="neutral">
                <span class="context-bound-badge-label">{{ seq.title }}</span>
                <button type="button" class="context-bound-badge-remove" @click="onContextUnbind('sequence', seq.id)">&times;</button>
              </Badge>
            </div>
            <div v-else class="item-editor-attachments__empty">Not bound</div>
            <select v-if="contextCallbacks?.onBind && hasBindTargets" data-editor-link v-model="bindPick" class="item-editor-plan-select item-editor-bind-select" @change="onBindPick">
              <option value="">+ Bind to…</option>
              <optgroup v-if="contextBindTargets?.sequences.length" label="Sequences">
                <option v-for="seq in contextBindTargets.sequences" :key="seq.id" :value="`sequence:${seq.id}`">{{ seq.title }}</option>
              </optgroup>
              <optgroup v-if="contextBindTargets?.plans.length" label="Plans">
                <option v-for="plan in contextBindTargets.plans" :key="plan.id" :value="`plan:${plan.id}`">{{ getBoundPlanLabel(plan) }}</option>
              </optgroup>
            </select>
          </div>
        </template>
      </div>

      <div class="item-editor-body">
        <span class="item-editor-field__label">{{ isContext ? 'Content' : 'Description' }}</span>
        <PromptTextarea
          ref="bodyPromptRef"
          v-model="text"
          :placeholder="isContext ? 'Context content…' : 'Describe the plan (markdown)…'"
          fill
          textarea-class="item-editor-content"
        />
      </div>
    </div>
    <div class="item-editor-footer item-editor-actions">
      <AppButton variant="danger" size="sm" v-if="!showSuggestionActions" @click="onDelete">Delete</AppButton>
      <AppButton variant="secondary" size="sm" v-if="isPlan && planHumanId" :title="`Copy reference ${planHumanId}`" @click="copyPlanRef(planHumanId, label)">⧉ Copy ref</AppButton>
      <span class="item-editor-footer__spacer" />
      <AppButton variant="secondary" size="sm" @click="onCancel">Cancel</AppButton>
      <AppButton variant="primary" size="sm" v-if="showApplyButton" @click="onApply">{{ applyButtonText }}</AppButton>
      <AppButton variant="success" size="sm" v-if="showDoneButton" @click="onDone">✓ Done</AppButton>
      <AppButton variant="danger" size="sm" v-if="showSuggestionActions" @click="onRejectSuggestion">✕ Reject</AppButton>
      <AppButton variant="success" size="sm" v-if="showSuggestionActions" @click="onAcceptSuggestion">✓ Accept</AppButton>
      <AppButton variant="primary" size="sm" class="item-editor-save" @click="onSave">Save</AppButton>
    </div>
  </div>
  </div>
</template>

<style scoped>
/* Large centred overlay over the main area: the editor is where plans and
   contexts are written, so the body gets the space, not a strip at the top. */
.item-editor-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}

.item-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(1100px, 94vw);
  height: min(760px, 90vh);
  padding: 12px 14px;
  background: #1e1e2e;
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
}

.item-editor-columns {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(280px, 380px) minmax(0, 1fr);
  gap: 14px;
}

.item-editor-fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
  min-height: 0;
  padding-right: 4px;
}

.item-editor-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
.item-editor-field-row { display: flex; gap: 8px; }
.item-editor-field__label { font-size: 11px; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.5px; }
.item-editor-checks { display: flex; flex-direction: column; gap: 6px; }
.item-editor-chips { display: flex; flex-wrap: wrap; gap: 6px; }

.item-editor-body { display: flex; flex-direction: column; gap: 4px; min-height: 0; }
.item-editor-body :deep(.prompt-textarea--fill) { flex: 1; min-height: 0; }

.item-editor-header {
  display: flex;
  align-items: center;
  gap: 8px;
}
.item-editor-header .item-editor-title { flex: 1; }
.item-editor-close { border: 0; background: transparent; color: var(--text-dim); font-size: 16px; cursor: pointer; padding: 2px 6px; border-radius: 4px; }
.item-editor-close:hover { color: var(--text-primary); background: #2a2a3a; }

/* Actions sit at the bottom, where the eye ends after editing: destructive
   left and apart, Save last on the right. */
.item-editor-footer { display: flex; align-items: center; gap: 6px; padding-top: 10px; border-top: 1px solid var(--border); }
.item-editor-footer__spacer { flex: 1; }

.item-editor-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.item-editor-plan-meta {
  color: var(--text-secondary);
  font-size: 11px;
  margin: 0 0 8px;
}


.item-editor-plan-select,
.item-editor-plan-info {
  padding: 4px 8px;
  background: #252535;
  border: 1px solid var(--border);
  border-radius: 4px;
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.item-editor-suggested-status {
  color: var(--status-suggested);
  font-weight: 600;
  padding: 4px 8px;
}

.item-editor-plan-select:focus,
.item-editor-plan-info:focus {
  border-color: var(--accent);
}

.item-editor-plan-select { min-width: 0; width: 100%; }
.item-editor-plan-info { width: 100%; min-width: 0; }

.item-editor-label {
  padding: 4px 8px;
  background: #252535;
  border: 1px solid var(--border);
  border-radius: 4px;
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.item-editor-label:focus { border-color: var(--accent); }

.plan-save-status {
  font-size: 11px;
  color: var(--text-dim);
  margin-right: 4px;
  white-space: nowrap;
}

.plan-save-status--hidden { display: none; }
.plan-save-status--unsaved { color: var(--status-blocked); }
.plan-save-status--saving { color: var(--text-dim); }
.plan-save-status--saved { color: var(--status-coding); }

.tooltip-icon { color: var(--text-dim); font-size: 11px; cursor: help; }
.item-editor-plan-checkbox:hover .tooltip-icon { color: var(--accent, #58a6ff); }
.item-editor-attachments { border-top: 1px solid #2a2a2a; padding-top: 10px; margin-top: 4px; display: flex; flex-direction: column; gap: 6px; }
.item-editor-attachments__header { display: flex; align-items: center; justify-content: space-between; }
.item-editor-attachments__title { font-size: 11px; color: #888; text-transform: uppercase; letter-spacing: 0.5px; }
.item-editor-attachments__empty, .item-editor-attachments__error { font-size: 12px; color: #666; }
.item-editor-attachments__error { color: #ff9a9a; }
.item-editor-attachments__list { display: flex; flex-direction: column; gap: 4px; }
.item-editor-attachments__row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; align-items: center; gap: 6px; padding: 5px 8px; background: #151515; border: 1px solid #2a2a2a; border-radius: 4px; }
.item-editor-attachments__name { font-size: 12px; color: #ddd; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-editor-attachments__size { font-size: 11px; color: #666; white-space: nowrap; }
.item-editor-plan-checkbox { display: inline-flex; align-items: center; gap: 6px; color: var(--text-secondary); font-size: 12px; white-space: nowrap; }
.item-editor__completion-notes { padding: 12px; background: var(--bg-tertiary); border-radius: 4px; border-left: 3px solid var(--status-coding); }
.item-editor__completion-notes label { display: block; font-size: 0.8rem; font-weight: 500; color: var(--text-secondary); margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
.item-editor__completion-notes-text { margin: 0; font-size: 0.9rem; color: var(--text-primary); white-space: pre-wrap; line-height: 1.5; }
.context-bound { gap: 6px; }
.context-bound__header { display: flex; align-items: center; justify-content: space-between; }
.context-bound__title { font-size: 11px; color: #888; text-transform: uppercase; letter-spacing: 0.5px; }
.context-bound-list { display: flex; flex-wrap: wrap; gap: 8px; }
.context-bound-badge { gap: 6px; }
.context-bound-badge-label { border: 0; background: transparent; color: inherit; font: inherit; cursor: default; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.context-bound-badge-remove { border: 0; background: transparent; color: inherit; font-size: 16px; cursor: pointer; line-height: 1; padding: 0 0 0 4px; opacity: 0.6; }
.context-bound-badge-remove:hover { opacity: 1; }
</style>
