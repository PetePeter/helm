<script setup lang="ts">
import AppButton from '../common/AppButton.vue';
/**
 * ItemEditor.vue — The one large overlay editor for plan items
 * (session plan chip, planner list, canvas, + Add): fields left, body right.
 */
import { ref, computed, watch, nextTick, onBeforeUnmount, toRef } from 'vue';
import type { PlanStatus } from '../../../src/types/plan.js';
import type { PlanAttachment } from '../../../src/types/plan-attachment.js';
import { formatDateTime } from '../../utils/date-format.js';
import { getDisplayTitle } from '../../types.js';
import { state } from '../../state.js';
import { planMembers } from '../../plans/plan-team.js';
import { PLAN_SIZES, PLAN_SIZE_EFFORT, type PlanSize } from '../../../src/types/plan.js';
import { PLAN_GONE, type PlanEdits, type PlanSaveError } from '../../plans/plan-save.js';
import PromptTextarea from '../common/PromptTextarea.vue';
import PlanChip from '../chips/PlanChip.vue';
import { attachmentsClient, dialogClient } from '../../ipc/clients.js';
import { usePlanEditorLinks } from '../../composables/usePlanEditorLinks.js';
import { copyPlanRef } from '../../composables/useCopyPlanRef.js';
import PlanConversation from '../plan-chat/PlanConversation.vue';
import { usePlanChatStore, type PlanEditorTab } from '../../stores/plan-chat.js';

export interface PlanCallbacks {
  /** Resolves to why the save was refused, or undefined when it was saved. */
  onSave: (edits: PlanEdits) => Promise<PlanSaveError>;
  /** Open with Done preselected, as the user's own change. */
  markDone?: boolean;
  onDelete: () => void;
  onDone?: () => void;
  onApply?: () => void;
  onAccept?: () => void;
  onReject?: () => void;
  onClose?: () => void;
}

export interface ItemEditorProps {
  visible: boolean;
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
  planCallbacks?: PlanCallbacks | null;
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
  planCallbacks: null,
  completionNotes: '',
});

const emit = defineEmits<{
  'update:visible': [visible: boolean];
  close: [];
  'plan-apply': [];
  'plan-done': [];
  'plan-delete': [];
}>();

const label = ref(props.initialLabel);
const text = ref(props.initialText);
const status = ref<PlanStatus>(props.planStatus);
const stateInfo = ref(props.planStateInfo);
const type = ref<'bug' | 'feature' | 'research' | undefined>(props.planType);
const size = ref<PlanSize | undefined>(props.planSize);
const saveStatus = ref<'clean' | 'unsaved' | 'saving' | 'saved'>('clean');
const autoSaveTimer = ref<ReturnType<typeof setTimeout> | null>(null);
const focusIndex = ref(0);
const hydratingFromProps = ref(false);

/** What the plan holds, as last heard: a field that differs from it is the user's own change. */
const orig = ref(propFields());

function propFields() {
  return { title: props.initialLabel, description: props.initialText, status: props.planStatus, stateInfo: props.planStateInfo, type: props.planType, size: props.planSize };
}

const labelInputRef = ref<HTMLInputElement | null>(null);
const stateSelectRef = ref<HTMLSelectElement | null>(null);
const stateInfoRef = ref<HTMLInputElement | null>(null);
const typeSelectRef = ref<HTMLSelectElement | null>(null);
const sizeSelectRef = ref<HTMLSelectElement | null>(null);
const fieldsRef = ref<HTMLElement | null>(null);
const conversationRef = ref<HTMLElement | null>(null);
const conversation = ref<InstanceType<typeof PlanConversation> | null>(null);
const bodyPromptRef = ref<InstanceType<typeof PromptTextarea> | null>(null);

const attachments = ref<PlanAttachment[]>([]);
const attachmentsLoading = ref(false);
const attachmentBusyId = ref<string | null>(null);
const attachmentError = ref('');
const saveError = ref('');

const links = usePlanEditorLinks(toRef(props, 'planId'), computed(() => props.visible));
const members = computed(() => planMembers(links.claims.value, state.sessions));
const shownCompletionNotes = computed(() => links.live.value?.completionNotes ?? props.completionNotes);
const alertText = computed(() => links.gone.value ? PLAN_GONE : saveError.value);
const blockerPick = ref('');
const planChat = usePlanChatStore();
const TABS: ReadonlyArray<{ id: PlanEditorTab; label: string }> = [{ id: 'details', label: 'Details' }, { id: 'conversation', label: 'Conversation' }];
/** A plan not saved yet has nobody to talk to. */
const tab = computed<PlanEditorTab>(() => props.planId ? planChat.tab : 'details');
const activePlanStatus = computed<PlanStatus>(() => (
  stateSelectRef.value?.disabled ? orig.value.status : status.value
));

