<script setup lang="ts">
/**
 * RolesPage.vue — Settings → Roles: what a session may do on top of its tool
 * (docs/tools-and-roles.md). Edited in place and autosaved, with no admin mode.
 * Ad hoc is shown locked; built-ins can be edited but not deleted. Every write
 * goes through the backend RoleManager, which re-validates it.
 */
import { computed, onMounted, ref, watch } from 'vue';
import AppButton from '../../common/AppButton.vue';
import Badge from '../../common/Badge.vue';
import MasterDetail from '../primitives/MasterDetail.vue';
import ToggleRow from '../primitives/ToggleRow.vue';
import { factoryClient, skillsClient } from '../../../ipc/clients.js';
import { useAutosave, trackSave } from '../../../composables/useAutosave.js';
import type { RoleDefinition, RoleEnforcementTable, RoleUsage, RoleWriteScope } from '../../../../src/types/factory.js';
import { cloneRoleDraft, deleteWarning, newRoleId, roleBriefError, roleIsDeletable, roleIsLocked, roleIsResettable, roleNameError } from './role-form.js';
import { ENFORCEMENT_LABELS, ENFORCEMENT_TONES, ROLE_WRITE_TAGS, noFullEnforcementNote, roleRunsOn, weakToolsNote } from './enforcement-view.js';

defineProps<{ profileName?: string }>();
const emit = defineEmits<{ 'open-tool': [toolKey: string] }>();

const WRITE_OPTIONS: ReadonlyArray<{ id: RoleWriteScope; label: string; hint: string }> = [
  { id: 'none', label: 'Read only', hint: 'Edit, Write and NotebookEdit are blocked. For managers and reviewers.' },
  { id: 'worktree', label: 'Own worktree', hint: 'Helm cuts a worktree and branch per session; writes outside it are denied.' },
  { id: 'any', label: 'Anywhere', hint: 'No limit. This is how a normal session behaves.' },
];

const roles = ref<RoleDefinition[]>([]);
const table = ref<RoleEnforcementTable>({});
const usage = ref<RoleUsage>({});
const skills = ref<Array<{ id: string; name: string }>>([]);
const loadError = ref('');
const selectedId = ref<string | null>(null);
const draft = ref<RoleDefinition | null>(null);
const confirmingDelete = ref(false);
const addingSkill = ref(false);

const items = computed(() => roles.value.map(role => ({
  id: role.id,
  name: role.name,
  detail: role.id === 'adhoc' ? 'default, locked' : role.brief.split('\n')[0]?.slice(0, 60) ?? '',
  tag: ROLE_WRITE_TAGS[role.write],
})));
const locked = computed(() => draft.value ? roleIsLocked(draft.value.id) : true);
// Read from the stored role: only a save sets or clears its customised mark, and the draft never takes it over.
const storedIsResettable = (id: string): boolean => roles.value.some(role => role.id === id && roleIsResettable(role));
const resettable = computed(() => draft.value ? storedIsResettable(draft.value.id) : false);
const nameError = computed(() => draft.value ? roleNameError(draft.value.name, roles.value, draft.value.id) : null);
const briefError = computed(() => draft.value ? roleBriefError(draft.value.brief) : null);
// The matrix reflects the saved role: enforcement is derived in main from what is stored.
const runsOn = computed(() => selectedId.value ? roleRunsOn(table.value, selectedId.value) : []);
const weakNote = computed(() => weakToolsNote(runsOn.value));
const noFullNote = computed(() => draft.value ? noFullEnforcementNote(draft.value.name, runsOn.value) : null);
const inUseWarning = computed(() => draft.value ? deleteWarning(draft.value.name, usage.value[draft.value.id] ?? 0) : null);
const skillName = (id: string) => skills.value.find(skill => skill.id === id)?.name ?? id;
const addableSkills = computed(() => skills.value.filter(skill => !draft.value?.skills.includes(skill.id)));

async function refresh(): Promise<void> {
  try {
    const [list, used] = await Promise.all([factoryClient.factoryRoles(), factoryClient.factoryRoleUsage()]);
    roles.value = list;
    usage.value = used;
    loadError.value = '';
    void refreshTable();
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error);
  }
}

/** Probes every CLI type and is slow: never await it before showing or saving a role. */
async function refreshTable(): Promise<void> {
  try {
    table.value = await factoryClient.factoryEnforcement();
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error);
  }
}

onMounted(async () => {
  await refresh();
  try { skills.value = (await skillsClient.skillList() ?? []).map((skill: { id: string; name: string }) => ({ id: skill.id, name: skill.name })); } catch { skills.value = []; }
});

watch(roles, list => {
  if (!list.some(role => role.id === selectedId.value)) selectedId.value = list[0]?.id ?? null;
}, { immediate: true });

// A save can bring a built-in back to its default: then there is nothing left to confirm.
watch(resettable, can => { if (!can) confirmingDelete.value = false; });

let savedSignature = '';
/** The role being deleted or reset: a save of its old draft would bring the old text back. */
let removingId: string | null = null;

