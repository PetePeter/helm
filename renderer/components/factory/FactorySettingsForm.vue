<script setup lang="ts">
/**
 * Factory settings: name, target branch, worker cap, push. With a `factory` it
 * edits that factory and sends only what changed; without one it is the New
 * factory form, which also picks the project and starts the factory manager
 * (tool + optional first instruction). The backend stays the authority and its
 * refusal is shown as written rather than guessed at.
 */
import { computed, reactive, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import Badge from '../common/Badge.vue';
import { useAppStore } from '../../stores/app.js';
import { useFactories } from '../../stores/factories.js';
import { useRolePicker } from '../../composables/useRolePicker.js';
import { ENFORCEMENT_LABELS, ENFORCEMENT_TONES, roleLevelOn } from '../settings/tools/enforcement-view.js';
import { FACTORY_MANAGER_ROLE_ID } from '../../factory/factory-source.js';
import {
  buildFactoryCreate,
  buildFactoryPatch,
  defaultManagerTool,
  draftFromFactory,
  newFactoryDraft,
  type NewFactoryResult,
} from '../../factory/factory-settings.js';
import { factoryClient } from '../../ipc/clients.js';
import { sortByName } from '../../utils/sort-by-name.js';
import { getCliDisplayName } from '../../utils.js';
import type { FactoryNode } from '../../../src/types/factory.js';

const props = defineProps<{
  /** The factory to edit; absent = New factory. */
  factory?: FactoryNode;
  /** New factory: the project to start on (else the active session's, else the first). */
  projectId?: string | null;
}>();
const emit = defineEmits<{ close: [] }>();

const store = useFactories();
const app = useAppStore();
const creating = !props.factory;

const projects = computed(() => app.state.projects);
const tools = computed(() => app.state.cliTypes);
const activeProjectId = app.state.sessions.find(s => s.id === app.state.activeSessionId)?.projectId;
const startProject = props.projectId ?? activeProjectId ?? projects.value[0]?.id ?? '';

const draft = reactive(props.factory
  ? { ...newFactoryDraft({ projectId: '', targetBranch: '', cliType: '' }), ...draftFromFactory(props.factory) }
  : newFactoryDraft({ projectId: startProject, targetBranch: '', cliType: tools.value[0] ?? '' }));
const errors = ref<NewFactoryResult['errors']>({});
const failure = ref('');
const saving = ref(false);

const project = computed(() => projects.value.find(p => p.id === draft.projectId));
const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
/** New factory: the project's git repos (its folders and their direct subfolders); the factory works in the one picked. */
const repos = ref<string[]>([]);
const repoPath = ref('');
watch(project, async (picked) => {
  if (!creating || !picked) return;
  const folders = [picked.canonicalPath, ...(picked.alternatePaths ?? [])];
  const list = await factoryClient.factoryRepos?.(folders).catch(() => []) ?? [];
  if (picked !== project.value) return;
  repos.value = list;
  repoPath.value = list.find(dir => samePath(dir, picked.canonicalPath)) ?? list[0] ?? picked.canonicalPath;
}, { immediate: true });
/** Shown relative to the project's folder when inside it. */
function repoLabel(dir: string): string {
  const root = project.value?.canonicalPath ?? '';
  if (samePath(dir, root)) return `${project.value?.name ?? dir} (project folder)`;
  return dir.toLowerCase().startsWith(root.toLowerCase()) ? dir.slice(root.length).replace(/^[\\/]+/, '') : dir;
}
/** Where the factory's git work happens: the picked repo (New factory) or the project's folder. */
const projectDir = computed(() => repoPath.value || project.value?.canonicalPath || '');

// Per project, asked once when it is chosen: the target defaults to the checkout's current branch
// until the user types one, and Push is on only when the checkout has a remote, until the user sets it.
let branchTouched = false;
/** The project's local branches: the target is picked from these; empty (not a repo) falls back to typing. */
const branches = ref<string[]>([]);
let pushTouched = false;
function touchBranch(): void { branchTouched = true; }
/** Member tools: per role a list of tools, each with its own cap; a tool already listed is not offered again. */
const POOL_ROWS = [
  { id: 'sequence-manager', label: 'Sequence managers' },
  { id: 'worker', label: 'Workers' },
  { id: 'reviewer', label: 'Reviewers' },
  { id: 'investigator', label: 'Investigators' },
] as const;
type PoolRoleId = typeof POOL_ROWS[number]['id'];
const poolChoices = (role: PoolRoleId) => tools.value.filter(tool => !draft.toolPools[role].some(row => row.cliType === tool));
function addPoolTool(role: PoolRoleId): void {
  const tool = poolChoices(role)[0];
  if (tool) draft.toolPools[role].push({ cliType: tool, max: 1 });
}
/** The factory manager's tool: the one being picked (New factory) or the live manager's. */
const managerTool = computed(() => {
  if (creating) return draft.cliType;
  const root = props.factory?.members.find(member => member.roleId === FACTORY_MANAGER_ROLE_ID);
  return root ? app.state.sessions.find(s => s.id === root.sessionId)?.cliType ?? '' : '';
});
/** Every shown tool row gets an amber/red slot, so the inputs can bind; blank slots are dropped on save. */
watch([() => draft.toolPools, managerTool], () => {
  const rows: Array<[string, string]> = POOL_ROWS.flatMap(role => draft.toolPools[role.id].map(row => [role.id, row.cliType] as [string, string]));
  if (managerTool.value) rows.push([FACTORY_MANAGER_ROLE_ID, managerTool.value]);
  for (const [role, cli] of rows) (draft.contextLimits[role] ??= {})[cli] ??= { amber: '', red: '' };
}, { deep: true, immediate: true });
const limitSlot = (role: string, cli: string) => draft.contextLimits[role]?.[cli];
/** The dropdown's "+ New branch…" entry: a value no git branch can have. */
const NEW_BRANCH = '\u0000new-branch';
const BRANCH_PREFIX = 'feature/';
const newBranchName = ref('');
const makingBranch = computed(() => creating && draft.targetBranch === NEW_BRANCH);
function touchPush(): void { pushTouched = true; }
watch(projectDir, async (dir) => {
  if (!creating || !dir) return;
  // Another repo has other branches: its own current branch is the default again.
  branchTouched = false;
  const [branch, remote, list] = await Promise.all([
    branchTouched ? null : factoryClient.factoryCurrentBranch(dir).catch(() => null),
    pushTouched ? null : factoryClient.factoryHasRemote(dir).catch(() => false),
    factoryClient.factoryBranches?.(dir).catch(() => []) ?? [],
  ]);
  if (dir !== projectDir.value) return;
  branches.value = sortByName(list, name => name);
  if (!branchTouched && branch) draft.targetBranch = branch;
  if (!pushTouched && remote !== null) draft.pushToRemote = remote;
}, { immediate: true });

const { table, warning } = useRolePicker(() => creating, () => draft.cliType, () => FACTORY_MANAGER_ROLE_ID);

// The manager tool defaults to the first that fully enforces the role, once the levels are known; a pick the user made stays.
let toolTouched = false;
function touchTool(): void { toolTouched = true; }
watch(table, (levels) => {
  if (creating && !toolTouched) draft.cliType = defaultManagerTool(tools.value, levels);
});
const toolLevel = computed(() => roleLevelOn(table.value, draft.cliType, FACTORY_MANAGER_ROLE_ID));

function toolLabel(toolId: string): string {
  const level = roleLevelOn(table.value, toolId, FACTORY_MANAGER_ROLE_ID);
  return `${getCliDisplayName(toolId)}${level ? ` · ${ENFORCEMENT_LABELS[level]}` : ''}`;
}

async function saveEdit(factory: FactoryNode): Promise<void> {
  const result = buildFactoryPatch(factory, draft);
  errors.value = result.errors;
  if (Object.keys(result.errors).length) return;
  if (!Object.keys(result.patch).length) {
    emit('close');
    return;
  }
  const outcome = await store.update(factory.id, result.patch);
  if (outcome.ok) emit('close');
  else failure.value = outcome.error;
}

async function create(): Promise<void> {
  // "New branch": validate as feature/<name>, then create it locally (no checkout, no push) before the factory.
  const making = makingBranch.value;
  const target = making ? `${BRANCH_PREFIX}${newBranchName.value.trim()}` : draft.targetBranch;
  const result = buildFactoryCreate({ ...draft, targetBranch: making && !newBranchName.value.trim() ? '' : target });
  const repo = projectDir.value;
  if (repo && project.value && !samePath(repo, project.value.canonicalPath)) result.factory.repoPath = repo;
  errors.value = result.errors;
  if (Object.keys(result.errors).length) return;
  if (making) {
    try {
      result.factory.targetBranch = await factoryClient.factoryCreateBranch(projectDir.value, newBranchName.value);
    } catch (error) {
      errors.value = { ...errors.value, targetBranch: error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error) };
      return;
    }
  }
  const outcome = await store.create(result.factory, { ...result.manager, dirPath: projectDir.value });
  if (outcome.ok) emit('close');
  else failure.value = outcome.error;
}

