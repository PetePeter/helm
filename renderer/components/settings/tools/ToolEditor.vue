<script setup lang="ts">
import AppButton from '../../common/AppButton.vue';
import { DEFAULT_CACHE_EXPIRE_MINUTES, DEFAULT_CACHE_WARN_MINUTES } from '../../../../src/session/prompt-staleness.js';
import { HEARTBEAT_CLOSE, HEARTBEAT_OPEN, KEEP_WARM_DEFAULT_TEXT } from '../../../../src/session/keep-warm-prompt.js';
/**
 * Tool editor — the detail pane of Settings → Tools. Edits one CLI type in
 * place and autosaves: every edit is debounced into one `save` call, after the
 * same validation the old modal ran on its Save button. A rejected edit stays
 * on screen with its error and is not written.
 */
import { ref, watch, computed, onMounted } from 'vue';
import PromptTextarea from '../../common/PromptTextarea.vue';
import PillTabs from '../primitives/PillTabs.vue';
import ToggleRow from '../primitives/ToggleRow.vue';
import TemplateFieldInput from './TemplateFieldInput.vue';
import { HOOK_INJECTION_DEFINITIONS } from '../../../../src/session/hooks/hook-injections.js';
import { useAutosave } from '../../../composables/useAutosave.js';
import { toolsClient } from '../../../ipc/clients.js';
import type { ToolEditorApiConfig, ToolEditorComfyUiConfig } from '../../../stores/modal-bridge.js';
import { cloneDefaultComfyUiConfig } from '../../../../src/session/comfyui/comfyui-config.js';
import { SUGGESTED_HEADLESS_COMMANDS } from '../../../../src/session/headless-command.js';
import { isValidContextLimits, type ContextLimits } from '../../../../src/session/context-limits.js';

/** Tooltip of the Headless Command field: what it is for, and a line that works. */
const HEADLESS_COMMAND_HINT = [
  'Runs this CLI once, with no terminal, when it is the Auto memory recording model.',
  'Helm writes the prompt to {promptFile} and reads the reply from {outputFile}: the line needs both.',
  `Example: ${SUGGESTED_HEADLESS_COMMANDS.claude}`,
].join('\n');
const HELM_AUTOFILLED_ENV_ITEMS = [
  { name: 'HELM_MCP_TOKEN', value: '<autofilled by helm>' },
  { name: 'HELM_SESSION_ID', value: '<autofilled by helm>' },
  { name: 'HELM_SESSION_NAME', value: '<autofilled by helm>' },
] as const;
const HELM_AUTOFILLED_ENV_NAMES = new Set(HELM_AUTOFILLED_ENV_ITEMS.map((item) => item.name));
const DEFAULT_API_BASE_URL = 'http://127.0.0.1:8080/v1';
const DEFAULT_MAX_TOOL_ROUNDS = 25;
type ApiToolCatalogItem = { name: string; description: string; source: 'native' | 'helm' };
const SUBMIT_SUFFIX_OPTIONS = [
  { label: 'Carriage Return (CR / \\r)', value: '\\r' },
  { label: 'Line Feed (LF / \\n)', value: '\\n' },
  { label: 'Both (CRLF / \\r\\n)', value: '\\r\\n' },
] as const;
type SubmitSuffixOption = typeof SUBMIT_SUFFIX_OPTIONS[number]['value'];

function normalizeSubmitSuffix(value?: string): SubmitSuffixOption {
  if (value === '\\n' || value === '\n') return '\\n';
  if (value === '\\r\\n' || value === '\r\n') return '\\r\\n';
  return '\\r';
}

export interface ToolEditorData {
  api?: ToolEditorApiConfig | null;
  comfyUi?: ToolEditorComfyUiConfig | null;
  name: string;
  env: Array<{ name: string; value: string; mode?: 'replace' | 'append' | 'prepend' }>;
  initialPromptDelay: number;
  spawnCommand: string;
  resumeCommand: string;
  continueCommand: string;
  headlessCommand?: string;
  renameCommand: string;
  helmPreambleForInterSession?: boolean;
  largeTextAsTempFile: boolean;
  messReminders?: boolean;
  saveMemoriesOnClose?: boolean;
  disabledHookInjections?: string[];
  cacheWarnMinutes?: number;
  overrunStopPercent?: number;
  cacheExpireMinutes?: number;
  noPromptCache?: boolean;
  contextWindow?: number;
  contextLimits?: ContextLimits;
  keepWarmPrompt?: string;
  mouseTracking?: boolean;
  bindingProfileId?: string;
  submitSuffix: string;
  helmActions: { clear: string; compact: string; export: string; stop: string };
  initialPrompt: Array<{ label: string; sequence: string }>;
}

export interface ToolEditorValues {
  name: string;
  env: Array<{ name: string; value: string; mode?: 'replace' | 'append' | 'prepend' }>;
  initialPromptDelay: number;
  spawnCommand: string;
  resumeCommand: string;
  continueCommand: string;
  headlessCommand?: string;
  renameCommand: string;
  helmPreambleForInterSession?: boolean;
  largeTextAsTempFile: boolean;
  messReminders?: boolean;
  saveMemoriesOnClose?: boolean;
  disabledHookInjections?: string[];
  cacheWarnMinutes?: number;
  overrunStopPercent?: number;
  cacheExpireMinutes?: number;
  noPromptCache?: boolean;
  contextWindow: number;
  contextLimits: ContextLimits | null;
  keepWarmPrompt: string;
  mouseTracking?: boolean;
  bindingProfileId: string;
  submitSuffix: string;
  helmActions: { clear: string; compact: string; export: string; stop: string };
  _promptItems: Array<{ label: string; sequence: string }>;
  api: ToolEditorApiConfig | null;
  comfyUi: ToolEditorComfyUiConfig | null;
}

const props = defineProps<{
  /** The CLI type's uuid identity; a change loads a different tool. */
  toolKey: string;
  initialData: ToolEditorData;
  /** Binding profiles the tool can point at; '' in the picker means none. */
  bindingProfiles?: Array<{ id: string; name: string }>;
  /** Returns an error message when the name is not usable, or null when it is. */
  validateName?: (name: string) => string | null;
  /** Persist one tool's edited values; resolves false when the write was refused. */
  save: (toolKey: string, values: ToolEditorValues) => Promise<boolean>;
}>();

