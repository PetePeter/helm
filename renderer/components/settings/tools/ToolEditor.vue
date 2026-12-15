<script setup lang="ts">
import AppButton from '../../common/AppButton.vue';
import { DEFAULT_CACHE_EXPIRE_MINUTES } from '../../../../src/session/prompt-staleness.js';
import { HEARTBEAT_CLOSE, HEARTBEAT_OPEN, KEEP_WARM_DEFAULT_TEXT } from '../../../../src/session/keep-warm-prompt.js';
/**
 * Tool editor — the detail pane of Settings → Tools. Edits one CLI type in
 * place and autosaves: every edit is debounced into one `save` call, after the
 * same validation the old modal ran on its Save button. A rejected edit stays
 * on screen with its error and is not written.
 */
import { ref, watch, computed, onMounted, nextTick } from 'vue';
import { toolEditorViewState as view } from './tool-editor-view-state.js';
import type { HookDenyRule } from '../../../../src/session/hooks/hook-policy.js';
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
const HELM_AUTOFILLED_ENV_NAMES: ReadonlySet<string> = new Set(HELM_AUTOFILLED_ENV_ITEMS.map((item) => item.name));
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

/** The CLI families a tool can be mapped onto; '' = not mapped. */
const PROVIDER_OPTIONS = [
  { value: '', label: 'Not mapped' },
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'copilot', label: 'Copilot' },
] as const;
export type ToolProvider = 'claude' | 'codex' | 'copilot';

