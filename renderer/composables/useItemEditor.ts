import { ref } from 'vue';
import type ItemEditor from '../components/panels/ItemEditor.vue';
import type { PlanSize, PlanStatus, PlanType } from '../../src/types/plan.js';
import type { PlanCallbacks } from '../components/panels/ItemEditor.vue';

export function useItemEditor() {
  const itemEditorVisible = ref(false);
  const itemEditorSessionId = ref('');
  const itemEditorLabel = ref('');
  const itemEditorText = ref('');
  const itemEditorPlanId = ref<string | null>(null);
  const itemEditorPlanStatus = ref<PlanStatus>('planning');
  const itemEditorPlanStateInfo = ref('');
  const itemEditorPlanType = ref<PlanType | undefined>(undefined);
  const itemEditorPlanSize = ref<PlanSize | undefined>(undefined);
  const itemEditorPlanHumanId = ref('');
  const itemEditorPlanCreatedAt = ref<number | null>(null);
  const itemEditorPlanStateUpdatedAt = ref<number | null>(null);
  const itemEditorPlanCallbacks = ref<PlanCallbacks | null>(null);
  const itemEditorCompletionNotes = ref('');
  const itemEditorRef = ref<InstanceType<typeof ItemEditor> | null>(null);

  function openPlanEditor(
    sessionId: string,
    plan: { id: string; title: string; description: string; status: PlanStatus; stateInfo?: string; type?: PlanType; size?: PlanSize; humanId?: string; createdAt?: number; stateUpdatedAt?: number; completionNotes?: string },
    callbacks: PlanCallbacks,
  ): void {
    itemEditorSessionId.value = sessionId;
    itemEditorPlanId.value = plan.id;
    itemEditorPlanStatus.value = plan.status;
    itemEditorPlanStateInfo.value = plan.stateInfo ?? '';
    itemEditorPlanType.value = plan.type;
    itemEditorPlanSize.value = plan.size;
    itemEditorPlanHumanId.value = plan.humanId ?? '';
    itemEditorPlanCreatedAt.value = plan.createdAt ?? null;
    itemEditorPlanStateUpdatedAt.value = plan.stateUpdatedAt ?? plan.createdAt ?? null;
    itemEditorCompletionNotes.value = plan.completionNotes ?? '';
    itemEditorLabel.value = plan.title;
    itemEditorText.value = plan.description;
    itemEditorPlanCallbacks.value = callbacks;
    itemEditorVisible.value = true;
  }

  function closeItemEditor(): void {
    itemEditorPlanCallbacks.value?.onClose?.();
    itemEditorPlanId.value = null;
    itemEditorVisible.value = false;
  }

  function onItemEditorClose(): void {
    closeItemEditor();
  }

  async function onPlanSave(updates: { title: string; description: string; status: PlanStatus; stateInfo?: string; type?: PlanType; size?: PlanSize }): Promise<void> {
    await itemEditorPlanCallbacks.value?.onSave?.(updates);
  }

  function onPlanApply(): void {
    itemEditorPlanCallbacks.value?.onApply?.();
    closeItemEditor();
  }

  function onPlanDone(): void {
    itemEditorPlanCallbacks.value?.onDone?.();
    closeItemEditor();
  }

  function onPlanDelete(): void {
    itemEditorPlanCallbacks.value?.onDelete?.();
    closeItemEditor();
  }

  function hasUnsavedChanges(): boolean {
    return itemEditorRef.value?.hasUnsavedChanges?.() ?? false;
  }

  function handleButton(button: string): void {
    itemEditorRef.value?.handleButton(button);
  }

  return {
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
    onItemEditorClose,
    onPlanSave,
    onPlanApply,
    onPlanDone,
    onPlanDelete,
    hasUnsavedChanges,
    handleButton,
  };
}
