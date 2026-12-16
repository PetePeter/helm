<script setup lang="ts">
import AppButton from '../common/AppButton.vue';
/**
 * Directory picker modal — select a working directory to spawn a CLI in.
 *
 * Master/detail: projects on the left, the focused project's dirs on the
 * right. Falls back to a single dir list when no dir has project metadata.
 * The caller passes directories for the already selected machine — machine
 * selection happens in Quick Spawn, before choosing a tool.
 *
 * Gamepad: D-pad up/down moves within a pane, left/right (or A / B) switches
 * pane, A on a dir spawns, B in the project pane cancels. Digits pick a dir
 * of the focused project. Keyboard routed via App.vue bridge → useModalStack.
 *
 * Role picker (New session only, when `roles` is passed): Up from the top of a list
 * reaches the Role row, where left/right step through the startable roles. A role the
 * chosen tool enforces only partly or not at all shows the warning box; A on a dir then
 * focuses "Start anyway" (left/right: "Choose another tool") instead of starting.
 */
import { computed, nextTick, ref, watch } from 'vue';
import { SELECTION_KEYS, useModalStack } from '../../composables/useModalStack.js';
import { useModalAutofocus } from '../../composables/useModalAutofocus.js';
import { toDirection, getCliDisplayName } from '../../utils.js';
import { jumpKeyLabel, jumpButtonToPosition } from '../../utils/jump-keys.js';
import { groupDirsByProject, locatePath, type DirItem } from '../../utils/dir-picker-model.js';
import Badge from '../common/Badge.vue';
import { ENFORCEMENT_LABELS, ENFORCEMENT_TONES, type RolePickerOption } from '../settings/tools/enforcement-view.js';

type Pane = 'role' | 'projects' | 'dirs' | 'confirm';
type ListPane = 'projects' | 'dirs';

const MODAL_ID = 'dir-picker';

const props = defineProps<{
  visible: boolean;
  cliType: string;
  items: DirItem[];
  preselectedPath?: string;
  machineId?: string;
  loading?: boolean;
  error?: string;
  /** The role picker's options; absent = no role row (remote spawn, scheduled tasks). */
  roles?: RolePickerOption[];
  roleId?: string;
  /** Set when the chosen tool enforces the chosen role only partly or not at all. */
  roleWarning?: { level: 'partial' | 'none'; text: string } | null;
}>();

const emit = defineEmits<{
  (e: 'select', path: string, machineId: string): void;
  (e: 'cancel'): void;
  (e: 'update:visible', value: boolean): void;
  (e: 'update:roleId', roleId: string): void;
  (e: 'choose-tool'): void;
}>();

const pane = ref<Pane>('dirs');
/** The list pane Down returns to from the role row, and B from the warning buttons. */
const listPane = ref<ListPane>('dirs');
/** 0 = Start anyway, 1 = Choose another tool. */
const confirmIndex = ref(0);
const roleOption = computed(() => props.roles?.find(r => r.id === props.roleId));
const projectIndex = ref(0);
/** Focused dir within the focused project. */
const selectedIndex = ref(0);
const searchQuery = ref('');
const modalStack = useModalStack();
const overlayRef = ref<HTMLElement | null>(null);
const { focusIntoModal } = useModalAutofocus(overlayRef, '.picker-search-input');

function matchesDir(item: DirItem, query: string): boolean {
  return item.name.toLowerCase().includes(query) || item.path.toLowerCase().includes(query);
}

const allProjects = computed(() => groupDirsByProject(props.items));
const normalizedQuery = computed(() => searchQuery.value.trim().toLowerCase());
const filteredItems = computed(() => {
  const query = normalizedQuery.value;
  if (!query) return props.items;
  return props.items.filter(item => matchesDir(item, query));
});
const projects = computed(() => {
  const groups = allProjects.value;
  const query = normalizedQuery.value;
  if (!groups || !query) return groups;
  return groups.flatMap(group => {
    if (group.title.toLowerCase().includes(query)) return [group];
    const dirs = group.dirs.filter(item => matchesDir(item, query));
    return dirs.length ? [{ ...group, dirs }] : [];
  });
});
const dirs = computed<DirItem[]>(() =>
  projects.value ? projects.value[projectIndex.value]?.dirs ?? [] : filteredItems.value,
);
const hasResults = computed(() => projects.value ? projects.value.length > 0 : filteredItems.value.length > 0);
const resultsVisible = computed(() => !props.loading && !props.error && hasResults.value);
const activeDescendant = computed(() => {
  if (!resultsVisible.value) return undefined;
  if (pane.value === 'role' || pane.value === 'confirm') return undefined;
  if (pane.value === 'projects') {
    return projects.value?.[projectIndex.value] ? `dir-picker-project-${projectIndex.value}` : undefined;
  }
  return dirs.value[selectedIndex.value] ? `dir-picker-option-${selectedIndex.value}` : undefined;
});