export interface ToolEditorData {
  /** Which CLI family this tool speaks; absent = not mapped. */
  provider?: string;
  /** Deny rules in force per provider (read only here; edited in cli-types.yaml). */
  denyRulesByProvider?: Record<string, HookDenyRule[]>;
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
  overrunStopPercent?: number;
  /** The one cache timer: absent/null = Default, 0 = Off, N = custom minutes. */
  cacheExpireMinutes?: number | null;
  contextWindow?: number;
  contextLimits?: ContextLimits | null;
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
  overrunStopPercent?: number;
  /** null = Default (60), 0 = Off, N >= 1 = custom minutes. */
  cacheExpireMinutes: number | null;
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
  /** Writes the provider mapping at once (its own channel, not the autosave). */
  setProvider?: (toolKey: string, provider: ToolProvider | null) => Promise<boolean>;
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
const HOOK_INJECTION_GROUPS = [...new Set(HOOK_INJECTION_ROWS.map(item => item.group))]
  .map(group => ({ group, items: HOOK_INJECTION_ROWS.filter(item => item.group === group) }));
function injectionOnCount(items: ReadonlyArray<{ id: string }>): number {
  return items.filter(item => !disabledHookInjections.value.includes(item.id)).length;
}
function setHookGroup(items: ReadonlyArray<{ id: string }>, on: boolean): void {
  const ids = new Set(items.map(item => item.id));
  const rest = disabledHookInjections.value.filter(id => !ids.has(id));
  disabledHookInjections.value = on ? rest : [...rest, ...ids];
}
function setHookInjection(id: string, on: boolean): void {
  disabledHookInjections.value = on
    ? disabledHookInjections.value.filter(item => item !== id)
    : [...disabledHookInjections.value, id];
}
const overrunWatchdog = ref(false);
const overrunPercent = ref(DEFAULT_OVERRUN_PERCENT);
type CacheMode = 'default' | 'custom' | 'off';
const CACHE_MODES: ReadonlyArray<{ id: CacheMode; label: string }> = [
  { id: 'default', label: `Default (${DEFAULT_CACHE_EXPIRE_MINUTES} min)` },
  { id: 'custom', label: 'Custom' },
  { id: 'off', label: 'Off' },
];
const cacheMode = ref<CacheMode>('default');
const cacheMinutes = ref(DEFAULT_CACHE_EXPIRE_MINUTES);
const cacheOff = computed(() => cacheMode.value === 'off');
const cacheMinutesValid = computed(() => cacheMode.value !== 'custom'
  || (Number.isInteger(cacheMinutes.value) && cacheMinutes.value >= 1));
/** The minutes the timer runs for, as the effect rows quote it. */
const cacheEffectiveMinutes = computed(() => cacheMode.value === 'custom' ? cacheMinutes.value : DEFAULT_CACHE_EXPIRE_MINUTES);
function stepCacheMinutes(delta: number): void {
  cacheMinutes.value = Math.max(1, (Number(cacheMinutes.value) || 1) + delta);
}
const mouseTracking = ref(false);
const contextWindow = ref(0);
const manualContextLimits = ref(false);
const contextAmber = ref(0);
const contextRed = ref(0);
const contextLimitsValid = computed(() => !manualContextLimits.value
  || isValidContextLimits({ amber: contextAmber.value, red: contextRed.value }));
type ToolKind = 'cli' | 'api' | 'comfyui';
const KIND_LABELS: Record<ToolKind, string> = { cli: 'CLI tool', api: 'API tool', comfyui: 'ComfyUI' };
const keepWarmPrompt = ref('');
const bindingProfileId = ref('');
const submitSuffix = ref<SubmitSuffixOption>('\\r');
const helmActionClear = ref('');
const helmActionCompact = ref('');
const helmActionExport = ref('');
const helmActionStop = ref('');

// The kind is fixed at creation; an API tool has Helm run the agent loop itself.
const toolKind = ref<ToolKind>('cli');
const provider = ref('');
const providerError = ref('');
async function onProviderChange(event: Event): Promise<void> {
  const next = (event.target as HTMLSelectElement).value;
  const previous = provider.value;
  provider.value = next;
  providerError.value = '';
  const ok = await props.setProvider?.(formKey, next === '' ? null : next as ToolProvider).catch(() => false);
  if (ok === false) { provider.value = previous; providerError.value = 'Could not save the provider'; }
}
const denyRules = computed(() => props.initialData.denyRulesByProvider?.[provider.value] ?? []);
function denyRuleWhen(rule: HookDenyRule): string {
  const parts = [
    rule.onlyWhenAway ? 'only while you are away' : '',
    rule.commandPattern ? `command matches ${rule.commandPattern}` : '',
    rule.outsideSessionDir ? 'writes outside the session folder' : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'always';
}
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

type TabId = 'basics' | 'launch' | 'tools' | 'workflows' | 'input' | 'hooks' | 'cache' | 'advanced';
const TAB_LABELS: Record<TabId, string> = {
  basics: 'Basics', launch: 'Launch & resume', tools: 'Tools', workflows: 'Workflows',
  input: 'Input', hooks: 'Hooks & safety', cache: 'Context & cache', advanced: 'Advanced',
};
const TABS_BY_KIND: Record<ToolKind, TabId[]> = {
  cli: ['basics', 'launch', 'input', 'hooks', 'cache', 'advanced'],
  api: ['basics', 'tools', 'input', 'cache', 'advanced'],
  comfyui: ['basics', 'workflows', 'advanced'],
};
const tabs = computed(() => TABS_BY_KIND[toolKind.value].map(id => ({ id, label: TAB_LABELS[id] })));
/** The remembered tab when this tool has it, else Basics — without forgetting it. */
const tab = computed<TabId>(() => TABS_BY_KIND[toolKind.value].includes(view.tab as TabId) ? view.tab as TabId : 'basics');
function selectTab(id: string): void {
  view.tab = id;
}

const bodyEl = ref<HTMLElement | null>(null);
function onBodyScroll(): void {
  if (bodyEl.value) view.scroll[tab.value] = bodyEl.value.scrollTop;
}
/** Re-apply the tab's remembered offset, clamped by the browser to the new content. */
async function restoreScroll(): Promise<void> {
  const remembered = view.scroll[tab.value] ?? 0;
  await nextTick();
  if (bodyEl.value) bodyEl.value.scrollTop = remembered;
}
watch(tab, () => { void restoreScroll(); });

const isOpen = (id: string) => view.open.includes(id);
function toggleOpen(id: string): void {
  view.open = isOpen(id) ? view.open.filter(item => item !== id) : [...view.open, id];
}

function initForm(): void {
  const d = props.initialData;
  const kind: ToolKind = d.comfyUi ? 'comfyui' : d.api ? 'api' : 'cli';
  name.value = d.name ?? '';
  nameError.value = null;
  envItems.value = Array.isArray(d.env)
    ? d.env.map((item): EnvItem => ({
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
  // A ComfyUI tool has no prompt cache: with no timer stored it reads as Off.
  const timer = d.cacheExpireMinutes ?? (kind === 'comfyui' ? 0 : null);
  cacheMode.value = timer === null ? 'default' : timer === 0 ? 'off' : 'custom';
  cacheMinutes.value = timer || DEFAULT_CACHE_EXPIRE_MINUTES;
  mouseTracking.value = Boolean(d.mouseTracking);
  contextWindow.value = d.contextWindow ?? 0;
  manualContextLimits.value = Boolean(d.contextLimits);
  contextAmber.value = d.contextLimits?.amber ?? 0;
  contextRed.value = d.contextLimits?.red ?? 0;
  provider.value = d.provider ?? '';
  providerError.value = '';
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
  if (nameError.value || !contextLimitsValid.value || !cacheMinutesValid.value) return false;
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
    cacheExpireMinutes: cacheMode.value === 'off' ? 0 : cacheMode.value === 'custom' ? cacheMinutes.value : null,
    mouseTracking: mouseTracking.value,
    contextWindow: contextWindow.value || 0,
    contextLimits: manualContextLimits.value ? { amber: contextAmber.value, red: contextRed.value } : null,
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
    void restoreScroll();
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
    <PillTabs :model-value="tab" class="tool-editor__sections" :tabs="tabs" @update:model-value="selectTab" />
    <div ref="bodyEl" class="tool-editor__body" @scroll="onBodyScroll">
      <!-- Basics -->
      <template v-if="tab === 'basics'">
        <fieldset class="te-section">
          <legend class="te-section__legend">Identity</legend>
          <div class="te-grid-2col">
            <div class="te-field">
              <label for="te-name">Name</label>
              <input id="te-name" v-model="name" type="text" placeholder="e.g. Claude Code" class="focusable te-input" />
            </div>
            <div class="te-field">
              <label for="te-kind">Kind</label>
              <input id="te-kind" :value="KIND_LABELS[toolKind]" type="text" class="te-input" readonly disabled />
              <p class="te-section__hint">Chosen when the tool was created; it cannot be changed.</p>
            </div>
          </div>
          <p v-if="nameError" class="te-error">{{ nameError }}</p>
          <div class="te-grid-2col">
            <div v-if="toolKind === 'cli'" class="te-field">
              <label for="te-provider">Provider</label>
              <select id="te-provider" :value="provider" class="te-select focusable" @change="onProviderChange">
                <option v-for="option in PROVIDER_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
              </select>
              <p class="te-section__hint">Which CLI family this tool speaks. Decides hooks, injected reminders and deny rules.</p>
              <p v-if="providerError" class="te-error" role="alert">{{ providerError }}</p>
            </div>
            <div class="te-field">
              <label for="te-binding-profile">Gamepad bindings</label>
              <select id="te-binding-profile" v-model="bindingProfileId" class="focusable te-select">
                <option value="">None</option>
                <option v-for="profile in bindingProfiles ?? []" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
              </select>
              <p class="te-section__hint">Edit profiles in Bindings.</p>
            </div>
          </div>
        </fieldset>

        <fieldset v-if="toolKind === 'api'" class="te-section">
          <legend class="te-section__legend">Model</legend>
          <div class="te-grid-2col">
            <div class="te-field"><label for="te-api-url">Base URL</label><input id="te-api-url" v-model="apiBaseUrl" type="text" :placeholder="DEFAULT_API_BASE_URL" class="te-input te-input--mono focusable" /></div>
            <div class="te-field"><label for="te-api-model">Model</label><input id="te-api-model" v-model="apiModel" type="text" placeholder="e.g. minicpm" class="te-input te-input--mono focusable" /></div>
            <div class="te-field"><label for="te-api-key">API key env var</label><input id="te-api-key" v-model="apiKeyEnv" type="text" placeholder="e.g. OPENROUTER_API_KEY" class="te-input te-input--mono focusable" /></div>
          </div>
          <p class="te-section__hint">An API tool talks to an OpenAI-compatible endpoint directly. Only the key's variable name is stored; Helm reads the key from the environment at spawn.</p>
        </fieldset>

        <fieldset v-if="toolKind === 'comfyui'" class="te-section">
          <legend class="te-section__legend">Server</legend>
          <div class="te-field">
            <label for="te-comfy-endpoint">Server endpoint</label>
            <input id="te-comfy-endpoint" v-model="comfyUi.endpoint" type="url" placeholder="http://127.0.0.1:8188" class="te-input te-input--mono focusable" />
          </div>
          <div class="te-field">
            <label for="te-comfy-start">Start command</label>
            <input id="te-comfy-start" v-model="comfyUi.startCommand" type="text" placeholder="Run when a local server is down; empty = never start it" class="te-input te-input--mono focusable" />
          </div>
        </fieldset>

        <fieldset class="te-section">
          <legend class="te-section__legend">Session behaviour</legend>
          <ToggleRow v-model="messReminders" label="Nudge about unread Mess posts when the session goes quiet">
            <template #hint>Turn off for tools that are not an LLM: the nudge is prose typed into stdin.</template>
          </ToggleRow>
          <ToggleRow v-model="saveMemoriesOnClose" label="Save memories when a session is closed">
            <template #hint>Closing first asks the LLM to save key memories, then it closes itself (or after 5 minutes). Close it again to close at once.</template>
          </ToggleRow>
          <ToggleRow v-model="overrunWatchdog" label="Stop a session that overruns its own ETA">
            <template #hint>Sends the Stop action (Esc burst) and asks whether it is stuck: if so, it asks its orchestrator, else the session that created it, else you. Once per estimate.</template>
          </ToggleRow>
          <div class="te-field"><label for="te-overrun-percent">Overrun threshold (%)</label><input id="te-overrun-percent" v-model.number="overrunPercent" :disabled="!overrunWatchdog" type="number" min="1" step="5" class="te-input focusable" /></div>
        </fieldset>
      </template>

      <!-- Launch & resume (CLI) -->
      <fieldset v-if="tab === 'launch'" class="te-section">
        <legend class="te-section__legend">Commands</legend>
        <TemplateFieldInput v-model="spawnCommand" field="spawnCommand" input-id="te-spawn" label="Start" placeholder="e.g. codex --dangerously-bypass-approvals-and-sandbox" />
        <TemplateFieldInput v-model="resumeCommand" field="resumeCommand" input-id="te-resume" label="Resume" placeholder="Template for resuming sessions" />
        <TemplateFieldInput v-model="continueCommand" field="continueCommand" input-id="te-continue" label="Continue (most recent)" placeholder="Template for continuing sessions" />
        <TemplateFieldInput v-model="headlessCommand" field="headlessCommand" input-id="te-headless" label="Headless command (Auto memory recorder)" :title="HEADLESS_COMMAND_HINT" placeholder="Blank = this tool cannot be the Auto memory recording model" />
      </fieldset>

      <fieldset v-if="tab === 'launch' || (tab === 'advanced' && toolKind !== 'cli')" class="te-section">
        <legend class="te-section__legend">Environment</legend>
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
        <p class="te-section__hint">Set by Helm for every spawned session; read only.</p>
        <div class="te-env-list">
          <div v-for="(item, idx) in envItems" :key="item.id" class="te-env-item te-grid-3col">
            <input :id="`te-env-name-${idx}`" type="text" class="focusable te-input te-input--mono" placeholder="Variable name, e.g. PATH" :value="item.name" @input="item.name = ($event.target as HTMLInputElement).value" />
            <div class="te-env-value-row">
              <input :id="`te-env-value-${idx}`" type="text" class="focusable te-input te-input--mono" placeholder="Value or env ref like %AZURE_API_KEY% or ${AZURE_API_KEY}" :value="item.value" @input="item.value = ($event.target as HTMLInputElement).value" />
              <AppButton variant="danger" size="sm" type="button" class="focusable" title="Remove" @click="removeEnvItem(idx)">✕</AppButton>
            </div>
            <select :id="`te-env-mode-${idx}`" class="focusable te-input te-input--mode" :value="item.mode" @change="item.mode = ($event.target as HTMLSelectElement).value as 'replace' | 'append' | 'prepend'">
              <option value="replace">Replace</option>
              <option value="prepend">Put before</option>
              <option value="append">Put after</option>
            </select>
          </div>
        </div>
        <AppButton variant="secondary" type="button" class="focusable" @click="addEnvItem">+ Add variable</AppButton>
      </fieldset>

      <!-- Tools (API) -->
      <fieldset v-if="tab === 'tools'" class="te-section">
        <legend class="te-section__legend">Allowed tools</legend>
        <div v-for="group in apiCatalogGroups" :key="group.source" class="te-api-group">
          <div class="te-api-group__header">
            <span class="te-api-group__title">{{ group.label }} tools</span>
            <AppButton variant="secondary" size="sm" type="button" class="focusable" @click="setApiGroup(group.source, true)">All</AppButton>
            <AppButton variant="secondary" size="sm" type="button" class="focusable" @click="setApiGroup(group.source, false)">None</AppButton>
          </div>
          <label v-for="tool in group.tools" :key="tool.name" class="te-api-tool">
            <input type="checkbox" class="focusable" :checked="apiAllowed.has(tool.name)" @change="toggleApiTool(tool.name, ($event.target as HTMLInputElement).checked)" />
            <span class="te-api-tool__name">{{ tool.name }}</span>
            <span class="te-api-tool__desc">{{ tool.description }}</span>
          </label>
          <p v-if="group.tools.length === 0" class="te-section__hint">No tools available.</p>
        </div>
      </fieldset>

      <!-- Workflows (ComfyUI) -->
      <fieldset v-if="tab === 'workflows'" class="te-section">
        <legend class="te-section__legend">Workflows</legend>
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
      </fieldset>
      <p v-if="comfyError" class="te-error" role="alert">{{ comfyError }}</p>

      <!-- Input -->
      <template v-if="tab === 'input'">
        <fieldset v-if="toolKind === 'api'" class="te-section">
          <legend class="te-section__legend">Agent loop</legend>
          <div class="te-field">
            <label for="te-api-system">Extra system prompt</label>
            <textarea id="te-api-system" v-model="apiSystemPrompt" rows="3" class="te-input focusable" placeholder="Appended to Helm's built-in instructions"></textarea>
          </div>
          <div class="te-grid-2col">
            <div class="te-field"><label for="te-api-rounds">Max tool rounds</label><input id="te-api-rounds" v-model.number="apiMaxToolRounds" type="number" min="1" step="1" class="te-input focusable" /></div>
            <div class="te-field"><label for="te-api-slots">Slots</label><input id="te-api-slots" v-model.number="apiSlots" type="number" min="1" step="1" class="te-input focusable" /></div>
          </div>
          <p class="te-section__hint">Slots: model requests in flight at once (match the server's parallel slots). Subagents queue for a free slot.</p>
        </fieldset>

        <fieldset class="te-section">
          <legend class="te-section__legend">Delivery</legend>
          <div class="te-field">
            <label for="te-submit-suffix">Submit key</label>
            <select id="te-submit-suffix" v-model="submitSuffix" class="focusable te-select">
              <option v-for="option in SUBMIT_SUFFIX_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
            <p class="te-section__hint">Sent after text Helm delivers into this CLI. Enter (CR) is right for almost every CLI.</p>
          </div>
          <ToggleRow v-model="largeTextAsTempFile" label="Large messages arrive as a file path">
            <template #hint>Big session_send_text payloads are written to a temp file and the recipient gets the path.</template>
          </ToggleRow>
          <ToggleRow v-model="helmPreambleForInterSession" label="Wrap messages from other sessions in the [HELM_MSG] envelope">
            <template #hint>Off sends plain text only.</template>
          </ToggleRow>
          <ToggleRow v-model="mouseTracking" label="Let the CLI capture the mouse">
            <template #hint>Off lets you select text by dragging; on needs Shift+drag.</template>
          </ToggleRow>
        </fieldset>

        <fieldset class="te-section te-section--prompts">
          <legend class="te-section__legend">Initial prompts</legend>
          <div class="te-field">
            <label for="te-delay">Wait before sending (ms)</label>
            <input id="te-delay" v-model.number="initialPromptDelay" type="number" min="0" step="100" class="focusable te-input" />
          </div>
          <div class="te-prompts-list">
            <div v-for="(item, idx) in promptItems" :key="idx" class="te-prompt-item">
              <div class="te-prompt-item__header">
                <input type="text" class="focusable te-input te-input--sm" placeholder="Label, e.g. commit" :value="item.label" @input="item.label = ($event.target as HTMLInputElement).value" />
                <AppButton variant="danger" size="sm" type="button" class="focusable" title="Remove" @click="removePromptItem(idx)">✕</AppButton>
              </div>
              <PromptTextarea v-model="item.sequence" placeholder="Sequence, e.g. use skill(commit){Send}" :rows="2" :min-rows="2" :max-rows="10" />
            </div>
            <p v-if="promptItems.length === 0" class="te-section__hint">None. Hooked CLIs get Helm's start context from the "Session instructions" injection instead.</p>
          </div>
          <div class="te-prompts-actions">
            <AppButton variant="secondary" type="button" class="focusable sequence-list-add" @click="addPromptItem">+ Add prompt</AppButton>
            <AppButton variant="secondary" type="button" class="focusable" @click="addHelmInitPromptItem">+ Helm session init</AppButton>
          </div>
        </fieldset>

        <fieldset class="te-section">
          <legend class="te-section__legend">Helm actions</legend>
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
      </template>

      <!-- Hooks & safety (CLI) -->
      <template v-if="tab === 'hooks'">
        <fieldset class="te-section">
          <legend class="te-section__legend">Context Helm adds through hooks ({{ HOOK_INJECTION_ROWS.length }})</legend>
          <table class="te-hook-table">
            <tbody>
              <template v-for="g in HOOK_INJECTION_GROUPS" :key="g.group">
                <tr class="te-hook-table__group">
                  <td>
                    <button type="button" class="te-disclosure focusable" :aria-expanded="isOpen(`hooks:${g.group}`)" @click="toggleOpen(`hooks:${g.group}`)">
                      <span class="te-disclosure__caret" :class="{ 'te-disclosure__caret--open': isOpen(`hooks:${g.group}`) }">▸</span>{{ g.group }}
                    </button>
                  </td>
                  <td class="te-hook-table__count">{{ injectionOnCount(g.items) }} of {{ g.items.length }}</td>
                  <td class="te-hook-table__desc">{{ g.items.map(item => item.label).join(', ') }}</td>
                  <td>
                    <input type="checkbox" class="focusable" :aria-label="`${g.group} injections`" :checked="injectionOnCount(g.items) > 0" @change="setHookGroup(g.items, ($event.target as HTMLInputElement).checked)" />
                  </td>
                </tr>
                <template v-if="isOpen(`hooks:${g.group}`)">
                  <tr v-for="item in g.items" :key="item.id">
                    <td class="te-hook-table__item">{{ item.label }}</td>
                    <td></td>
                    <td class="te-hook-table__desc">{{ item.description }}</td>
                    <td>
                      <input type="checkbox" class="focusable" :aria-label="item.label" :checked="!disabledHookInjections.includes(item.id)" @change="setHookInjection(item.id, ($event.target as HTMLInputElement).checked)" />
                    </td>
                  </tr>
                </template>
              </template>
            </tbody>
          </table>
          <p class="te-section__hint">Wording is edited in CLI integrations.</p>
        </fieldset>

        <fieldset class="te-section te-deny">
          <legend class="te-section__legend">Deny rules · read only</legend>
          <p v-if="!provider" class="te-section__hint">This tool is not mapped to a provider, so no deny rules apply.</p>
          <p v-else-if="denyRules.length === 0" class="te-section__hint">No deny rules for this provider.</p>
          <table v-else class="te-hook-table">
            <thead><tr><th>Applies to</th><th>When</th><th>Message the model receives</th></tr></thead>
            <tbody>
              <tr v-for="(rule, idx) in denyRules" :key="idx">
                <td><span v-for="t in rule.tools" :key="t" class="te-chip">{{ t }}</span></td>
                <td>{{ denyRuleWhen(rule) }}</td>
                <td class="te-hook-table__desc">{{ rule.reason }}</td>
              </tr>
            </tbody>
          </table>
          <p class="te-section__hint">A rule blocks a tool call before it runs; the message is fed back to the model. Rules fail open: a broken rule is skipped, it never blocks a session. Edit cli-types.yaml (hooks.denyRules) to change them.</p>
        </fieldset>
      </template>

      <!-- Context & cache -->
      <template v-if="tab === 'cache'">
        <fieldset class="te-section">
          <legend class="te-section__legend">Prompt cache</legend>
          <div class="te-seg" role="radiogroup" aria-label="Prompt cache">
            <button
              v-for="m in CACHE_MODES" :key="m.id" type="button" role="radio"
              class="te-seg__opt focusable" :class="{ 'te-seg__opt--active': cacheMode === m.id }"
              :aria-checked="cacheMode === m.id" @click="cacheMode = m.id"
            >{{ m.label }}</button>
          </div>
          <p class="te-section__hint">
            <template v-if="cacheMode === 'default'">The prompt cache is treated as expiring {{ DEFAULT_CACHE_EXPIRE_MINUTES }} minutes after the last prompt. Choose Custom to change the minutes.</template>
            <template v-else-if="cacheMode === 'custom'">Set how many minutes after the last prompt the cache counts as expired.</template>
            <template v-else>No prompt cache (a local model, or you do not want it managed). This tool never goes stale: no fade, no freeze, no keep-warm.</template>
          </p>
          <div v-if="cacheMode === 'custom'" class="te-field">
            <label for="te-cache-minutes">Expires after (minutes)</label>
            <div class="te-stepper">
              <AppButton variant="secondary" size="sm" type="button" class="focusable" aria-label="One minute less" @click="stepCacheMinutes(-1)">-</AppButton>
              <input id="te-cache-minutes" v-model.number="cacheMinutes" type="number" min="1" step="1" class="te-input focusable" />
              <AppButton variant="secondary" size="sm" type="button" class="focusable" aria-label="One minute more" @click="stepCacheMinutes(1)">+</AppButton>
            </div>
            <p class="te-section__hint">Counted from the last prompt. The minimum is 1: choose Off for no timer.</p>
          </div>
          <p v-if="!cacheMinutesValid" class="te-error" role="alert">The minimum is 1 minute. Choose Off for no timer.</p>
          <ul class="te-cache-effects">
            <template v-if="cacheOff">
              <li>Row fade off</li><li>Auto-freeze off</li><li>Keep cache warm off</li>
            </template>
            <template v-else>
              <li>Row fades over {{ cacheEffectiveMinutes }} min</li>
              <li>Auto-freeze at {{ cacheEffectiveMinutes }} min</li>
              <li>Keep cache warm pings about 10 s before {{ cacheEffectiveMinutes }} min</li>
            </template>
          </ul>
        </fieldset>
        <fieldset class="te-section">
          <legend class="te-section__legend">Context</legend>
          <div class="te-field">
            <label for="te-context-window">Context window (tokens)</label>
            <input id="te-context-window" v-model.number="contextWindow" type="number" min="0" step="1000" placeholder="auto" class="te-input focusable" />
            <p class="te-section__hint">Claude, Codex and Copilot report their window themselves; set it for a 1M-token model or a CLI that does not report one.</p>
          </div>
          <ToggleRow v-model="manualContextLimits" label="Manual context warnings" />
          <div v-if="manualContextLimits" class="te-grid-2col">
            <div class="te-field"><label for="te-context-amber">Amber above (tokens)</label><input id="te-context-amber" v-model.number="contextAmber" type="number" min="1" step="1000" class="te-input focusable" /></div>
            <div class="te-field"><label for="te-context-red">Red above (tokens)</label><input id="te-context-red" v-model.number="contextRed" type="number" min="1" step="1000" class="te-input focusable" /></div>
          </div>
          <p v-if="!contextLimitsValid" class="te-error" role="alert">Red must be above amber, both above 0.</p>
          <p class="te-section__hint">The session row's context graph turns amber, then red. Unticked: 75% and 90% of the context window.</p>
        </fieldset>
        <fieldset class="te-section">
          <legend class="te-section__legend">Keep-warm ping text</legend>
          <input id="te-keep-warm" v-model="keepWarmPrompt" :disabled="cacheOff" type="text" :placeholder="KEEP_WARM_DEFAULT_TEXT" class="te-input focusable" aria-label="Keep-warm ping text" />
          <p class="te-section__hint">What a Keep cache warm ping says, in sequence syntax. Blank uses the default shown. Helm sends it as <code>{{ HEARTBEAT_OPEN }} your text{{ HEARTBEAT_CLOSE }}</code>, so Quick Compact always strips it.</p>
        </fieldset>
      </template>

      <!-- Advanced -->
      <template v-if="tab === 'advanced'">
        <fieldset v-if="toolKind === 'cli'" class="te-section">
          <legend class="te-section__legend">Rarely changed</legend>
          <TemplateFieldInput v-model="renameCommand" field="renameCommand" input-id="te-rename" label="Rename command" placeholder="Template for renaming sessions" />
          <p class="te-section__hint">Typed into the session after spawn so the CLI's own picker shows a Helm name. A CLI that resumes by thread id only uses it as a label.</p>
        </fieldset>
        <fieldset class="te-section">
          <legend class="te-section__legend">Identity</legend>
          <p class="te-identity">id: {{ toolKey }}</p>
          <p class="te-section__hint">Never changes; sessions remember it, not the name. The kind ({{ KIND_LABELS[toolKind] }}) is fixed too.</p>
        </fieldset>
      </template>
    </div>
  </div>
</template>

<style scoped>
.tool-editor { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.tool-editor__sections { padding: 8px 22px; border-bottom: 1px solid var(--border); }
.tool-editor__body { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: var(--spacing-md); padding: var(--spacing-md) 22px; }
.te-disclosure { display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; color: var(--text-primary); font: inherit; font-weight: 600; cursor: pointer; }
.te-disclosure:focus { outline: none; box-shadow: var(--focus-ring); }
.te-disclosure__caret { display: inline-block; color: var(--text-dim); transition: transform 0.12s; }
.te-disclosure__caret--open { transform: rotate(90deg); }
.te-hook-table__count { color: var(--text-secondary); white-space: nowrap; }
.te-hook-table__item { padding-left: 28px !important; }
.te-seg { display: inline-flex; gap: 4px; padding: 2px; border: 1px solid var(--border); border-radius: 999px; }
.te-seg__opt {
  padding: 5px 11px; border: 0; border-radius: 999px; background: transparent;
  color: var(--text-secondary); font: inherit; font-size: var(--font-size-sm); cursor: pointer;
}
.te-seg__opt:hover { background: var(--bg-hover); }
.te-seg__opt--active, .te-seg__opt--active:hover { background: var(--accent-tint); color: var(--accent); }
.te-seg__opt:focus { outline: none; box-shadow: var(--focus-ring); }
.te-stepper { display: flex; gap: 6px; align-items: center; }
.te-stepper .te-input { width: 90px; text-align: center; }
.te-cache-effects { margin: 6px 0 0; padding-left: 18px; color: var(--text-secondary); font-size: var(--font-size-sm); }
.te-chip { display: inline-block; margin: 0 4px 2px 0; padding: 1px 8px; border: 1px solid var(--border); border-radius: 999px; font-family: var(--font-mono); font-size: 11px; color: var(--text-secondary); }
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