/** Show the stored role in the editor, dropping whatever the draft held. */
function loadDraft(id: string | null): void {
  confirmingDelete.value = false;
  addingSkill.value = false;
  const role = roles.value.find(item => item.id === id);
  // A plain copy: structuredClone refuses the reactive proxy the list holds.
  draft.value = role ? { ...role, skills: [...role.skills], ...(role.mcpAllow ? { mcpAllow: [...role.mcpAllow] } : {}) } : null;
  savedSignature = JSON.stringify(draft.value);
}

watch(selectedId, async id => {
  await autosave.flush();
  loadDraft(id);
});

const autosave = useAutosave(async () => {
  const role = draft.value;
  if (!role || roleIsLocked(role.id) || role.id === removingId) return true;
  const error = nameError.value ?? briefError.value;
  if (error) throw new Error(`Not saved: ${error}`);
  const signature = JSON.stringify(role);
  const saved = await factoryClient.factoryRoleSet({ ...role, name: role.name.trim(), skills: [...role.skills], ...(role.mcpAllow ? { mcpAllow: [...role.mcpAllow] } : {}) });
  savedSignature = signature;
  roles.value = roles.value.map(item => item.id === saved.id ? saved : item);
  // A write scope change changes what the tools can enforce.
  void refreshTable();
  return true;
});

watch(draft, value => {
  if (value && JSON.stringify(value) !== savedSignature) autosave.schedule();
}, { deep: true });

async function create(role: RoleDefinition): Promise<void> {
  const ok = await trackSave(async () => {
    const saved = await factoryClient.factoryRoleSet(role);
    await refresh();
    selectedId.value = saved.id;
  });
  if (!ok) await refresh();
}

function onAdd(): void {
  const name = roleNameError('New role', roles.value, '') ? `New role ${roles.value.length + 1}` : 'New role';
  void create({ id: newRoleId(name, roles.value), name, skills: [], write: 'none', canSpawn: false, brief: '' });
}

function onClone(): void {
  if (draft.value) void create(cloneRoleDraft(draft.value, roles.value));
}

async function onDelete(): Promise<void> {
  const role = draft.value;
  if (!role || !(roleIsDeletable(role.id) || resettable.value)) return;
  if (!confirmingDelete.value) { confirmingDelete.value = true; return; }
  confirmingDelete.value = false;
  // Let a waiting or running save land first, so none can arrive after the delete.
  await autosave.flush();
  // That save may have been the default typed back by hand: nothing left to reset.
  if (!roleIsDeletable(role.id) && !storedIsResettable(role.id)) return;
  removingId = role.id;
  const removed = await trackSave(() => factoryClient.factoryRoleDelete(role.id));
  await refresh();
  if (removed && draft.value?.id === role.id) {
    autosave.cancel();
    // A reset keeps the same role selected, so the selection watcher does not reload it.
    if (selectedId.value === role.id) loadDraft(role.id);
  }
  removingId = null;
}

function addSkill(id: string): void {
  if (draft.value && id && !draft.value.skills.includes(id)) draft.value.skills.push(id);
  addingSkill.value = false;
}
function removeSkill(id: string): void {
  if (draft.value) draft.value.skills = draft.value.skills.filter(skill => skill !== id);
}
</script>