const titleText = computed(() => {
  const statusLabels: Record<string, string> = {
    planning: '⏸ Planning', ready: '▶ Ready', coding: '🔄 Coding', review: '⏳ Review', blocked: '⛔ Blocked', done: '✓ Done', suggested: '💡 Suggested',
  };
  return `🗺️ Edit Plan · ${statusLabels[activePlanStatus.value] ?? activePlanStatus.value}`;
});

const requiresStateInfo = computed(() => status.value === 'blocked' || status.value === 'done');
const canSavePlan = computed(() => {
  // A state set by someone else asks nothing of the user.
  if (!requiresStateInfo.value || edits.value.stateInfo === undefined) return true;
  const trimmed = stateInfo.value.trim();
  return status.value === 'done' ? trimmed.length >= 10 : trimmed.length > 0;
});

const showDoneButton = computed(() => !!props.planCallbacks?.onDone && (activePlanStatus.value === 'coding' || activePlanStatus.value === 'review'));
const showSuggestionActions = computed(() => orig.value.status === 'suggested');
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

/** Only what the user changed. Untouched fields are never sent: the plan may have moved on since they were read. */
const edits = computed<PlanEdits>(() => {
  const was = orig.value;
  const changed: PlanEdits = {};
  if (label.value !== was.title) changed.title = label.value;
  if (text.value !== was.description) changed.description = text.value;
  if (type.value !== was.type) changed.type = type.value;
  if (size.value !== was.size) changed.size = size.value;
  const statusChanged = status.value !== was.status;
  if (statusChanged) changed.status = status.value;
  if (statusChanged || stateInfo.value.trim() !== was.stateInfo.trim()) changed.stateInfo = stateInfo.value.trim();
  return changed;
});
const hasUnsavedChanges = computed(() => Object.keys(edits.value).length > 0);

const SAVE_STATUS_TEXT: Record<typeof saveStatus.value, string> = { clean: '', unsaved: '● Unsaved', saving: '◑ Saving…', saved: '✓ Saved' };
const saveStatusText = computed(() => SAVE_STATUS_TEXT[saveStatus.value]);

const planMetaText = computed(() => {
  const parts: string[] = [];
  if (props.planHumanId) parts.push(props.planHumanId);
  if (props.planCreatedAt) parts.push(`Created ${formatDateTime(props.planCreatedAt)}`);
  const stateAt = links.live.value?.stateUpdatedAt ?? props.planStateUpdatedAt;
  if (stateAt) parts.push(`State ${formatDateTime(stateAt)}`);
  return parts.join('  ·  ');
});

type FocusableTarget = HTMLElement | { focus: () => void };

const focusableElements = computed<FocusableTarget[]>(() => {
  const elements: (HTMLElement | null)[] = [labelInputRef.value];
  elements.push(typeSelectRef.value, sizeSelectRef.value, stateSelectRef.value, stateInfoRef.value);
  const focusables: FocusableTarget[] = elements.filter(Boolean) as HTMLElement[];
  for (const el of fieldsRef.value?.querySelectorAll<HTMLElement>('[data-editor-link]') ?? []) focusables.push(el);
  if (bodyPromptRef.value) focusables.push(bodyPromptRef.value);
  return focusables;
});

function hydrate(): void {
  hydratingFromProps.value = true;
  orig.value = propFields();
  label.value = props.initialLabel;
  text.value = props.initialText;
  status.value = props.planStatus;
  stateInfo.value = props.planStateInfo;
  type.value = props.planType;
  size.value = props.planSize;
  if (props.planCallbacks?.markDone) { status.value = 'done'; stateInfo.value = ''; }
  saveStatus.value = 'clean';
  saveError.value = '';
  void nextTick(() => { hydratingFromProps.value = false; });
}

function cancelAutoSave(): void {
  if (autoSaveTimer.value) clearTimeout(autoSaveTimer.value);
  autoSaveTimer.value = null;
}