const name = ref('');
const nameError = ref<string | null>(null);
type EnvItem = { id: number; name: string; value: string; mode: 'replace' | 'append' | 'prepend' };
const envItems = ref<EnvItem[]>([]);
const initialPromptDelay = ref(2000);
const spawnCommand = ref('');
const resumeCommand = ref('');
const continueCommand = ref('');
const headlessCommand = ref('');
const renameCommand = ref('');
const helmPreambleForInterSession = ref(true);
const largeTextAsTempFile = ref(false);
/** Suggested ETA overrun threshold when the watchdog is first ticked. */
const DEFAULT_OVERRUN_PERCENT = 50;
const messReminders = ref(true);
const saveMemoriesOnClose = ref(true);
const disabledHookInjections = ref<string[]>([]);
/** closeSaveMemories is a PTY prompt with its own toggle above, not a hook injection. */
const HOOK_INJECTION_ROWS = HOOK_INJECTION_DEFINITIONS.filter(item => item.id !== 'closeSaveMemories');
function setHookInjection(id: string, on: boolean): void {
  disabledHookInjections.value = on
    ? disabledHookInjections.value.filter(item => item !== id)
    : [...disabledHookInjections.value, id];
}
const overrunWatchdog = ref(false);
const overrunPercent = ref(DEFAULT_OVERRUN_PERCENT);
const cacheWarnMinutes = ref(DEFAULT_CACHE_WARN_MINUTES);
const cacheExpireMinutes = ref(DEFAULT_CACHE_EXPIRE_MINUTES);
const mouseTracking = ref(false);
const contextWindow = ref(0);
const manualContextLimits = ref(false);
const contextAmber = ref(0);
const contextRed = ref(0);
const contextLimitsValid = computed(() => !manualContextLimits.value
  || isValidContextLimits({ amber: contextAmber.value, red: contextRed.value }));
const noPromptCache = ref(false);
type ToolKind = 'cli' | 'api' | 'comfyui';
const noPromptCacheByKind = ref<Record<ToolKind, boolean>>({ cli: false, api: false, comfyui: true });
const keepWarmPrompt = ref('');
const bindingProfileId = ref('');
const submitSuffix = ref<SubmitSuffixOption>('\\r');
const helmActionClear = ref('');
const helmActionCompact = ref('');
const helmActionExport = ref('');
const helmActionStop = ref('');

// API tool: Helm runs the agent loop itself; no spawn/resume commands apply.
const toolKind = ref<ToolKind>('cli');
watch(noPromptCache, value => { noPromptCacheByKind.value[toolKind.value] = value; });
watch(toolKind, kind => { noPromptCache.value = noPromptCacheByKind.value[kind]; });
const apiBaseUrl = ref(DEFAULT_API_BASE_URL);
const apiModel = ref('');
const apiKeyEnv = ref('');
const apiMaxToolRounds = ref(DEFAULT_MAX_TOOL_ROUNDS);
const apiSlots = ref(1);
const apiSystemPrompt = ref('');
const apiAllowed = ref<Set<string>>(new Set());
const apiCatalog = ref<ApiToolCatalogItem[]>([]);
const apiCatalogGroups = computed(() => ([
  { source: 'native' as const, label: 'Native', tools: apiCatalog.value.filter(t => t.source === 'native') },
  { source: 'helm' as const, label: 'Helm', tools: apiCatalog.value.filter(t => t.source === 'helm') },
]));
const comfyUi = ref<ToolEditorComfyUiConfig>(cloneDefaultComfyUiConfig());
const comfyProfileId = ref('image');
const comfyProfileName = ref('Image');
const comfyProfileKind = ref<'image' | 'video'>('image');
const comfyWorkflowJson = ref('');
const comfyMappingsJson = ref('');
const comfyDefaultsJson = ref('');
const comfyOutputNodeIds = ref('');
const comfyError = ref('');

function loadComfyProfile(profileId = comfyProfileId.value): void {
  const profile = comfyUi.value.profiles.find(item => item.id === profileId);
  if (!profile) return;
  comfyProfileId.value = profile.id;
  comfyProfileName.value = profile.name;
  comfyProfileKind.value = profile.kind;
  comfyWorkflowJson.value = JSON.stringify(profile.workflow, null, 2);
  comfyMappingsJson.value = JSON.stringify(profile.mappings, null, 2);
  comfyDefaultsJson.value = JSON.stringify(profile.defaults ?? {}, null, 2);
  comfyOutputNodeIds.value = profile.outputNodeIds.join(', ');
  comfyError.value = '';
}

function commitComfyProfile(): boolean {
  try {
    const workflow = JSON.parse(comfyWorkflowJson.value) as Record<string, unknown>;
    const mappings = JSON.parse(comfyMappingsJson.value) as Record<string, { nodeId: string; input: string }>;
    const defaults = JSON.parse(comfyDefaultsJson.value) as Record<string, string | number>;
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) throw new Error('Workflow must be an object');
    if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) throw new Error('Mappings must be an object');
    if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) throw new Error('Defaults must be an object');
    const profile = {
      id: comfyProfileId.value,
      name: comfyProfileName.value.trim(),
      kind: comfyProfileKind.value,
      workflow,
      mappings,
      defaults,
      outputNodeIds: comfyOutputNodeIds.value.split(',').map(id => id.trim()).filter(Boolean),
    };
    if (!profile.name) throw new Error('Profile name is required');
    comfyUi.value = {
      ...comfyUi.value,
      endpoint: comfyUi.value.endpoint.trim(),
      profiles: comfyUi.value.profiles.map(item => item.id === profile.id ? profile : item),
    };
    comfyError.value = '';
    return true;
  } catch (error) {
    comfyError.value = error instanceof Error ? error.message : String(error);
    return false;
  }
}

function selectComfyProfile(event: Event): void {
  if (!commitComfyProfile()) return;
  loadComfyProfile((event.target as HTMLSelectElement).value);
}