async function scrollCurrentItemIntoView(): Promise<void> {
  await nextTick();
  const id = pane.value === 'projects'
    ? `dir-picker-project-${projectIndex.value}`
    : `dir-picker-option-${selectedIndex.value}`;
  const item = overlayRef.value?.querySelector<HTMLElement>(`#${id}`);
  if (item && typeof item.scrollIntoView === 'function') {
    item.scrollIntoView({ block: 'nearest' });
  }
}

watch([projects, filteredItems], () => {
  const lastProject = Math.max(0, (projects.value?.length ?? 1) - 1);
  projectIndex.value = Math.min(Math.max(0, projectIndex.value), lastProject);
  selectedIndex.value = Math.min(Math.max(0, selectedIndex.value), Math.max(0, dirs.value.length - 1));
  void scrollCurrentItemIntoView();
});

function updateSearch(event: Event): void {
  searchQuery.value = (event.target as HTMLInputElement).value;
  projectIndex.value = 0;
  selectedIndex.value = 0;
  void scrollCurrentItemIntoView();
}

function reset(): void {
  searchQuery.value = '';
  const groups = projects.value;
  if (!groups) {
    pane.value = 'dirs';
    listPane.value = 'dirs';
    projectIndex.value = 0;
    const idx = props.preselectedPath ? props.items.findIndex(d => d.path === props.preselectedPath) : -1;
    selectedIndex.value = Math.max(idx, 0);
    return;
  }
  const hit = locatePath(groups, props.preselectedPath);
  pane.value = hit ? 'dirs' : 'projects';
  listPane.value = pane.value;
  projectIndex.value = hit?.projectIndex ?? 0;
  selectedIndex.value = hit?.dirIndex ?? 0;
}

watch(() => props.visible, (v) => {
  if (v) {
    reset();
    modalStack.push({ id: MODAL_ID, handler: handleButton, interceptKeys: SELECTION_KEYS });
    void focusIntoModal();
    void scrollCurrentItemIntoView();
  } else {
    modalStack.pop(MODAL_ID);
  }
}, { immediate: true });

function setPane(next: ListPane): void {
  if (!projects.value) return;
  pane.value = next;
  listPane.value = next;
  void scrollCurrentItemIntoView();
}

// A role change that clears the warning leaves no buttons to focus.
watch(() => props.roleWarning, (warning) => { if (!warning && pane.value === 'confirm') backToList(); });

function backToList(): void {
  pane.value = listPane.value;
}

function moveFocus(delta: number): void {
  const index = pane.value === 'projects' ? projectIndex.value : selectedIndex.value;
  if (delta < 0 && index === 0 && props.roles) {
    listPane.value = pane.value as ListPane;
    pane.value = 'role';
    return;
  }
  if (pane.value === 'projects') {
    const last = Math.max(0, (projects.value?.length ?? 1) - 1);
    projectIndex.value = Math.min(last, Math.max(0, projectIndex.value + delta));
    selectedIndex.value = 0;
  } else {
    selectedIndex.value = Math.min(Math.max(0, dirs.value.length - 1), Math.max(0, selectedIndex.value + delta));
  }
  void scrollCurrentItemIntoView();
}

function cancel(): void {
  emit('cancel');
  emit('update:visible', false);
}

/** Left/right on the role row: the next role session_create can start, wrapping. */
function stepRole(delta: number): void {
  const startable = (props.roles ?? []).filter(r => !r.disabledHint);
  if (startable.length === 0) return;
  const at = startable.findIndex(r => r.id === props.roleId);
  const next = startable[(at + delta + startable.length) % startable.length];
  if (next.id !== props.roleId) emit('update:roleId', next.id);
}

function handleRoleButton(button: string): void {
  const dir = toDirection(button);
  if (dir === 'left') stepRole(-1);
  else if (dir === 'right') stepRole(1);
  else if (dir === 'down' || button === 'Tab' || button === 'A') backToList();
  else if (button === 'B') cancel();
}

function handleConfirmButton(button: string): void {
  const dir = toDirection(button);
  if (dir === 'left' || dir === 'right' || button === 'Tab' || button === 'ShiftTab') confirmIndex.value = 1 - confirmIndex.value;
  else if (button === 'A') { if (confirmIndex.value === 0) startAnyway(); else chooseAnotherTool(); }
  else if (button === 'B' || dir === 'up') backToList();
}

