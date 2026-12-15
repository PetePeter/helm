<script setup lang="ts">
import AppButton from '../../common/AppButton.vue';
/**
 * ToolsPage.vue — Settings → Tools: CLI types on the left, the selected one
 * edited in place on the right. Add and Clone write the new type at once and
 * select it; every edit autosaves through `save`.
 */
import { computed, ref, watch } from 'vue';
import MasterDetail from '../primitives/MasterDetail.vue';
import ToolEditor, { type ToolEditorValues, type ToolProvider } from './ToolEditor.vue';
import type { ToolEditorBridgeData } from '../../../stores/modal-bridge.js';
import type { NewToolKind } from '../../../composables/useSettingsController.js';

/** The kind is chosen here, once: a tool cannot change kind after creation. */
const ADD_KINDS: Array<{ kind: NewToolKind; label: string }> = [
  { kind: 'cli', label: 'CLI tool' },
  { kind: 'api', label: 'API tool (Helm runs the model)' },
  { kind: 'comfyui', label: 'ComfyUI (image and video)' },
];

export interface ToolItem {
  key: string;
  name: string;
  command: string;
  hasInitialPrompt: boolean;
  initialPromptCount: number;
}

const props = defineProps<{
  tools: ToolItem[];
  bindingProfiles: Array<{ id: string; name: string }>;
  validateName: (name: string, excludeKey?: string) => string | null;
  load: (key: string) => Promise<ToolEditorBridgeData | null>;
  save: (key: string, values: ToolEditorValues) => Promise<boolean>;
  add: (kind: NewToolKind) => Promise<string | null>;
  setProvider: (key: string, provider: ToolProvider | null) => Promise<boolean>;
  clone: (key: string) => Promise<string | null>;
  remove: (key: string) => Promise<void>;
  move: (key: string, direction: 'up' | 'down') => Promise<void>;
}>();

const selectedKey = ref<string | null>(null);
/** Clear the prior form before loading so it cannot outlive its selection. */
const editing = ref<{ key: string; data: ToolEditorBridgeData } | null>(null);
const loadFailed = ref(false);
const confirmingDelete = ref(false);
const addMenuOpen = ref(false);
const kindLabel = computed(() => {
  const data = editing.value?.data;
  return data?.comfyUi ? 'ComfyUI' : data?.api ? 'API tool' : 'CLI tool';
});

const items = computed(() => props.tools.map((tool) => ({
  id: tool.key,
  name: tool.name,
  detail: tool.command,
  tag: tool.initialPromptCount ? `${tool.initialPromptCount} prompt${tool.initialPromptCount === 1 ? '' : 's'}` : undefined,
})));
const selectedIndex = computed(() => props.tools.findIndex((tool) => tool.key === selectedKey.value));
const selectedName = computed(() => props.tools[selectedIndex.value]?.name ?? '');
const validateSelectedName = (name: string) => props.validateName(name, editing.value?.key);

// Keep a valid selection as the list changes (first load, delete).
watch(() => props.tools, (tools) => {
  if (!tools.some((tool) => tool.key === selectedKey.value)) selectedKey.value = tools[0]?.key ?? null;
}, { immediate: true });

// The editor stays mounted across selections (it swaps tools in place), so the
// open section tab carries over to the next tool. Cleared only on failure.
watch(selectedKey, async (key) => {
  confirmingDelete.value = false;
  loadFailed.value = false;
  if (!key) { editing.value = null; return; }
  let data: ToolEditorBridgeData | null = null;
  try { data = await props.load(key); } catch { /* reported below */ }
  if (selectedKey.value !== key) return;
  editing.value = data ? { key, data } : null;
  loadFailed.value = !data;
}, { immediate: true });

async function onAdd(kind: NewToolKind): Promise<void> {
  addMenuOpen.value = false;
  const id = await props.add(kind);
  if (id) selectedKey.value = id;
}

async function onClone(): Promise<void> {
  if (!selectedKey.value) return;
  const id = await props.clone(selectedKey.value);
  if (id) selectedKey.value = id;
}

async function onDelete(): Promise<void> {
  if (!selectedKey.value) return;
  if (!confirmingDelete.value) { confirmingDelete.value = true; return; }
  confirmingDelete.value = false;
  await props.remove(selectedKey.value);
}
</script>

<template>
  <MasterDetail v-model="selectedKey" :items="items" list-title="CLI types" empty-text="No CLI types configured.">
    <template #list-actions>
      <div class="tools-page__add">
        <AppButton variant="primary" size="sm" class="focusable" :aria-expanded="String(addMenuOpen)" @click="addMenuOpen = !addMenuOpen">+ Add</AppButton>
        <div v-if="addMenuOpen" class="tools-page__add-menu" role="menu">
          <button v-for="option in ADD_KINDS" :key="option.kind" type="button" role="menuitem" class="tools-page__add-item focusable" @click="onAdd(option.kind)">{{ option.label }}</button>
        </div>
      </div>
    </template>
    <template #detail>
      <div class="tools-page__head">
        <h3 class="tools-page__title">{{ selectedName }}</h3>
        <span v-if="editing" class="tools-page__kind">{{ kindLabel }}</span>
        <AppButton variant="secondary" size="sm" class="focusable" :disabled="selectedIndex <= 0" title="Move up" @click="move(selectedKey!, 'up')">Up</AppButton>
        <AppButton variant="secondary" size="sm" class="focusable" :disabled="selectedIndex >= tools.length - 1" title="Move down" @click="move(selectedKey!, 'down')">Down</AppButton>
        <AppButton variant="secondary" size="sm" class="focusable" @click="onClone">Clone</AppButton>
        <AppButton variant="danger" size="sm" class="focusable" @click="onDelete">{{ confirmingDelete ? 'Confirm delete' : 'Delete' }}</AppButton>
      </div>
      <ToolEditor
        v-if="editing"
        :tool-key="editing.key"
        :initial-data="editing.data"
        :binding-profiles="bindingProfiles"
        :validate-name="validateSelectedName"
        :save="save"
        :set-provider="setProvider"
      />
      <p v-else-if="loadFailed" role="alert">Unable to load this tool's settings.</p>
    </template>
  </MasterDetail>
</template>

<style scoped>
.tools-page__add { position: relative; }
.tools-page__add-menu {
  position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; min-width: 220px;
  display: flex; flex-direction: column; padding: 4px;
  background: var(--bg-secondary); border: 1px solid var(--border); border-radius: var(--radius-sm);
}
.tools-page__add-item {
  padding: 6px 10px; border: 0; border-radius: var(--radius-sm); background: transparent; text-align: left;
  color: var(--text-primary); font: inherit; font-size: var(--font-size-sm); cursor: pointer;
}
.tools-page__add-item:hover { background: var(--bg-hover); }
.tools-page__add-item:focus { outline: none; box-shadow: var(--focus-ring); }
.tools-page__kind {
  padding: 2px 10px; border: 1px solid var(--border); border-radius: 999px;
  color: var(--text-secondary); font-size: var(--font-size-sm); white-space: nowrap;
}
.tools-page__head {
  display: flex; align-items: center; gap: var(--spacing-sm);
  padding: 14px 22px; border-bottom: 1px solid var(--border);
}
.tools-page__title {
  flex: 1; min-width: 0; margin: 0; font-size: var(--font-size-lg); font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
</style>