function addComfyProfile(): void {
  if (!commitComfyProfile()) return;
  const id = `custom-${Date.now()}`;
  comfyUi.value.profiles.push({ id, name: 'Custom profile', kind: 'image', workflow: {}, mappings: {}, outputNodeIds: [] });
  loadComfyProfile(id);
}

function importComfyWorkflow(): void {
  try {
    const parsed = JSON.parse(comfyWorkflowJson.value) as Record<string, unknown>;
    const graph = parsed.prompt && typeof parsed.prompt === 'object' ? parsed.prompt : parsed;
    if (!graph || typeof graph !== 'object' || Array.isArray(graph)) throw new Error('Expected a ComfyUI API workflow object');
    comfyWorkflowJson.value = JSON.stringify(graph, null, 2);
    comfyError.value = '';
  } catch (error) {
    comfyError.value = error instanceof Error ? error.message : String(error);
  }
}

async function loadApiCatalog(): Promise<void> {
  try {
    apiCatalog.value = await toolsClient.toolsApiToolCatalog();
  } catch (error) {
    console.error('Failed to load API tool catalog:', error);
    apiCatalog.value = [];
  }
}

function toggleApiTool(toolName: string, on: boolean): void {
  const next = new Set(apiAllowed.value);
  if (on) next.add(toolName); else next.delete(toolName);
  apiAllowed.value = next;
}

function setApiGroup(source: 'native' | 'helm', on: boolean): void {
  const next = new Set(apiAllowed.value);
  for (const tool of apiCatalog.value) {
    if (tool.source !== source) continue;
    if (on) next.add(tool.name); else next.delete(tool.name);
  }
  apiAllowed.value = next;
}

interface SeqItem { label: string; sequence: string }
const promptItems = ref<SeqItem[]>([]);

let nextEnvId = 1;

type SectionId = 'general' | 'launch' | 'api' | 'comfyui' | 'behaviour' | 'environment' | 'helm-actions' | 'prompts';
const section = ref<SectionId>('general');
const sections = computed(() => [
  { id: 'general', label: 'General' },
  ...(toolKind.value === 'cli' ? [{ id: 'launch', label: 'Launch' }] : []),
  ...(toolKind.value === 'api' ? [{ id: 'api', label: 'API' }] : []),
  ...(toolKind.value === 'comfyui' ? [{ id: 'comfyui', label: 'ComfyUI' }] : []),
  { id: 'behaviour', label: 'Behaviour' },
  { id: 'environment', label: 'Environment' },
  { id: 'helm-actions', label: 'Helm actions' },
  { id: 'prompts', label: 'Initial prompts' },
]);
watch(sections, (list) => {
  if (!list.some((item) => item.id === section.value)) section.value = 'general';
});

function initForm(): void {
  const d = props.initialData;
  const kind: ToolKind = d.comfyUi ? 'comfyui' : d.api ? 'api' : 'cli';
  name.value = d.name ?? '';
  nameError.value = null;
  envItems.value = Array.isArray(d.env)
    ? d.env.map(item => ({
        id: nextEnvId++,
        name: typeof item?.name === 'string' ? item.name : '',
        value: typeof item?.value === 'string' ? item.value : '',
        mode: (item.mode === 'append' || item.mode === 'prepend') ? item.mode : 'replace',
      }))
        .filter((item) => !HELM_AUTOFILLED_ENV_NAMES.has(item.name.trim()))
    : [];
  initialPromptDelay.value = d.initialPromptDelay ?? 2000;
  spawnCommand.value = d.spawnCommand ?? '';
  resumeCommand.value = d.resumeCommand ?? '';
  continueCommand.value = d.continueCommand ?? '';
  headlessCommand.value = d.headlessCommand ?? '';
  renameCommand.value = d.renameCommand ?? '';
  helmPreambleForInterSession.value = d.helmPreambleForInterSession !== false;
  largeTextAsTempFile.value = Boolean(d.largeTextAsTempFile);
  messReminders.value = d.messReminders !== false;
  saveMemoriesOnClose.value = d.saveMemoriesOnClose !== false;
  disabledHookInjections.value = [...(d.disabledHookInjections ?? [])];
  overrunWatchdog.value = (d.overrunStopPercent ?? 0) > 0;
  overrunPercent.value = d.overrunStopPercent || DEFAULT_OVERRUN_PERCENT;
  cacheWarnMinutes.value = d.cacheWarnMinutes || DEFAULT_CACHE_WARN_MINUTES;
  cacheExpireMinutes.value = d.cacheExpireMinutes || DEFAULT_CACHE_EXPIRE_MINUTES;
  mouseTracking.value = Boolean(d.mouseTracking);
  contextWindow.value = d.contextWindow ?? 0;
  manualContextLimits.value = Boolean(d.contextLimits);
  contextAmber.value = d.contextLimits?.amber ?? 0;
  contextRed.value = d.contextLimits?.red ?? 0;
  noPromptCacheByKind.value = {
    cli: kind === 'cli' && Boolean(d.noPromptCache),
    api: kind === 'api' && Boolean(d.noPromptCache),
    comfyui: kind === 'comfyui' ? d.noPromptCache ?? true : true,
  };
  noPromptCache.value = noPromptCacheByKind.value[kind];
  keepWarmPrompt.value = d.keepWarmPrompt ?? '';
  bindingProfileId.value = d.bindingProfileId ?? '';
  submitSuffix.value = normalizeSubmitSuffix(d.submitSuffix);
  helmActionClear.value = d.helmActions?.clear ?? '';
  helmActionCompact.value = d.helmActions?.compact ?? '';
  helmActionExport.value = d.helmActions?.export ?? '';
  helmActionStop.value = d.helmActions?.stop ?? '';
  toolKind.value = kind;
  apiBaseUrl.value = d.api?.baseUrl || DEFAULT_API_BASE_URL;
  apiModel.value = d.api?.model ?? '';
  apiKeyEnv.value = d.api?.apiKeyEnv ?? '';
  apiMaxToolRounds.value = d.api?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  apiSlots.value = d.api?.slots ?? 1;
  apiSystemPrompt.value = d.api?.systemPrompt ?? '';
  apiAllowed.value = new Set(d.api?.allowedTools ?? []);
  comfyUi.value = structuredClone(d.comfyUi ?? cloneDefaultComfyUiConfig());
  comfyProfileId.value = comfyUi.value.profiles[0]?.id ?? '';
  loadComfyProfile();
  promptItems.value = Array.isArray(d.initialPrompt)
    ? d.initialPrompt.map(item => ({
        label: typeof item?.label === 'string' ? item.label : '',
        sequence: typeof item?.sequence === 'string' ? item.sequence : '',
      }))
    : [];
}