watch(() => props.visible, (visible) => {
  if (visible) {
    hydrate();
    focusIndex.value = 0;
    void nextTick(applyFocus);
  } else {
    hydratingFromProps.value = false;
    cancelAutoSave();
  }
}, { immediate: true });

watch(() => props.planId, () => { if (props.visible) hydrate(); });

/** Take over what changed elsewhere, except in fields the user has changed. */
watch(links.live, (plan) => {
  if (!plan) return;
  const mine = edits.value;
  orig.value = { title: plan.title, description: plan.description, status: plan.status, stateInfo: plan.stateInfo ?? '', type: plan.type, size: plan.size };
  if (!('title' in mine)) label.value = plan.title;
  if (!('description' in mine)) text.value = plan.description;
  if (!('type' in mine)) type.value = plan.type;
  if (!('size' in mine)) size.value = plan.size;
  if (!('status' in mine)) status.value = plan.status;
  if (!('stateInfo' in mine) && stateInfo.value.trim() !== orig.value.stateInfo.trim()) stateInfo.value = orig.value.stateInfo;
}, { flush: 'sync' });

watch([label, text, status, stateInfo, type, size], () => {
  if (!props.visible || hydratingFromProps.value) return;
  if (!hasUnsavedChanges.value) {
    // Followed the plan, or typed back to what it holds.
    if (saveStatus.value === 'unsaved') saveStatus.value = 'clean';
    saveError.value = '';
    return;
  }
  if (saveStatus.value !== 'saving') saveStatus.value = 'unsaved';
  scheduleAutoSave();
}, { flush: 'post' });

onBeforeUnmount(() => planChat.endOpenTab());

function selectTab(next: PlanEditorTab): void {
  planChat.setTab(next);
  if (next === 'details') void nextTick(applyFocus);
}

/** The conversation's own controls, for the gamepad. They come and go, so they are looked up per press. */
function moveConversationFocus(step: 1 | -1): void {
  const controls = [...conversationRef.value?.querySelectorAll<HTMLElement>('.focusable:not(:disabled)') ?? []];
  if (!controls.length) return;
  const at = controls.indexOf(document.activeElement as HTMLElement);
  controls[at < 0 ? 0 : (at + step + controls.length) % controls.length].focus();
}

function applyFocus(): void {
  // The conversation puts the cursor in its message box by itself.
  if (tab.value === 'conversation') return;
  const elements = focusableElements.value;
  if (focusIndex.value >= elements.length) focusIndex.value = 0;
  elements[focusIndex.value]?.focus();
}

function handleButton(button: string): boolean {
  const dir = button === 'DPadUp' || button === 'ArrowUp' ? 'up' : button === 'DPadDown' || button === 'ArrowDown' ? 'down' : null;
  if (dir && tab.value === 'conversation') { moveConversationFocus(dir === 'down' ? 1 : -1); return true; }
  if (dir === 'down') { focusIndex.value = (focusIndex.value + 1) % focusableElements.value.length; applyFocus(); return true; }
  if (dir === 'up') { const len = focusableElements.value.length; focusIndex.value = (focusIndex.value - 1 + len) % len; applyFocus(); return true; }
  if (button === 'A') { const active = document.activeElement; if (active?.tagName === 'BUTTON') (active as HTMLButtonElement).click(); return true; }
  if (button === 'B') { if (!conversation.value?.leaveTerminal()) onBack(); return true; }
  return false;
}


function onApply(): void {
  emit('plan-apply');
}

async function onDone(): Promise<void> {
  status.value = 'done';
  await saveAndClose();
}

function onAcceptSuggestion(): void {
  props.planCallbacks?.onAccept?.();
}

function onRejectSuggestion(): void {
  props.planCallbacks?.onReject?.();
}

function onDelete(): void {
  emit('plan-delete');
}

function onSequenceChange(e: Event): void {
  void links.setSequence((e.target as HTMLSelectElement).value || null);
}

function onBlockerPick(): void {
  const id = blockerPick.value;
  blockerPick.value = '';
  if (id) void links.addBlocker(id);
}

function onCancel(): void { cancelAutoSave(); emit('close'); }

function getPlanLabel(plan: { title: string; type?: 'bug' | 'feature' | 'research'; humanId?: string }): string {
  const title = getDisplayTitle(plan.title, plan.type);
  return plan.humanId ? `${plan.humanId} ${title}` : title;
}