function handleButton(button: string): boolean {
  if (pane.value === 'role') { handleRoleButton(button); return true; }
  if (pane.value === 'confirm') { handleConfirmButton(button); return true; }
  const dir = toDirection(button);
  if (dir === 'up' || button === 'ShiftTab') moveFocus(-1);
  else if (dir === 'down' || button === 'Tab') moveFocus(1);
  else if (dir === 'right') setPane('dirs');
  else if (dir === 'left') setPane('projects');
  else if (button === 'A') {
    if (pane.value === 'projects') setPane('dirs');
    else selectDir(selectedIndex.value);
  } else if (button === 'B') {
    if (pane.value === 'dirs' && projects.value) setPane('projects');
    else cancel();
  } else {
    const pos = jumpButtonToPosition(button);
    if (pos !== null) selectDir(pos);
  }
  return true;
}

function selectProject(index: number): void {
  projectIndex.value = index;
  selectedIndex.value = 0;
  setPane('dirs');
}

/** A weak role asks first: the dir is chosen, and the warning's buttons take focus. */
function selectDir(index: number): void {
  if (!dirs.value[index]) return;
  selectedIndex.value = index;
  if (props.roleWarning) {
    listPane.value = 'dirs';
    pane.value = 'confirm';
    confirmIndex.value = 0;
    return;
  }
  startIn(index);
}

function startAnyway(): void {
  startIn(selectedIndex.value);
}

function chooseAnotherTool(): void {
  emit('choose-tool');
  emit('update:visible', false);
}

function startIn(index: number): void {
  const item = dirs.value[index];
  if (item) {
    emit('select', item.path, props.machineId ?? '');
    emit('update:visible', false);
  }
}

function suppressActivationKey(e: KeyboardEvent): void {
  if (e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
  }
}

defineExpose({ handleButton });
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      ref="overlayRef"
      class="modal-overlay modal--visible dir-picker-overlay"
      role="dialog"
      aria-label="Select working directory"
      tabindex="-1"
    >
      <div class="modal" :class="{ 'dir-picker-modal--split': projects }">
        <div class="modal-header">
          <h3 class="modal-title">{{ getCliDisplayName(cliType) }} — Select Directory</h3>
        </div>
        <div class="modal-search">
          <input
            class="field-input focusable picker-search-input"
            type="text"
            aria-label="Search projects and directories"
            role="combobox"
            aria-autocomplete="list"
            :aria-controls="resultsVisible ? (projects ? 'dirPickerProjects dirPickerList' : 'dirPickerList') : undefined"
            :aria-expanded="resultsVisible"
            :aria-activedescendant="activeDescendant"
            data-modal-arrow-navigation
            autocomplete="off"
            :value="searchQuery"
            @input="updateSearch"
          />
        </div>
        <div v-if="roles" class="dir-picker-role" :class="{ 'dir-picker-role--focused': pane === 'role' }">
          <label class="dir-picker-role__label" for="dirPickerRole">Role</label>
          <select
            id="dirPickerRole"
            class="field-input focusable dir-picker-role__select"
            :value="roleId"
            @change="emit('update:roleId', ($event.target as HTMLSelectElement).value)"
          >
            <option v-for="role in roles" :key="role.id" :value="role.id" :disabled="!!role.disabledHint">
              {{ role.name }} · {{ role.scope }}{{ role.level ? ` · ${ENFORCEMENT_LABELS[role.level]}` : '' }}{{ role.disabledHint ? ` · ${role.disabledHint}` : '' }}
            </option>
          </select>
          <Badge v-if="roleOption?.level" :tone="ENFORCEMENT_TONES[roleOption.level]">{{ ENFORCEMENT_LABELS[roleOption.level] }}</Badge>
          <span v-else class="dir-picker-role__hint">no limits to enforce</span>
        </div>
        <div v-if="loading" class="dir-picker-status">Loading directories…</div>
        <div v-else-if="error" class="dir-picker-status dir-picker-status--error">{{ error }}</div>
        <div v-else-if="!hasResults" class="dir-picker-status picker-empty-state" role="status">
          No matching projects or directories
        </div>
        <div v-else class="dir-picker-body">
          <div
            v-if="projects"
            id="dirPickerProjects"
            class="dir-picker-projects"
            role="listbox"
            aria-label="Projects"
          >
            <div
              v-for="(project, i) in projects"
              :id="`dir-picker-project-${i}`"
              :key="project.key || project.title"
              class="dir-picker-project focusable"
              :class="{
                'dir-picker-project--focused': i === projectIndex,
                'dir-picker-project--active': pane === 'projects' && i === projectIndex,
                'dir-picker-project--other': !project.key,
              }"
              tabindex="-1"
              role="option"
              :aria-selected="i === projectIndex"
              @keydown="suppressActivationKey"
              @click="selectProject(i)"
            >
              <span class="dir-picker-project__name">{{ project.title }}</span>
              <span class="dir-picker-project__count">{{ project.dirs.length }}</span>
            </div>
          </div>
          <div
            class="dir-picker-list"
            id="dirPickerList"
            role="listbox"
            aria-label="Directories"
          >
            <div
              v-for="(item, i) in dirs"
              :id="`dir-picker-option-${i}`"
              :key="item.path"
              class="dir-picker-item focusable"
              :class="{ 'dir-picker-item--focused': pane === 'dirs' && i === selectedIndex }"
              tabindex="-1"
              role="option"
              :aria-selected="i === selectedIndex"
              @keydown="suppressActivationKey"
              @click="selectDir(i)"
            >
              <span v-if="jumpKeyLabel(i) != null" class="jump-key">{{ jumpKeyLabel(i) }}</span>
              <span class="dir-picker-item__body">
                <span class="dir-picker-item__name">
                  {{ item.name }}
                  <span v-if="item.isCanonical" class="dir-picker-item__badge">Main</span>
                </span>
                <span class="dir-picker-item__path">{{ item.path }}</span>
              </span>
            </div>
          </div>
        </div>
        <div
          v-if="roles && roleWarning"
          class="dir-picker-warning"
          :class="`dir-picker-warning--${roleWarning.level}`"
          data-testid="role-warning"
          role="alert"
        >
          <p class="dir-picker-warning__text">{{ roleWarning.text }}</p>
          <div class="dir-picker-warning__actions">
            <AppButton
              :variant="roleWarning.level === 'none' ? 'danger' : 'primary'"
              tabindex="-1"
              :class="{ 'dir-picker-warning__action--focused': pane === 'confirm' && confirmIndex === 0 }"
              @keydown="suppressActivationKey"
              @click="startAnyway"
            >Start anyway</AppButton>
            <AppButton
              variant="secondary"
              tabindex="-1"
              :class="{ 'dir-picker-warning__action--focused': pane === 'confirm' && confirmIndex === 1 }"
              @keydown="suppressActivationKey"
              @click="chooseAnotherTool"
            >Choose another tool</AppButton>
          </div>
        </div>
        <div class="modal-footer">
          <AppButton variant="secondary" tabindex="-1" @keydown="suppressActivationKey" @click="cancel">Cancel</AppButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.dir-picker-modal--split {
  width: min(760px, 92vw);
  max-width: none;
}