const HELM_INIT_PROMPT = {
  label: 'Helm session init',
  sequence: 'Call session_info to get Helm MCP initial information.{Enter}',
};

function addPromptItem(): void {
  promptItems.value.push({ label: '', sequence: '' });
}

function addHelmInitPromptItem(): void {
  promptItems.value.push({ ...HELM_INIT_PROMPT });
}

function removePromptItem(index: number): void {
  promptItems.value.splice(index, 1);
}

function addEnvItem(): void {
  envItems.value.push({ id: nextEnvId++, name: '', value: '', mode: 'replace' });
}

function removeEnvItem(index: number): void {
  envItems.value.splice(index, 1);
}

/** The old Save button's checks; false leaves the edit unsaved with its error shown. */
function validate(): boolean {
  nameError.value = props.validateName?.(name.value) ?? null;
  if (nameError.value || !contextLimitsValid.value) return false;
  if (toolKind.value === 'comfyui') {
    if (!commitComfyProfile()) return false;
    try {
      const endpoint = new URL(comfyUi.value.endpoint);
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Use an HTTP or HTTPS endpoint without embedded credentials');
    } catch (error) {
      comfyError.value = error instanceof Error ? error.message : 'Invalid ComfyUI endpoint';
      return false;
    }
  }
  return true;
}

function collectValues(): ToolEditorValues {
  return {
    name: name.value,
    env: envItems.value.map(item => ({
      name: item.name,
      value: item.value,
      ...(item.mode !== 'replace' ? { mode: item.mode } : {}),
    })),
    initialPromptDelay: initialPromptDelay.value,
    spawnCommand: spawnCommand.value,
    resumeCommand: resumeCommand.value,
    continueCommand: continueCommand.value,
    headlessCommand: headlessCommand.value,
    renameCommand: renameCommand.value,
    ...(helmPreambleForInterSession.value !== true ? { helmPreambleForInterSession: helmPreambleForInterSession.value } : {}),
    largeTextAsTempFile: largeTextAsTempFile.value,
    ...(messReminders.value !== true ? { messReminders: messReminders.value } : {}),
    saveMemoriesOnClose: saveMemoriesOnClose.value,
    disabledHookInjections: [...disabledHookInjections.value],
    overrunStopPercent: overrunWatchdog.value && overrunPercent.value > 0 ? overrunPercent.value : 0,
    cacheWarnMinutes: cacheWarnMinutes.value,
    cacheExpireMinutes: cacheExpireMinutes.value,
    mouseTracking: mouseTracking.value,
    contextWindow: contextWindow.value || 0,
    contextLimits: manualContextLimits.value ? { amber: contextAmber.value, red: contextRed.value } : null,
    noPromptCache: noPromptCache.value,
    keepWarmPrompt: keepWarmPrompt.value,
    bindingProfileId: bindingProfileId.value,
    submitSuffix: submitSuffix.value,
    helmActions: {
      clear: helmActionClear.value.trim(),
      compact: helmActionCompact.value.trim(),
      export: helmActionExport.value.trim(),
      stop: helmActionStop.value.trim(),
    },
    _promptItems: promptItems.value.map(i => ({ label: i.label, sequence: i.sequence })),
    api: toolKind.value === 'api'
      ? {
          baseUrl: apiBaseUrl.value,
          model: apiModel.value,
          apiKeyEnv: apiKeyEnv.value,
          // Catalog order keeps the saved list stable however the ticks were clicked.
          allowedTools: [
            ...apiCatalog.value.map(t => t.name).filter(n => apiAllowed.value.has(n)),
            ...[...apiAllowed.value].filter(n => !apiCatalog.value.some(t => t.name === n)),
          ],
          systemPrompt: apiSystemPrompt.value,
          maxToolRounds: apiMaxToolRounds.value,
          slots: apiSlots.value,
        }
      : null,
    comfyUi: toolKind.value === 'comfyui' ? comfyUi.value : null,
  };
}


// Everything an edit can touch, including the ComfyUI JSON drafts that only
// reach `comfyUi` once validated, so typing in them still triggers a save.
// API tool selections are a set; catalog order must not make them look edited.
const editSignature = computed(() => {
  const values = collectValues();
  if (values.api) values.api.allowedTools = [...values.api.allowedTools].sort();
  return JSON.stringify([
    values, comfyProfileName.value, comfyProfileKind.value,
    comfyWorkflowJson.value, comfyMappingsJson.value, comfyDefaultsJson.value, comfyOutputNodeIds.value,
  ]);
});
let savedSignature = '';
// The tool the form holds. Lags props.toolKey for one flush on selection
// change, so a pending edit is written to the tool it was made on.
let formKey = '';

const autosave = useAutosave(async () => {
  if (!validate()) {
    throw new Error(nameError.value ?? (comfyError.value || 'Context warnings: red must be above amber'));
  }
  const signature = editSignature.value;
  const ok = await props.save(formKey, collectValues());
  if (ok) savedSignature = signature;
  return ok;
});

watch(editSignature, (signature) => {
  if (signature !== savedSignature) autosave.schedule();
});

let formSwitchGeneration = 0;
watch(() => props.toolKey, (key, previousKey) => {
  const generation = ++formSwitchGeneration;
  const resetForm = () => {
    if (generation !== formSwitchGeneration) return;
    formKey = key;
    initForm();
    savedSignature = editSignature.value;
  };
  if (previousKey === undefined) { resetForm(); return; }
  void autosave.flush().then(resetForm);
}, { immediate: true });