function scheduleAutoSave(): void {
  cancelAutoSave();
  autoSaveTimer.value = setTimeout(() => {
    autoSaveTimer.value = null;
    if (canSavePlan.value || edits.value.status === 'done') void persist(autoSaveEdits);
  }, 500);
}

/** Finishing a plan cannot be taken back, so a pause in typing the notes never does it: Done waits for the user to save. */
function autoSaveEdits(): PlanEdits {
  const { status: nextStatus, stateInfo: nextInfo, ...fields } = edits.value;
  return nextStatus === 'done' ? fields : edits.value;
}

let saving: Promise<boolean> | null = null;

/** Save the user's changes, one save at a time. False when something could not be saved. */
async function persist(pick: () => PlanEdits = () => edits.value): Promise<boolean> {
  while (saving) await saving;
  const sent = pick();
  if (Object.keys(sent).length === 0) return true;
  if (links.gone.value) return false;
  saving = sendEdits(sent);
  try { return await saving; } finally { saving = null; }
}

async function sendEdits(sent: PlanEdits): Promise<boolean> {
  const { planId, planCallbacks } = props;
  saveStatus.value = 'saving';
  let error: PlanSaveError;
  try {
    error = await planCallbacks?.onSave(sent);
  } catch (err) {
    console.error('[ItemEditor] Save failed:', err);
    error = 'Could not save the plan';
  }
  if (props.planId !== planId) return !error;
  saveError.value = error ?? '';
  if (!error) orig.value = { ...orig.value, ...sent };
  // What the plan holds now: a refused or partly refused save leaves only the rest as unsaved.
  await links.refreshPlan();
  if (props.planId !== planId) return !error;
  saveStatus.value = hasUnsavedChanges.value ? 'unsaved' : 'saved';
  setTimeout(() => { if (saveStatus.value === 'saved') saveStatus.value = 'clean'; }, 2000);
  return !error;
}

/** Closes only once everything is saved, so nothing typed is lost without a word; Cancel discards. */
async function saveAndClose(): Promise<void> {
  const { planId } = props;
  // Typing goes on while a save runs. Each round sends what was typed since the last one, so it ends when the typing does.
  do {
    cancelAutoSave();
    if (!canSavePlan.value) { stateInfoRef.value?.focus(); return; }
    if (!await persist() || !props.visible || props.planId !== planId) return;
  } while (hasUnsavedChanges.value);
  emit('close');
}

function getHasUnsavedChanges(): boolean { return hasUnsavedChanges.value; }

function onKeyDown(e: KeyboardEvent): void {
  // Save closes the editor, which nobody means while writing a message.
  if (tab.value === 'conversation' && e.key !== 'Escape') return;
  if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveAndClose(); }
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveAndClose(); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onEscape(); }
}

/** Esc persists pending edits (autosave semantics), then dismisses the editor. */
function onEscape(): void {
  if (hasUnsavedChanges.value && canSavePlan.value) void saveAndClose();
  else emit('close');
}

/**
 * A press on the backdrop closes like Esc, except the second press of a double
 * click: its first one opened this editor under the mouse (a click on the
 * already selected plan), so closing here would undo it at once.
 */
function onBackdropPress(event: MouseEvent): void {
  if (event.detail >= 2) event.preventDefault(); // keeps the focus in the editor
  else onEscape();
}

/** B saves like Esc. A pad has no way to Cancel, so once the user has been told why a save failed, B closes. */
function onBack(): void {
  if (alertText.value) onCancel();
  else onEscape();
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
  if (!planId) { attachments.value = []; return; }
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
  if (visible) void loadAttachments();
  else attachments.value = [];
}, { immediate: true });

defineExpose({ handleButton, hasUnsavedChanges: getHasUnsavedChanges });
</script>

