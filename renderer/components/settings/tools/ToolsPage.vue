<script setup lang="ts">
import AppButton from '../../common/AppButton.vue';
/**
 * ToolsPage.vue — Settings → Tools: CLI types on the left, the selected one
 * edited in place on the right. Add and Clone write the new type at once and
 * select it; every edit autosaves through `save`.
 */
import { computed, onMounted, ref, watch } from 'vue';
import MasterDetail from '../primitives/MasterDetail.vue';
import ToolEditor, { type ToolEditorValues, type ToolProvider, type ToolStatus } from './ToolEditor.vue';
import { useHookLoginFolders } from '../../../composables/useHookLoginFolders.js';
import { factoryClient, profileClient } from '../../../ipc/clients.js';
import type { QuotaAccountView, RoleEnforcementTable } from '../../../../src/types/factory.js';
import { toolHookView, type ToolKind } from './tool-status-view.js';
import { toolEnforcement } from './enforcement-view.js';
import type { ToolEditorBridgeData } from '../../../stores/modal-bridge.js';
import type { NewToolKind } from '../../../composables/useSettingsController.js';
import { toolsNavRequest } from './tool-editor-view-state.js';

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

const emit = defineEmits<{ 'open-roles': [] }>();

/** A tool asked for from another page (Roles → Open tool) wins over the first row, once. */
const selectedKey = ref<string | null>(toolsNavRequest.selectKey);
toolsNavRequest.selectKey = null;
/** Clear the prior form before loading so it cannot outlive its selection. */
const editing = ref<{ key: string; data: ToolEditorBridgeData } | null>(null);
const loadFailed = ref(false);
const confirmingDelete = ref(false);
const addMenuOpen = ref(false);
const moreOpen = ref(false);

// Status box inputs: hook state per login folder, accounts and the enforcement table.
// Re-read when the page opens and after Install / Update / Remove (enforcement follows hooks).
const hooks = useHookLoginFolders();
const accounts = ref<QuotaAccountView[]>([]);
const enforcementTable = ref<RoleEnforcementTable>({});
const profileName = ref('');
async function refreshStatus(): Promise<void> {
  await hooks.refresh();
  try { accounts.value = await factoryClient.factoryAccounts(); } catch { accounts.value = []; }
  try { enforcementTable.value = await factoryClient.factoryEnforcement(); } catch { enforcementTable.value = {}; }
}
onMounted(async () => {
  void refreshStatus();
  try { profileName.value = (await profileClient.profileActive()).name; } catch { profileName.value = ''; }
});
const kindOf = (data: ToolEditorBridgeData): ToolKind => data.comfyUi ? 'comfyui' : data.api ? 'api' : 'cli';
const status = computed<ToolStatus | undefined>(() => {
  const current = editing.value;
  if (!current) return undefined;
  const hook = toolHookView(current.key, kindOf(current.data), current.data.provider ?? '', hooks.folders.value);
  const account = accounts.value.find(item => item.cliTypes.includes(current.key)) ?? null;
  const nameOf = (key: string) => props.tools.find(tool => tool.key === key)?.name ?? key;
  return {
    hook,
    hookBusy: hook.folder ? hooks.busyDir.value === hooks.keyOf(hook.folder) : false,
    hookError: hooks.error.value,
    account,
    accountSharedBy: account?.cliTypes.map(nameOf) ?? [],
    enforcement: toolEnforcement(enforcementTable.value, current.key),
    profileName: profileName.value,
  };
});
async function onHookAction(action: 'install' | 'update' | 'remove'): Promise<void> {
  const folder = status.value?.hook.folder;
  if (!folder) return;
  await (action === 'remove' ? hooks.remove(folder) : hooks.install(folder));
  await refreshStatus();
}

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
  moreOpen.value = false;
  loadFailed.value = false;
  if (!key) { editing.value = null; return; }
  let data: ToolEditorBridgeData | null = null;
  try { data = await props.load(key); } catch { /* reported below */ }
  if (selectedKey.value !== key) return;
  editing.value = data ? { key, data } : null;
  loadFailed.value = !data;
}, { immediate: true });

function retryLoad(): void {
  const key = selectedKey.value;
  selectedKey.value = null;
  queueMicrotask(() => { selectedKey.value = key; });
}

async function onAdd(kind: NewToolKind): Promise<void> {
  addMenuOpen.value = false;
  const id = await props.add(kind);
  if (id) selectedKey.value = id;
}

async function onClone(): Promise<void> {
  moreOpen.value = false;
  if (!selectedKey.value) return;
  const id = await props.clone(selectedKey.value);
  if (id) selectedKey.value = id;
}

async function onDelete(): Promise<void> {
  if (!selectedKey.value) return;
  if (!confirmingDelete.value) { confirmingDelete.value = true; return; }
  confirmingDelete.value = false;
  moreOpen.value = false;
  await props.remove(selectedKey.value);
}
</script>

<template>
  <MasterDetail v-model="selectedKey" two-screen-when-narrow :items="items" list-title="Tools" :empty-text="`No tools in profile ${profileName || 'this profile'}. Add a CLI tool, an API tool or ComfyUI.`">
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
        <div class="tools-page__more">
          <AppButton variant="secondary" size="sm" class="focusable" :aria-expanded="String(moreOpen)" @click="moreOpen = !moreOpen; confirmingDelete = false">More</AppButton>
          <div v-if="moreOpen" class="tools-page__menu" role="menu">
            <button type="button" role="menuitem" class="tools-page__menu-item focusable" @click="onClone">Clone</button>
            <button type="button" role="menuitem" class="tools-page__menu-item focusable" :disabled="selectedIndex <= 0" @click="move(selectedKey!, 'up')">Move up</button>
            <button type="button" role="menuitem" class="tools-page__menu-item focusable" :disabled="selectedIndex >= tools.length - 1" @click="move(selectedKey!, 'down')">Move down</button>
            <button type="button" role="menuitem" class="tools-page__menu-item tools-page__menu-item--danger focusable" @click="onDelete">{{ confirmingDelete ? 'Delete anyway' : 'Delete' }}</button>
            <p v-if="confirmingDelete" class="tools-page__menu-note">Delete {{ selectedName }}? Press again to confirm.</p>
          </div>
        </div>
      </div>
      <ToolEditor
        v-if="editing"
        :tool-key="editing.key"
        :initial-data="editing.data"
        :binding-profiles="bindingProfiles"
        :validate-name="validateSelectedName"
        :save="save"
        :set-provider="setProvider"
        :status="status"
        @hook-action="onHookAction"
        @open-roles="emit('open-roles')"
      />
      <p v-else-if="loadFailed" class="te-error tools-page__load-error" role="alert">
        Unable to load this tool's settings.
        <AppButton variant="secondary" size="sm" class="focusable" @click="retryLoad">Retry</AppButton>
      </p>
    </template>
  </MasterDetail>
</template>

<style src="./tools-shared.css"></style>
<style scoped>
.tools-page__load-error { margin: var(--spacing-md) 22px; }
</style>