onMounted(async () => {
  await loadApiCatalog();
  // Sorted signatures make catalog order a no-op; drop any save it still queued.
  if (editSignature.value === savedSignature) autosave.cancel();
});
</script>

<template>
  <div class="tool-editor">
    <PillTabs v-model="section" class="tool-editor__sections" :tabs="sections" />
    <div class="tool-editor__body">
      <fieldset class="te-section" v-show="section === 'general'">
        <legend class="te-section__legend">Basic</legend>
        <div class="te-field">
          <label for="te-name">Name</label>
          <input id="te-name" v-model="name" type="text" placeholder="e.g. Claude Code" class="focusable te-input" />
        </div>
        <p v-if="nameError" class="te-error">{{ nameError }}</p>
        <p class="te-identity">id: {{ toolKey }}</p>
        <div class="te-field">
          <label for="te-kind">Type</label>
          <select id="te-kind" v-model="toolKind" class="te-select focusable">
            <option value="cli">CLI (spawned in a terminal)</option>
            <option value="api">API tool (Helm runs the model)</option>
            <option value="comfyui">ComfyUI (image and video generation)</option>
          </select>
          <p v-if="toolKind === 'api'" class="te-section__hint">An API tool talks to an OpenAI-compatible endpoint directly. Helm runs the agent loop, the ticked tools and the chat reply itself.</p>
        </div>
      </fieldset>

      <fieldset class="te-section" v-show="section === 'comfyui'">
        <legend class="te-section__legend">ComfyUI</legend>
        <div class="te-field">
          <label for="te-comfy-endpoint">Server endpoint</label>
          <input id="te-comfy-endpoint" v-model="comfyUi.endpoint" type="url" placeholder="http://127.0.0.1:8188" class="te-input te-input--mono focusable" />
        </div>
        <div class="te-field">
          <label for="te-comfy-start">Start command</label>
          <input id="te-comfy-start" v-model="comfyUi.startCommand" type="text" placeholder="Run when a local server is down; empty = never start it" class="te-input te-input--mono focusable" />
        </div>
        <div class="te-grid-2col">
          <div class="te-field">
            <label for="te-comfy-profile">Profile</label>
            <select id="te-comfy-profile" :value="comfyProfileId" class="te-select focusable" @change="selectComfyProfile">
              <option v-for="profile in comfyUi.profiles" :key="profile.id" :value="profile.id">{{ profile.name }} · {{ profile.kind }}</option>
            </select>
          </div>
          <div class="te-field"><label for="te-comfy-name">Profile name</label><input id="te-comfy-name" v-model="comfyProfileName" class="te-input focusable" /></div>
          <div class="te-field">
            <label for="te-comfy-kind">Media kind</label>
            <select id="te-comfy-kind" v-model="comfyProfileKind" class="te-select focusable"><option value="image">Image</option><option value="video">Video</option></select>
          </div>
          <div class="te-field te-comfy-actions">
            <span>API workflow</span>
            <AppButton variant="secondary" size="sm" type="button" class="focusable" @click="importComfyWorkflow">Import pasted JSON</AppButton>
            <AppButton variant="secondary" size="sm" type="button" class="focusable" @click="addComfyProfile">Add profile</AppButton>
          </div>
        </div>
        <p class="te-section__hint">Paste a ComfyUI “Save (API Format)” graph, then map the prompt and output nodes below. Graph editing stays in ComfyUI.</p>
        <div class="te-field">
          <label for="te-comfy-workflow">API workflow JSON</label>
          <textarea id="te-comfy-workflow" v-model="comfyWorkflowJson" rows="10" class="te-input te-input--mono focusable"></textarea>
        </div>
        <div class="te-field">
          <label for="te-comfy-mappings">Input mappings JSON</label>
          <textarea id="te-comfy-mappings" v-model="comfyMappingsJson" rows="4" class="te-input te-input--mono focusable" placeholder="{ &quot;prompt&quot;: { &quot;nodeId&quot;: &quot;2&quot;, &quot;input&quot;: &quot;text&quot; } }"></textarea>
          <p class="te-section__hint">Map prompt, negativePrompt, width, height, steps, cfg, seed, length and fps to { nodeId, input }.</p>
        </div>
        <div class="te-grid-2col">
          <div class="te-field"><label for="te-comfy-defaults">Mapped defaults JSON</label><textarea id="te-comfy-defaults" v-model="comfyDefaultsJson" rows="3" class="te-input te-input--mono focusable" placeholder="{ &quot;width&quot;: 512, &quot;height&quot;: 512 }"></textarea></div>
          <div class="te-field"><label for="te-comfy-outputs">Output node IDs</label><input id="te-comfy-outputs" v-model="comfyOutputNodeIds" class="te-input te-input--mono focusable" placeholder="7, 11" /></div>
        </div>
        <p v-if="comfyError" class="te-error" role="alert">{{ comfyError }}</p>
      </fieldset>

      <fieldset class="te-section" v-show="section === 'api'">
        <legend class="te-section__legend">API</legend>
        <div class="te-grid-2col">
          <div class="te-field"><label for="te-api-url">Base URL</label><input id="te-api-url" v-model="apiBaseUrl" type="text" :placeholder="DEFAULT_API_BASE_URL" class="te-input te-input--mono focusable" /></div>
          <div class="te-field"><label for="te-api-model">Model</label><input id="te-api-model" v-model="apiModel" type="text" placeholder="e.g. minicpm" class="te-input te-input--mono focusable" /></div>
          <div class="te-field"><label for="te-api-key">API key env var</label><input id="te-api-key" v-model="apiKeyEnv" type="text" placeholder="e.g. OPENROUTER_API_KEY" class="te-input te-input--mono focusable" /></div>
          <div class="te-field"><label for="te-api-rounds">Max tool rounds</label><input id="te-api-rounds" v-model.number="apiMaxToolRounds" type="number" min="1" step="1" class="te-input focusable" /></div>
          <div class="te-field"><label for="te-api-slots">Slots</label><input id="te-api-slots" v-model.number="apiSlots" type="number" min="1" step="1" class="te-input focusable" /></div>
        </div>
        <p class="te-section__hint">Slots: model requests in flight at once (match the server's parallel slots). Subagents queue for a free slot.</p>
        <p class="te-section__hint">Only the variable name is stored; Helm reads the key from the environment at spawn.</p>
        <div class="te-field">
          <label for="te-api-system">Extra system prompt</label>
          <textarea id="te-api-system" v-model="apiSystemPrompt" rows="3" class="te-input focusable" placeholder="Appended to Helm's built-in instructions"></textarea>
        </div>
        <div v-for="group in apiCatalogGroups" :key="group.source" class="te-api-group">
          <div class="te-api-group__header">
            <span class="te-api-group__title">{{ group.label }} tools</span>
            <AppButton variant="secondary" size="sm" type="button" class="focusable" @click="setApiGroup(group.source, true)">All</AppButton>
            <AppButton variant="secondary" size="sm" type="button" class="focusable" @click="setApiGroup(group.source, false)">None</AppButton>
          </div>
          <label v-for="tool in group.tools" :key="tool.name" class="te-api-tool">
            <input
              type="checkbox"
              class="focusable"
              :checked="apiAllowed.has(tool.name)"
              @change="toggleApiTool(tool.name, ($event.target as HTMLInputElement).checked)"
            />
            <span class="te-api-tool__name">{{ tool.name }}</span>
            <span class="te-api-tool__desc">{{ tool.description }}</span>
          </label>
          <p v-if="group.tools.length === 0" class="te-section__hint">No tools available.</p>
        </div>
      </fieldset>

      <fieldset class="te-section" v-show="section === 'environment'">
        <legend class="te-section__legend">Environment Variables</legend>
        <p class="te-section__hint">
          Set a literal value or reference an existing host environment variable.
          Examples: <code>COPILOT_MODEL = gpt-5.1-chat</code>,
          <code>COPILOT_PROVIDER_API_KEY = %AZURE_API_KEY%</code>,
          <code>COPILOT_PROVIDER_BASE_URL = ${AZURE_API_BASE}</code>.
        </p>
        <div class="te-env-list te-env-list--managed">
          <div v-for="item in HELM_AUTOFILLED_ENV_ITEMS" :key="item.name" class="te-env-item te-grid-2col te-env-item--readonly">
            <input :value="item.name" type="text" class="te-input te-input--mono" readonly disabled />
            <input :value="item.value" type="text" class="te-input te-input--mono" readonly disabled />
          </div>
        </div>
        <p class="te-section__hint">Helm injects these values at runtime for every spawned CLI session. They are read-only here.</p>
        <div class="te-env-list">
          <div v-for="(item, idx) in envItems" :key="item.id" class="te-env-item te-grid-3col">
            <input :id="`te-env-name-${idx}`" type="text" class="focusable te-input te-input--mono" placeholder="Variable name, e.g. PATH" :value="item.name" @input="item.name = ($event.target as HTMLInputElement).value" />
            <div class="te-env-value-row">
              <input :id="`te-env-value-${idx}`" type="text" class="focusable te-input te-input--mono" placeholder="Value or env ref like %AZURE_API_KEY% or ${AZURE_API_KEY}" :value="item.value" @input="item.value = ($event.target as HTMLInputElement).value" />
              <AppButton variant="danger" size="sm" type="button" class="focusable" title="Remove" @click="removeEnvItem(idx)">✕</AppButton>
            </div>
            <select :id="`te-env-mode-${idx}`" class="focusable te-input te-input--mode" :value="item.mode" @change="item.mode = ($event.target as HTMLSelectElement).value as 'replace' | 'append' | 'prepend'">
              <option value="replace">Replace</option>
              <option value="prepend">Prepend</option>
              <option value="append">Append</option>
            </select>
          </div>
        </div>
        <AppButton variant="secondary" type="button" class="focusable" @click="addEnvItem">+ Add Variable</AppButton>
      </fieldset>

      <fieldset class="te-section" v-show="section === 'launch'">
        <legend class="te-section__legend">Launch</legend>
        <TemplateFieldInput v-model="spawnCommand" field="spawnCommand" input-id="te-spawn" label="Spawn Command" placeholder="e.g. codex --dangerously-bypass-approvals-and-sandbox" />
        <TemplateFieldInput v-model="resumeCommand" field="resumeCommand" input-id="te-resume" label="Resume Command" placeholder="Template for resuming sessions" />
        <TemplateFieldInput v-model="continueCommand" field="continueCommand" input-id="te-continue" label="Continue Command" placeholder="Template for continuing sessions" />
        <TemplateFieldInput v-model="headlessCommand" field="headlessCommand" input-id="te-headless" label="Headless Command" :title="HEADLESS_COMMAND_HINT" placeholder="Blank = this tool cannot be the Auto memory recording model" />
        <TemplateFieldInput v-model="renameCommand" field="renameCommand" input-id="te-rename" label="Rename Command" placeholder="Template for renaming sessions" />
      </fieldset>

      <fieldset class="te-section" v-show="section === 'behaviour'">
        <legend class="te-section__legend">Behavior</legend>
        <div class="te-grid-2col">
          <div class="te-field">
            <label for="te-delay">Initial Prompt Delay (ms)</label>
            <input id="te-delay" v-model.number="initialPromptDelay" type="number" min="0" step="100" class="focusable te-input" />
          </div>
        </div>
        <div class="te-field">
          <label for="te-binding-profile">Binding Profile</label>
          <select id="te-binding-profile" v-model="bindingProfileId" class="focusable te-select">
            <option value="">None</option>
            <option v-for="profile in bindingProfiles ?? []" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
          </select>
          <p class="te-section__hint">Gamepad button map this CLI type uses. Profiles are edited in Settings → Bindings.</p>
        </div>
        <div class="te-field">
          <label for="te-submit-suffix">Submit Suffix</label>
          <select id="te-submit-suffix" v-model="submitSuffix" class="focusable te-select">
            <option v-for="option in SUBMIT_SUFFIX_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
          <p class="te-section__hint">Character sequence sent when submitting text for this CLI type.</p>
        </div>
        <ToggleRow v-model="helmPreambleForInterSession" label="Use Helm preamble for inter-session messages">
          <template #hint>When enabled (default), inter-session messages are wrapped in a [HELM_MSG] envelope. When disabled, plain text only.</template>
        </ToggleRow>
        <ToggleRow v-model="largeTextAsTempFile" label="Send large Helm MCP messages as temp file paths">
          <template #hint>When enabled, large session_send_text payloads are written to a temp file and the recipient gets the file path plus reading instructions.</template>
        </ToggleRow>
        <ToggleRow v-model="messReminders" label="Allow Mess reminders">
          <template #hint>When enabled (default), a session of this type is nudged about unread Mess posts once it falls quiet. Turn off for CLIs that are not an LLM — the nudge is prose typed into stdin.</template>
        </ToggleRow>
        <ToggleRow v-model="saveMemoriesOnClose" label="Save memories on close">
          <template #hint>When enabled (default), closing a session of this type first asks its LLM to save key memories, then it closes itself (or after 5 minutes). Close it again to close at once.</template>
        </ToggleRow>
        <div v-if="toolKind !== 'comfyui'" class="te-field">
          <label>Hook injections</label>
          <p class="te-section__hint">Text Helm adds to this CLI's context through its hooks. Untick to stop sending it to sessions of this type. Wording is edited in Settings → CLI Integrations.</p>
          <table class="te-hook-table">
            <thead><tr><th>Group</th><th>Injection</th><th>What it does</th><th>On</th></tr></thead>
            <tbody>
              <tr v-for="item in HOOK_INJECTION_ROWS" :key="item.id">
                <td>{{ item.group }}</td>
                <td>{{ item.label }}</td>
                <td class="te-hook-table__desc">{{ item.description }}</td>
                <td>
                  <input
                    type="checkbox"
                    class="focusable"
                    :aria-label="item.label"
                    :checked="!disabledHookInjections.includes(item.id)"
                    @change="setHookInjection(item.id, ($event.target as HTMLInputElement).checked)"
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <ToggleRow v-model="overrunWatchdog" label="Stop on ETA overrun">
          <template #hint>Breaks death spirals. Once a session runs this much past its own finish estimate, Helm sends the stop action (Helm actions) and asks whether it is stuck: if so, it asks its orchestrator, else the session that created it, else you. Once per estimate.</template>
        </ToggleRow>
        <div class="te-field"><label for="te-overrun-percent">Overrun threshold (%)</label><input id="te-overrun-percent" v-model.number="overrunPercent" :disabled="!overrunWatchdog" type="number" min="1" step="5" class="te-input focusable" /></div>
        <ToggleRow v-model="mouseTracking" label="Mouse tracking (app captures mouse; Shift+drag to select)" />
        <ToggleRow
          :model-value="noPromptCache"
          label="No prompt cache (local model)"
          @update:model-value="noPromptCache = $event"
        >
          <template #hint>Minutes since the last prompt. Past the short cache the row has faded, Mess reminders stop and an orange warning shows above the terminal; past the long cache it turns red. With no prompt cache, none of this applies: no fade, no warning, no auto-freeze.</template>
        </ToggleRow>
        <div class="te-field"><label for="te-cache-warn">Short cache (minutes)</label><input id="te-cache-warn" v-model.number="cacheWarnMinutes" :disabled="noPromptCache" type="number" min="1" step="1" class="te-input focusable" /></div>
        <div class="te-field"><label for="te-cache-expire">Long cache (minutes)</label><input id="te-cache-expire" v-model.number="cacheExpireMinutes" :disabled="noPromptCache" type="number" min="1" step="1" class="te-input focusable" /></div>
        <div class="te-field"><label for="te-context-window">Context window (tokens)</label><input id="te-context-window" v-model.number="contextWindow" type="number" min="0" step="1000" placeholder="auto" class="te-input focusable" /></div>
        <ToggleRow v-model="manualContextLimits" label="Manual context warnings" />
        <template v-if="manualContextLimits">
          <div class="te-field"><label for="te-context-amber">Amber above (tokens)</label><input id="te-context-amber" v-model.number="contextAmber" type="number" min="1" step="1000" class="te-input focusable" /></div>
          <div class="te-field"><label for="te-context-red">Red above (tokens)</label><input id="te-context-red" v-model.number="contextRed" type="number" min="1" step="1000" class="te-input focusable" /></div>
          <p v-if="!contextLimitsValid" class="te-error" role="alert">Red must be above amber, both above 0.</p>
        </template>
        <p class="te-section__hint">The session row's context graph turns amber and red past these limits. Unticked: 75% and 90% of the context window. The window comes from the CLI when it reports one (Claude, Codex, Copilot); otherwise from the field above.</p>
        <div class="te-field">
          <label for="te-keep-warm">Heartbeat text</label>
          <input id="te-keep-warm" v-model="keepWarmPrompt" :disabled="noPromptCache" type="text" :placeholder="KEEP_WARM_DEFAULT_TEXT" class="te-input focusable" />
          <p class="te-section__hint">What a Keep cache warm ping says, in sequence syntax. Blank uses the default shown. Helm sends it as <code>{{ HEARTBEAT_OPEN }} your text{{ HEARTBEAT_CLOSE }}</code>, so Quick Compact always strips it.</p>
        </div>
      </fieldset>

      <fieldset class="te-section" v-show="section === 'helm-actions'">
        <legend class="te-section__legend">Helm Actions</legend>
        <p class="te-section__hint">
          Map Helm's worker-control MCP tools to this CLI's built-in commands, in sequence syntax
          (<code>{Enter}</code>, <code>{Wait 500}</code>, <code>{Ctrl+C}</code>). Leave a field blank to mark the
          action unsupported — its MCP tool then returns an error. Default is an implied Enter; add
          <code>{NoSend}</code> to suppress it, and <code>{Wait N}</code> to hold the MCP call's return by N ms.
        </p>
        <TemplateFieldInput v-model="helmActionClear" field="clear" input-id="te-action-clear" label="Clear" placeholder="e.g. /clear{Enter}" />
        <TemplateFieldInput v-model="helmActionCompact" field="compact" input-id="te-action-compact" label="Compact" placeholder="e.g. /compact {instruction}{Enter}" />
        <TemplateFieldInput v-model="helmActionExport" field="export" input-id="te-action-export" label="Export" placeholder="e.g. /export {path}{Enter}" />
        <TemplateFieldInput v-model="helmActionStop" field="stop" input-id="te-action-stop" label="Stop" note="sent before quick compact; blank = Esc burst" placeholder="e.g. {Esc}{Wait 150}{Esc}{Wait 150}{Esc}{Wait 150}{Esc}" />
      </fieldset>

      <fieldset class="te-section te-section--prompts" v-show="section === 'prompts'">
        <legend class="te-section__legend">Initial Prompts</legend>
        <div class="te-prompts-list">
          <div v-for="(item, idx) in promptItems" :key="idx" class="te-prompt-item">
            <div class="te-prompt-item__header">
              <input type="text" class="focusable te-input te-input--sm" placeholder="Label, e.g. commit" :value="item.label" @input="item.label = ($event.target as HTMLInputElement).value" />
              <AppButton variant="danger" size="sm" type="button" class="focusable" title="Remove" @click="removePromptItem(idx)">✕</AppButton>
            </div>
            <PromptTextarea
              v-model="item.sequence"
              placeholder="Sequence, e.g. use skill(commit){Send}"
              :rows="2"
              :min-rows="2"
              :max-rows="10"
            />
          </div>
        </div>
        <div class="te-prompts-actions">
          <AppButton variant="secondary" type="button" class="focusable sequence-list-add" @click="addPromptItem">+ Add Item</AppButton>
          <AppButton variant="secondary" type="button" class="focusable" @click="addHelmInitPromptItem">+ Helm session init</AppButton>
        </div>
      </fieldset>
    </div>
  </div>
</template>

<style scoped>
.tool-editor { display: flex; flex-direction: column; min-height: 0; }
.tool-editor__sections { padding: 8px 22px; border-bottom: 1px solid var(--border); }
.tool-editor__body { display: flex; flex-direction: column; gap: var(--spacing-md); padding: var(--spacing-md) 22px; }
.te-error { margin: 0; padding: 6px 10px; border: 1px solid rgba(255, 82, 82, 0.5); border-radius: var(--radius-sm); color: var(--danger); background: rgba(255, 82, 82, 0.08); font-size: var(--font-size-sm); }
.te-identity { margin: 0; color: var(--text-dim); font-size: 11px; font-family: var(--font-mono); user-select: text; }
.te-env-list { display: flex; flex-direction: column; gap: var(--spacing-sm); }
.te-env-item { align-items: center; }
.te-env-item--readonly { opacity: 0.85; }
.te-env-list--managed { margin-bottom: var(--spacing-xs); }
.te-env-value-row { display: flex; align-items: center; gap: var(--spacing-sm); }
.te-env-value-row .te-input { flex: 1; }
.te-section { border: 1px solid var(--border); border-radius: 10px; background: var(--bg-primary); padding: var(--spacing-md); margin: 0; display: flex; flex-direction: column; gap: var(--spacing-sm); }
.te-hook-table { width: 100%; border-collapse: collapse; font-size: var(--font-size-sm); }
.te-hook-table th, .te-hook-table td { padding: 4px 8px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
.te-hook-table th { color: var(--text-dim); font-weight: 600; }
.te-hook-table__desc { color: var(--text-dim); }
.te-hook-table tbody tr:hover, .te-hook-table tbody tr:focus-within { background: var(--bg-hover); }
.te-section__hint { margin: 0; font-size: var(--font-size-sm); color: var(--text-dim); line-height: 1.4; }
.te-section__legend { font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-dim); padding: 0 var(--spacing-xs); user-select: none; }
.te-grid-2col { display: grid; grid-template-columns: 1fr 1fr; gap: var(--spacing-sm); }
.te-grid-3col { display: grid; grid-template-columns: 1fr 1fr auto; gap: var(--spacing-sm); align-items: center; }
.te-input--mode { width: 90px; padding: 4px 6px; font-size: 11px; background: var(--bg-primary); color: var(--text-secondary, #aaa); border: 1px solid var(--border, #444); border-radius: 4px; }
.te-field { display: flex; flex-direction: column; gap: var(--spacing-xs); }
.te-field label { font-size: var(--font-size-sm); color: var(--text-secondary); font-weight: 500; }
.te-input, .te-select { background: var(--bg-tertiary); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--spacing-sm) var(--spacing-md); color: var(--text-primary); font-size: var(--font-size-md); font-family: inherit; width: 100%; }
.te-input:focus, .te-select:focus { border-color: var(--accent); outline: none; }
.te-input--mono { font-family: var(--font-mono); font-size: var(--font-size-sm); }
.te-input--sm { font-size: 11px; padding: var(--spacing-xs) var(--spacing-sm); }
.te-section--prompts .te-prompts-list { display: flex; flex-direction: column; gap: var(--spacing-xs); min-height: 60px; padding-right: var(--spacing-xs); }
.te-prompts-actions { display: flex; gap: var(--spacing-xs); flex-wrap: wrap; }
.te-prompt-item { display: flex; flex-direction: column; gap: var(--spacing-xs); padding: var(--spacing-sm); background: var(--bg-secondary); border-radius: var(--radius-sm); }
.te-prompt-item__header { display: flex; align-items: center; gap: 6px; }
.te-prompt-item__header .te-input--sm { flex: 1; }
.sequence-list-add { width: 100%; margin-top: 4px; }
.te-api-group { display: flex; flex-direction: column; gap: 2px; }
.te-api-group__header { display: flex; align-items: center; gap: var(--spacing-xs); margin: var(--spacing-xs) 0; }
.te-api-group__title { flex: 1; font-size: var(--font-size-sm); font-weight: 600; color: var(--text-secondary); }
.te-api-tool { display: grid; grid-template-columns: 16px 160px 1fr; align-items: baseline; gap: var(--spacing-sm); padding: 2px 0; font-size: var(--font-size-sm); color: var(--text-primary); cursor: pointer; }
.te-api-tool input { width: 16px; height: 16px; align-self: center; }
.te-api-tool__name { font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.te-api-tool__desc { color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