<template>
  <div class="roles-page">
    <p v-if="loadError" class="te-error" role="alert">Unable to load roles: {{ loadError }} <AppButton variant="secondary" size="sm" class="focusable" @click="refresh">Retry</AppButton></p>
    <MasterDetail v-model="selectedId" two-screen-when-narrow :items="items" list-title="Roles" empty-text="No roles.">
      <template #list-actions>
        <AppButton variant="primary" size="sm" class="focusable" @click="onAdd">+ Add</AppButton>
      </template>
      <template #detail>
        <template v-if="draft">
          <div class="tools-page__head">
            <h3 class="tools-page__title">{{ draft.name || draft.id }}</h3>
            <span class="tools-page__kind">{{ WRITE_OPTIONS.find(o => o.id === draft!.write)?.label }}</span>
            <span v-if="!draft.canSpawn" class="tools-page__kind">cannot start sessions</span>
            <span v-if="locked" class="tools-page__kind">locked</span>
            <div v-if="!locked" class="tools-page__actions">
              <AppButton variant="secondary" size="sm" class="focusable" @click="onClone">Clone</AppButton>
              <AppButton v-if="roleIsDeletable(draft.id)" variant="danger" size="sm" class="focusable" @click="onDelete">{{ confirmingDelete ? 'Delete anyway' : 'Delete' }}</AppButton>
              <AppButton v-else-if="resettable" variant="danger" size="sm" class="focusable" @click="onDelete">{{ confirmingDelete ? 'Reset anyway' : 'Reset to default' }}</AppButton>
            </div>
          </div>
          <p v-if="!locked && confirmingDelete" class="te-section__hint tools-page__note" role="status">{{ resettable ? `Reset ${draft.name} to the shipped brief? Press again to confirm.` : inUseWarning ?? `Delete ${draft.name}? Press again to confirm.` }}</p>
          <p v-if="!locked && !roleIsDeletable(draft.id)" class="te-section__hint tools-page__note">Built-in: it can be edited, not deleted.</p>
          <div class="tool-editor__body">
            <p v-if="locked" class="te-section__hint">Ad hoc is the unrestricted default every session without a role runs under, so it cannot be changed.</p>

            <fieldset class="te-section">
              <legend class="te-section__legend">Permissions</legend>
              <div class="te-field">
                <label for="role-name">Name</label>
                <input id="role-name" v-model="draft.name" type="text" class="te-input focusable" :disabled="locked" />
              </div>
              <p v-if="nameError" class="te-error" role="alert">{{ nameError }}</p>
              <div class="te-field">
                <span class="te-label">Where it may write</span>
                <div class="te-seg" role="radiogroup" aria-label="Where it may write">
                  <button
                    v-for="option in WRITE_OPTIONS" :key="option.id" type="button" role="radio"
                    class="te-seg__opt focusable" :class="{ 'te-seg__opt--active': draft.write === option.id }"
                    :aria-checked="draft.write === option.id" :disabled="locked" @click="draft.write = option.id"
                  >{{ option.label }}</button>
                </div>
                <p class="te-section__hint">{{ WRITE_OPTIONS.find(o => o.id === draft!.write)?.hint }}</p>
              </div>
              <ToggleRow v-model="draft.canSpawn" label="May start other sessions" :disabled="locked">
                <template #hint>Off: session_create and factory_spawn are refused for this role.</template>
              </ToggleRow>
            </fieldset>

            <fieldset class="te-section">
              <legend class="te-section__legend">Brief</legend>
              <p class="te-section__hint">Injected at session start and after compaction; a one-line [HELM_ROLE] reminder rides every prompt.</p>
              <textarea id="role-brief" v-model="draft.brief" rows="7" class="te-input focusable" aria-label="Brief" :disabled="locked"></textarea>
              <p v-if="briefError" class="te-error" role="alert">{{ briefError }}</p>
            </fieldset>

            <fieldset class="te-section">
              <legend class="te-section__legend">Extra skills</legend>
              <div class="roles-page__chips">
                <span v-for="id in draft.skills" :key="id" class="te-chip">
                  {{ skillName(id) }}
                  <button v-if="!locked" type="button" class="roles-page__chip-x focusable" :aria-label="`Remove ${skillName(id)}`" @click="removeSkill(id)">✕</button>
                </span>
                <template v-if="!locked">
                  <select v-if="addingSkill" class="te-select te-select--inline focusable" aria-label="Add skill" @change="addSkill(($event.target as HTMLSelectElement).value)">
                    <option value="">Choose a skill…</option>
                    <option v-for="skill in addableSkills" :key="skill.id" :value="skill.id">{{ skill.name }}</option>
                  </select>
                  <AppButton v-else variant="secondary" size="sm" class="focusable" :disabled="addableSkills.length === 0" @click="addingSkill = true">+ add skill</AppButton>
                </template>
              </div>
              <p v-if="draft.skills.length === 0" class="te-section__hint">None. Skills listed here are offered to every session in this role.</p>
            </fieldset>

            <fieldset class="te-section">
              <legend class="te-section__legend">Runs on</legend>
              <p v-if="runsOn.length === 0" class="te-section__hint">A role that may write anywhere has no limit to enforce, so it runs the same on every tool and never warns.</p>
              <template v-else>
                <p v-if="noFullNote" class="te-warn" role="status">{{ noFullNote }}</p>
                <p v-else-if="weakNote" class="te-warn" role="status">{{ weakNote }}</p>
                <table class="te-hook-table roles-page__matrix">
                  <thead><tr><th>Tool</th><th>Enforcement</th><th>Why</th><th></th></tr></thead>
                  <tbody>
                    <tr v-for="row in runsOn" :key="row.toolId">
                      <td>{{ row.toolName }}</td>
                      <td><Badge :tone="ENFORCEMENT_TONES[row.level]">{{ ENFORCEMENT_LABELS[row.level] }}</Badge></td>
                      <td class="te-hook-table__desc">{{ row.reason }}</td>
                      <td><AppButton variant="secondary" size="sm" class="focusable" @click="emit('open-tool', row.toolId)">Open tool</AppButton></td>
                    </tr>
                  </tbody>
                </table>
                <p class="te-section__hint">Enforcement is derived from what each tool offers, not set by hand. Full: a spawn-time limit and the fail-closed hook policy are both in force. Partial: only one of them is. None: neither.</p>
              </template>
            </fieldset>
          </div>
        </template>
      </template>
    </MasterDetail>
  </div>
</template>

<style scoped>
.roles-page { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.roles-page__chips { display: flex; flex-wrap: wrap; gap: var(--spacing-xs); align-items: center; }
.roles-page__chip-x { margin-left: 4px; padding: 0; border: 0; background: none; color: var(--text-dim); font: inherit; cursor: pointer; }
.roles-page__chip-x:focus { outline: none; box-shadow: var(--focus-ring); }
</style>