async function save(): Promise<void> {
  failure.value = '';
  saving.value = true;
  try {
    await (props.factory ? saveEdit(props.factory) : create());
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <form
    class="factory-settings"
    :aria-label="creating ? 'New factory' : 'Factory settings'"
    @submit.prevent="save"
    @keydown.esc.stop="emit('close')"
  >
    <h3 v-if="creating" class="factory-settings__title">New factory</h3>
    <label v-if="creating" class="factory-settings__field">
      <span>Project</span>
      <select v-model="draft.projectId" class="focusable" aria-label="Project">
        <option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}</option>
      </select>
      <small v-if="errors.projectId" class="factory-settings__error">{{ errors.projectId }}</small>
    </label>
    <label v-if="creating && repos.length > 1" class="factory-settings__field">
      <span>Repo</span>
      <select v-model="repoPath" class="focusable factory-settings__mono" aria-label="Repo">
        <option v-for="dir in repos" :key="dir" :value="dir" :title="dir">{{ repoLabel(dir) }}</option>
      </select>
    </label>
    <label class="factory-settings__field">
      <span>Name</span>
      <input v-model="draft.name" class="focusable" data-autofocus maxlength="80" aria-label="Factory name" />
      <small v-if="errors.name" class="factory-settings__error">{{ errors.name }}</small>
    </label>
    <label class="factory-settings__field">
      <span>Target branch</span>
      <select v-if="branches.length" v-model="draft.targetBranch" class="focusable factory-settings__mono" aria-label="Target branch" @change="touchBranch">
        <option v-if="draft.targetBranch && draft.targetBranch !== NEW_BRANCH && !branches.includes(draft.targetBranch)" :value="draft.targetBranch">{{ draft.targetBranch }}</option>
        <option v-for="name in branches" :key="name" :value="name">{{ name }}</option>
        <option v-if="creating" :value="NEW_BRANCH">＋ New branch…</option>
      </select>
      <span v-if="makingBranch" class="factory-settings__newbranch">
        <span class="factory-settings__mono">{{ BRANCH_PREFIX }}</span>
        <input v-model="newBranchName" class="focusable factory-settings__mono" aria-label="New branch name" placeholder="name" />
      </span>
      <input v-else v-model="draft.targetBranch" class="focusable factory-settings__mono" aria-label="Target branch" @input="touchBranch" />
      <small v-if="errors.targetBranch" class="factory-settings__error">{{ errors.targetBranch }}</small>
    </label>
    <label class="factory-settings__field factory-settings__field--narrow">
      <span>Max workers</span>
      <input v-model="draft.maxWorkers" class="focusable" type="number" min="1" step="1" aria-label="Max workers" />
      <small v-if="errors.maxWorkers" class="factory-settings__error">{{ errors.maxWorkers }}</small>
    </label>
    <label class="factory-settings__field factory-settings__field--narrow">
      <span>UAT every (plans, 0 = off)</span>
      <input v-model="draft.uatEvery" class="focusable" type="number" min="0" step="1" aria-label="UAT round every N plans" />
      <small v-if="errors.uatEvery" class="factory-settings__error">{{ errors.uatEvery }}</small>
    </label>
    <label class="factory-settings__field factory-settings__field--wide">
      <span>UAT prompt <i>(optional, added to Helm's UAT brief)</i></span>
      <textarea
        v-model="draft.uatPrompt"
        class="focusable"
        rows="3"
        aria-label="UAT prompt"
        placeholder="How to UAT this project: build, launch, what to check"
      />
    </label>
    <label class="factory-settings__check">
      <input v-model="draft.pushToRemote" class="focusable" type="checkbox" @change="touchPush" />
      <span>Push to remote</span>
    </label>
    <label class="factory-settings__check">
      <input v-model="draft.keepWarmManagers" class="focusable" type="checkbox" aria-label="Keep managers warm" />
      <span>Keep managers warm</span>
    </label>
    <label class="factory-settings__check">
      <input v-model="draft.keepWarmWorkers" class="focusable" type="checkbox" aria-label="Keep workers warm" />
      <span>Keep workers warm</span>
    </label>

    <!-- Editable any time; applies to the next spawn. An empty role is the spawner's choice. -->
    <fieldset class="factory-settings__section">
      <legend>Member tools (each tool's max at once; amber / red context tokens, blank = the tool's own)</legend>
      <div v-for="role in POOL_ROWS" :key="role.id" class="factory-settings__field" :data-pool="role.id">
        <span>{{ role.label }}<template v-if="!draft.toolPools[role.id].length">{{ role.id === 'investigator' ? ' — none: workers cannot call one' : ' — chosen by its manager' }}</template></span>
        <div v-for="(row, index) in draft.toolPools[role.id]" :key="row.cliType" class="factory-settings__row">
          <select v-model="row.cliType" class="focusable" :aria-label="`${role.label} tool ${index + 1}`">
            <option :value="row.cliType">{{ getCliDisplayName(row.cliType) }}</option>
            <option v-for="tool in poolChoices(role.id)" :key="tool" :value="tool">{{ getCliDisplayName(tool) }}</option>
          </select>
          <input v-model="row.max" class="focusable factory-settings__max" type="number" min="0" step="1" :aria-label="`${role.label} tool ${index + 1} max`" />
          <template v-if="limitSlot(role.id, row.cliType)">
            <input v-model="limitSlot(role.id, row.cliType)!.amber" class="focusable factory-settings__limit" type="number" min="1" step="any" placeholder="amber" :aria-label="`${role.label} tool ${index + 1} amber above (tokens)`" />
            <input v-model="limitSlot(role.id, row.cliType)!.red" class="focusable factory-settings__limit" type="number" min="1" step="any" placeholder="red" :aria-label="`${role.label} tool ${index + 1} red above (tokens)`" />
          </template>
          <AppButton variant="ghost" size="sm" class="focusable" :aria-label="`Remove ${role.label} tool ${index + 1}`" @click="draft.toolPools[role.id].splice(index, 1)">✕</AppButton>
          <input v-model="row.prompt" class="focusable factory-settings__prompt" type="text" placeholder="When to use this tool (optional)" :aria-label="`${role.label} tool ${index + 1} when to use`" />
        </div>
        <AppButton v-if="poolChoices(role.id).length" variant="secondary" size="sm" class="focusable" :aria-label="`Add ${role.label} tool`" @click="addPoolTool(role.id)">＋ Tool</AppButton>
      </div>
      <small v-if="errors.contextLimits" class="factory-settings__error" role="alert">{{ errors.contextLimits }}</small>
    </fieldset>

    <fieldset v-if="!creating && managerTool && limitSlot(FACTORY_MANAGER_ROLE_ID, managerTool)" class="factory-settings__section">
      <legend>Factory manager context ({{ getCliDisplayName(managerTool) }}; blank = the tool's own)</legend>
      <div class="factory-settings__row">
        <input v-model="limitSlot(FACTORY_MANAGER_ROLE_ID, managerTool)!.amber" class="focusable factory-settings__limit" type="number" min="1" step="any" placeholder="amber" aria-label="Factory manager amber above (tokens)" />
        <input v-model="limitSlot(FACTORY_MANAGER_ROLE_ID, managerTool)!.red" class="focusable factory-settings__limit" type="number" min="1" step="any" placeholder="red" aria-label="Factory manager red above (tokens)" />
      </div>
    </fieldset>

    <fieldset v-if="creating" class="factory-settings__section">
      <legend>Factory manager</legend>
      <label class="factory-settings__field">
        <span>Tool</span>
        <span class="factory-settings__row">
          <select v-model="draft.cliType" class="focusable" aria-label="Factory manager tool" @change="touchTool">
            <option v-for="tool in tools" :key="tool" :value="tool">{{ toolLabel(tool) }}</option>
          </select>
          <Badge v-if="toolLevel" :tone="ENFORCEMENT_TONES[toolLevel]">{{ ENFORCEMENT_LABELS[toolLevel] }}</Badge>
          <template v-if="limitSlot(FACTORY_MANAGER_ROLE_ID, draft.cliType)">
            <input v-model="limitSlot(FACTORY_MANAGER_ROLE_ID, draft.cliType)!.amber" class="focusable factory-settings__limit" type="number" min="1" step="any" placeholder="amber" aria-label="Factory manager amber above (tokens)" />
            <input v-model="limitSlot(FACTORY_MANAGER_ROLE_ID, draft.cliType)!.red" class="focusable factory-settings__limit" type="number" min="1" step="any" placeholder="red" aria-label="Factory manager red above (tokens)" />
          </template>
        </span>
        <small v-if="errors.cliType" class="factory-settings__error">{{ errors.cliType }}</small>
      </label>
      <label class="factory-settings__field factory-settings__field--wide">
        <span>First instruction <i>(optional)</i></span>
        <textarea
          v-model="draft.firstInstruction"
          class="focusable"
          rows="3"
          aria-label="First instruction"
          placeholder="The goal: what the factory should deliver"
        />
      </label>
      <p
        v-if="warning"
        class="factory-settings__warning"
        :class="`factory-settings__warning--${warning.level}`"
        data-testid="role-warning"
        role="alert"
      >{{ warning.text }}</p>
    </fieldset>

    <div class="factory-settings__actions">
      <AppButton type="submit" size="sm" class="focusable" :disabled="saving">{{ creating ? 'Create' : 'Save' }}</AppButton>
      <AppButton variant="secondary" size="sm" class="focusable" @click="emit('close')">Cancel</AppButton>
    </div>
    <small v-if="failure" class="factory-settings__error factory-settings__failure" role="alert">{{ failure }}</small>
  </form>
</template>

<style scoped>
.factory-settings {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--spacing-sm) var(--spacing-md);
  margin: var(--spacing-sm) var(--spacing-md) 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  font-size: var(--font-size-sm);
}
.factory-settings__title {
  flex-basis: 100%;
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-primary);
}
.factory-settings__field {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  flex: 1 1 160px;
  min-width: 0;
  color: var(--text-secondary);
}
.factory-settings__field--narrow { flex: 0 0 110px; }
.factory-settings__field--wide { flex-basis: 100%; }
.factory-settings__row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--spacing-sm); }
.factory-settings__prompt { flex: 1 0 100%; }
.factory-settings__row select { flex: 1; min-width: 0; }
.factory-settings__max { width: 4.5em; }
.factory-settings__limit { width: 9.5em; }
.factory-settings__field input,
.factory-settings__field select,
.factory-settings__field textarea {
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--font-size-md);
}
.factory-settings__field textarea { resize: vertical; }
.factory-settings__mono { font-family: var(--font-mono); }
.factory-settings__newbranch { display: flex; align-items: center; gap: var(--spacing-xs); margin-top: var(--spacing-xs); }
.factory-settings__newbranch input { flex: 1 1 auto; min-width: 0; }
.factory-settings__field input:focus-visible,
.factory-settings__field select:focus-visible,
.factory-settings__field textarea:focus-visible,
.factory-settings__check input:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.factory-settings__check {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  align-self: flex-end;
  padding-bottom: var(--spacing-xs);
  color: var(--text-primary);
  font-size: var(--font-size-md);
}
.factory-settings__section {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-sm) var(--spacing-md);
  flex-basis: 100%;
  margin: 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.factory-settings__section legend { padding: 0 var(--spacing-xs); color: var(--text-secondary); }
/* Full border + tint, never an accent stripe: the Role picker's warning box. */
.factory-settings__warning {
  flex-basis: 100%;
  margin: 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--warning);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  color: var(--text-primary);
}
.factory-settings__warning--none {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}
.factory-settings__actions { display: flex; gap: var(--spacing-sm); align-self: flex-end; }
.factory-settings__error { color: var(--danger); }
.factory-settings__failure { flex-basis: 100%; }
</style>