<template>
  <div v-if="visible" class="item-editor-backdrop" @mousedown.self="onBackdropPress">
  <div
    class="item-editor item-editor--plan"
    :class="{ 'item-editor--conversation': tab === 'conversation' }"
    role="dialog"
    aria-modal="true"
    @keydown="onKeyDown"
  >
    <div class="item-editor-header">
      <span class="item-editor-title">{{ titleText }}</span>
      <div v-if="planId" class="item-editor-tabs" role="tablist" aria-label="Plan">
        <button
          v-for="entry in TABS"
          :key="entry.id"
          type="button"
          role="tab"
          class="item-editor-tab"
          :class="{ 'item-editor-tab--active': tab === entry.id }"
          :aria-selected="tab === entry.id"
          @click="selectTab(entry.id)"
        >{{ entry.label }}</button>
      </div>
      <span v-if="saveStatus !== 'clean'" class="plan-save-status" :class="`plan-save-status--${saveStatus}`">{{ saveStatusText }}</span>
      <button type="button" class="item-editor-close" title="Close (Esc)" aria-label="Close" @click="onEscape">✕</button>
    </div>
    <div v-if="planMetaText" class="item-editor-plan-meta">{{ planMetaText }}</div>
    <div v-if="alertText" class="item-editor-alert" role="alert">{{ alertText }}</div>

    <!-- The form stays mounted behind the conversation, so half-typed details survive a look at the other tab. -->
    <div v-if="planId && tab === 'conversation'" ref="conversationRef" class="item-editor-conversation">
      <PlanConversation ref="conversation" :plan-id="planId" :claims="links.claims.value" />
    </div>
    <div v-show="tab === 'details'" class="item-editor-columns">
      <div ref="fieldsRef" class="item-editor-fields">
        <label class="item-editor-field">
          <span class="item-editor-field__label">Title</span>
          <input ref="labelInputRef" v-model="label" type="text" class="item-editor-label" placeholder="Title..." maxlength="100" @keydown="onLabelKeyDown" />
        </label>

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
            <select v-if="orig.status !== 'suggested'" ref="stateSelectRef" v-model="status" class="item-editor-plan-select item-editor-status-select" @change="onStateSelectChange">
              <option value="planning">⏸ Planning</option><option value="ready">▶ Ready</option><option value="coding">🔄 Coding</option><option value="review">⏳ Review</option><option value="blocked">⛔ Blocked</option><option value="done">✓ Done</option>
            </select>
            <span v-else class="item-editor-suggested-status">💡 Suggested</span>
          </label>
        </div>
        <label class="item-editor-field">
          <span class="item-editor-field__label">State info</span>
          <input ref="stateInfoRef" v-model="stateInfo" type="text" class="item-editor-plan-info" :placeholder="status === 'done' ? 'Required completion notes...' : requiresStateInfo ? 'Required blocker reason...' : 'Add state info...'" maxlength="200" />
        </label>

        <!-- Only for a shared plan: with one session the editor stays as it was. -->
        <div v-if="members.length > 1" class="item-editor-field item-editor-members">
          <span class="item-editor-field__label">On this plan</span>
          <ol class="item-editor-members__list">
            <li v-for="(member, index) in members" :key="member.sessionId" class="item-editor-members__row">
              <span class="item-editor-members__name">{{ member.name }}</span>
              <span v-if="index === 0" class="item-editor-members__lead">Lead</span>
            </li>
          </ol>
        </div>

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
            <PlanChip v-for="b in links.blockers.value" :key="b.id" :title="getPlanLabel(b)" :status="b.status" compact :interactive="false" class="plan-blocker-badge">
              <span>{{ STATUS_ICONS[b.status] }}</span>
              <span class="plan-blocker-badge-label">{{ getPlanLabel(b) }}</span>
              <button type="button" class="plan-blocker-badge-remove" :title="`Unblock from ${b.title}`" @click="links.removeBlocker(b.id)">&times;</button>
            </PlanChip>
          </div>
          <select data-editor-link v-model="blockerPick" class="item-editor-plan-select item-editor-blocker-select" :disabled="links.blockerCandidates.value.length === 0" @change="onBlockerPick">
            <option value="">+ Add blocker…</option>
            <option v-for="c in links.blockerCandidates.value" :key="c.id" :value="c.id">{{ getPlanLabel(c) }}</option>
          </select>
        </div>
        <div v-if="links.error.value" class="item-editor-attachments__error">{{ links.error.value }}</div>

        <div v-if="orig.status === 'done' && shownCompletionNotes" class="item-editor__completion-notes">
          <label>Completion Notes</label>
          <p class="item-editor__completion-notes-text">{{ shownCompletionNotes }}</p>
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

      </div>

      <div class="item-editor-body">
        <span class="item-editor-field__label">Description</span>
        <PromptTextarea
          ref="bodyPromptRef"
          v-model="text"
          placeholder="Describe the plan (markdown)…"
          fill
          textarea-class="item-editor-content"
        />
      </div>
    </div>
    <div v-show="tab === 'details'" class="item-editor-footer item-editor-actions">
      <AppButton variant="danger" size="sm" v-if="!showSuggestionActions" @click="onDelete">Archive</AppButton>
      <AppButton variant="secondary" size="sm" v-if="planHumanId" :title="`Copy reference ${planHumanId}`" @click="copyPlanRef(planHumanId, label)">⧉ Copy ref</AppButton>
      <span class="item-editor-footer__spacer" />
      <AppButton variant="secondary" size="sm" @click="onCancel">Cancel</AppButton>
      <AppButton variant="primary" size="sm" v-if="showApplyButton" @click="onApply">{{ applyButtonText }}</AppButton>
      <AppButton variant="success" size="sm" v-if="showDoneButton" @click="onDone">✓ Done</AppButton>
      <AppButton variant="danger" size="sm" v-if="showSuggestionActions" @click="onRejectSuggestion">✕ Reject</AppButton>
      <AppButton variant="success" size="sm" v-if="showSuggestionActions" @click="onAcceptSuggestion">✓ Accept</AppButton>
      <AppButton variant="primary" size="sm" class="item-editor-save" :disabled="links.gone.value" @click="saveAndClose">Save</AppButton>
    </div>
  </div>
  </div>