.dir-picker-body {
  display: flex;
  min-height: 0;
}

.dir-picker-body .dir-picker-list {
  flex: 1;
  min-width: 0;
  max-height: min(60vh, 480px);
}

.dir-picker-projects {
  flex: 0 0 220px;
  overflow-y: auto;
  max-height: min(60vh, 480px);
  padding: var(--spacing-sm);
  border-right: 1px solid var(--border);
}

.dir-picker-project {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: var(--spacing-sm) var(--spacing-md);
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  cursor: pointer;
  transition: background 0.15s;
}

.dir-picker-project:hover,
.dir-picker-project--focused {
  background: var(--bg-tertiary);
}

.dir-picker-project--active {
  border-color: var(--accent);
}

.dir-picker-project__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-primary);
}

.dir-picker-project--other .dir-picker-project__name {
  color: var(--text-secondary);
}

.dir-picker-project__count {
  font-size: 11px;
  color: var(--text-secondary);
}

.dir-picker-status {
  padding: 12px;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.dir-picker-status--error {
  color: var(--danger);
}

.dir-picker-item__path {
  font-size: var(--font-size-sm);
  color: var(--text-dim);
  font-family: monospace;
}

.dir-picker-role {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
}

.dir-picker-role--focused {
  border-color: var(--accent);
}

.dir-picker-role__label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.dir-picker-role__select {
  flex: 1;
  min-width: 0;
}

.dir-picker-role__hint {
  font-size: var(--font-size-sm);
  color: var(--text-dim);
}

/* Full border + tint, never an accent stripe. */
.dir-picker-warning {
  margin: var(--spacing-sm) var(--spacing-md);
  padding: var(--spacing-sm) var(--spacing-md);
  border-radius: var(--radius-sm);
  border: 1px solid var(--warning);
  background: color-mix(in srgb, var(--warning) 10%, transparent);
}

.dir-picker-warning--none {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}

.dir-picker-warning__text {
  margin: 0 0 var(--spacing-sm);
  font-size: var(--font-size-sm);
  color: var(--text-primary);
}

.dir-picker-warning__actions {
  display: flex;
  gap: var(--spacing-sm);
}

.dir-picker-warning__action--focused {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.dir-picker-item__badge {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
}
</style>