</template>

<style scoped>
/* Large centred overlay over the main area, with the body taking most of the space. */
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

.item-editor--conversation { width: min(1280px, 96vw); height: min(860px, 92vh); }
.item-editor-conversation { display: flex; min-height: 0; flex: 1; }
.item-editor-tabs { display: flex; gap: 4px; }
.item-editor-tab { padding: 5px 11px; border: 0; border-radius: 999px; background: transparent; color: var(--text-secondary); font: inherit; font-size: var(--font-size-sm); cursor: pointer; }
.item-editor-tab:hover { background: var(--bg-hover); }
.item-editor-tab--active, .item-editor-tab--active:hover { background: var(--accent-tint); color: var(--accent); }
.item-editor-tab:focus-visible { outline: none; box-shadow: var(--focus-ring); }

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
.item-editor-members { flex: none; }
.item-editor-members__list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }
.item-editor-members__row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-primary); }
.item-editor-members__name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-editor-members__lead { flex: none; font-size: 11px; color: var(--text-secondary); }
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

.item-editor-attachments { border-top: 1px solid #2a2a2a; padding-top: 10px; margin-top: 4px; display: flex; flex-direction: column; gap: 6px; }
.item-editor-attachments__header { display: flex; align-items: center; justify-content: space-between; }
.item-editor-attachments__title { font-size: 11px; color: #888; text-transform: uppercase; letter-spacing: 0.5px; }
.item-editor-attachments__empty, .item-editor-attachments__error { font-size: 12px; color: #666; }
.item-editor-attachments__error, .item-editor-alert { color: #ff9a9a; }
.item-editor-alert { margin: 0 0 8px; padding: 8px 10px; font-size: 12px; border: 1px solid #ff9a9a; border-radius: 4px; background: rgba(255, 154, 154, 0.08); }
.item-editor-attachments__list { display: flex; flex-direction: column; gap: 4px; }
.item-editor-attachments__row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; align-items: center; gap: 6px; padding: 5px 8px; background: #151515; border: 1px solid #2a2a2a; border-radius: 4px; }
.item-editor-attachments__name { font-size: 12px; color: #ddd; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-editor-attachments__size { font-size: 11px; color: #666; white-space: nowrap; }
.item-editor__completion-notes { padding: 12px; background: var(--bg-tertiary); border-radius: 4px; border-left: 3px solid var(--status-coding); }
.item-editor__completion-notes label { display: block; font-size: 0.8rem; font-weight: 500; color: var(--text-secondary); margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
.item-editor__completion-notes-text { margin: 0; font-size: 0.9rem; color: var(--text-primary); white-space: pre-wrap; line-height: 1.5; }
.plan-blocker-badge { gap: 6px; }
.plan-blocker-badge-label { border: 0; background: transparent; color: inherit; font: inherit; cursor: default; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.plan-blocker-badge-remove { border: 0; background: transparent; color: inherit; font-size: 16px; cursor: pointer; line-height: 1; padding: 0 0 0 4px; opacity: 0.6; }
.plan-blocker-badge-remove:hover { opacity: 1; }
</style>
