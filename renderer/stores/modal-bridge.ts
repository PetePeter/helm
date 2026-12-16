/**
 * Modal bridge — reactive state shared between legacy show*() callers and Vue modal components.
 *
 * Legacy modules set bridge state instead of manipulating DOM.
 * App.vue binds to bridge state in its template.
 * Vue modal components push/pop useModalStack() when visibility changes.
 *
 * Callbacks are stored separately from reactive state to avoid Vue proxy overhead.
 */

import { reactive } from 'vue';
import { ADHOC } from '../components/settings/tools/role-form.js';
import type { HookDenyRule } from '../../src/session/hooks/hook-policy.js';
import { isValidContextLimits, type ContextLimits } from '../../src/session/context-limits.js';
import { getTerminalManager } from '../runtime/terminal-provider.js';
import { useEscProtection } from '../composables/useEscProtection.js';

// ============================================================================
// Close Confirm
// ============================================================================

export const closeConfirm = reactive({
  visible: false,
  sessionId: '',
  sessionName: '',
  /** Sessions about to be closed together (folder mode only). */
  count: 0,
  mode: 'session' as 'session' | 'app' | 'folder',
});

let _closeConfirmOnConfirm: ((sessionId: string) => void) | null = null;
export function setCloseConfirmCallback(cb: ((sessionId: string) => void) | null): void { _closeConfirmOnConfirm = cb; }
export function getCloseConfirmCallback(): ((sessionId: string) => void) | null { return _closeConfirmOnConfirm; }

export function showAppCloseConfirm(onConfirm: () => void, onCancel?: () => void): void {
  closeConfirm.visible = true;
  closeConfirm.sessionId = '';
  closeConfirm.sessionName = 'Helm';
  closeConfirm.mode = 'app';
  setCloseConfirmCallback(() => onConfirm());
  _closeConfirmOnCancel = onCancel ?? null;
}

/**
 * Confirm closing every session in a directory (project/folder) group.
 *
 * Runtime groups have their own 3-way dialog; a directory group has no entity
 * to keep, so this is a plain yes/no — but it must exist, because the header's
 * ✕ otherwise kills every session in the folder on a single click.
 */
export function showFolderCloseConfirm(folderName: string, count: number, onConfirm: () => void, onCancel?: () => void): void {
  closeConfirm.visible = true;
  closeConfirm.sessionId = '';
  closeConfirm.sessionName = folderName;
  closeConfirm.count = count;
  closeConfirm.mode = 'folder';
  setCloseConfirmCallback(() => onConfirm());
  _closeConfirmOnCancel = onCancel ?? null;
}

let _closeConfirmOnCancel: (() => void) | null = null;
export function setCloseConfirmCancelCallback(cb: (() => void) | null): void { _closeConfirmOnCancel = cb; }
export function getCloseConfirmCancelCallback(): (() => void) | null { return _closeConfirmOnCancel; }

// ============================================================================
// Context Menu
// ============================================================================

export const contextMenu = reactive({
  visible: false,
  selectedText: '',
  hasSelection: false,
  sourceSessionId: '',
  position: null as { x: number; y: number } | null,
  /** 'session' = row kebab, 'terminal' = terminal right-click, 'chat' = chat right-click. */
  mode: 'terminal' as 'terminal' | 'session' | 'chat',
});

let _chatContextMenuPaste: ((text: string) => void) | null = null;

export function showContextMenu(
  sessionId: string,
  preCapturedText?: string, preCapturedHasSelection?: boolean,
  position?: { x: number; y: number },
): void {
  _chatContextMenuPaste = null;
  let selectedText: string;
  let hasSelection: boolean;
  if (preCapturedText !== undefined && preCapturedHasSelection !== undefined) {
    selectedText = preCapturedText;
    hasSelection = preCapturedHasSelection;
  } else {
    const tm = getTerminalManager();
    const view = tm?.getActiveView() ?? null;
    selectedText = view?.getSelection() ?? '';
    hasSelection = view?.hasSelection() ?? false;
  }
  contextMenu.visible = true;
  contextMenu.mode = 'terminal';
  contextMenu.selectedText = selectedText;
  contextMenu.hasSelection = hasSelection;
  contextMenu.sourceSessionId = sessionId;
  contextMenu.position = position ?? null;
}

/** The session row's kebab (⋮): the same menu, with the session's own actions. */
export function showSessionMenu(sessionId: string, position?: { x: number; y: number }): void {
  _chatContextMenuPaste = null;
  contextMenu.visible = true;
  contextMenu.mode = 'session';
  contextMenu.selectedText = '';
  contextMenu.hasSelection = false;
  contextMenu.sourceSessionId = sessionId;
  contextMenu.position = position ?? null;
}

/** Open the shared menu for ChatPane text, routing Paste back to its composer. */
export function showChatContextMenu(
  sessionId: string,
  selectedText: string,
  position: { x: number; y: number },
  onPaste: (text: string) => void,
): void {
  contextMenu.visible = true;
  contextMenu.mode = 'chat';
  contextMenu.selectedText = selectedText;
  contextMenu.hasSelection = selectedText.length > 0;
  contextMenu.sourceSessionId = sessionId;
  contextMenu.position = position;
  _chatContextMenuPaste = onPaste;
}

/** Consume the chat paste target before awaiting clipboard access. */
export function takeChatContextMenuPasteHandler(): ((text: string) => void) | null {
  const callback = _chatContextMenuPaste;
  _chatContextMenuPaste = null;
  return callback;
}

/** Paste action helper for callers that already have clipboard text. */
export function pasteChatContextMenuText(text: string): void {
  takeChatContextMenuPasteHandler()?.(text);
}

export function hideContextMenu(): void {
  contextMenu.visible = false;
  _chatContextMenuPaste = null;
}

// ============================================================================
// Plan Delete Confirm
// ============================================================================

export const planDeleteConfirm = reactive({
  visible: false,
  planTitle: '',
  itemKind: 'plan item',
  title: 'Delete Plan Item',
  message: '',
  confirmLabel: 'Delete',
});

let _planDeleteOnConfirm: (() => void) | null = null;
export function setPlanDeleteCallback(cb: (() => void) | null): void { _planDeleteOnConfirm = cb; }
export function getPlanDeleteCallback(): (() => void) | null { return _planDeleteOnConfirm; }

export function showPlanDeleteConfirm(
  planTitle: string,
  onConfirm: () => void,
  options: Partial<{ itemKind: string; title: string; message: string; confirmLabel: string }> = {},
): void {
  planDeleteConfirm.visible = true;
  planDeleteConfirm.planTitle = planTitle;
  planDeleteConfirm.itemKind = options.itemKind ?? 'plan item';
  planDeleteConfirm.title = options.title ?? 'Delete Plan Item';
  planDeleteConfirm.message = options.message ?? '';
  planDeleteConfirm.confirmLabel = options.confirmLabel ?? 'Delete';
  setPlanDeleteCallback(onConfirm);
}

export function hidePlanDeleteConfirm(): void {
  planDeleteConfirm.visible = false;
  planDeleteConfirm.planTitle = '';
  planDeleteConfirm.itemKind = 'plan item';
  planDeleteConfirm.title = 'Delete Plan Item';
  planDeleteConfirm.message = '';
  planDeleteConfirm.confirmLabel = 'Delete';
  setPlanDeleteCallback(null);
}

// ============================================================================
// Bulk Cleanup Confirm (done plans / empty sequences / unreferenced contexts)
// ============================================================================

export const bulkCleanup = reactive({
  visible: false,
  title: '',
  dirName: '',
  lines: [] as { count: number; noun: string }[],
});

let _bulkCleanupOnConfirm: (() => void) | null = null;
export function setBulkCleanupCallback(cb: (() => void) | null): void { _bulkCleanupOnConfirm = cb; }
export function getBulkCleanupCallback(): (() => void) | null { return _bulkCleanupOnConfirm; }


// ============================================================================
// Quick Spawn
// ============================================================================

export const quickSpawn = reactive({
  visible: false,
  preselectedCliType: undefined as string | undefined,
  machineAware: false,
});

let _quickSpawnOnSelect: ((cliType: string, machineId?: string) => void) | null = null;
export function setQuickSpawnCallback(cb: ((cliType: string, machineId?: string) => void) | null): void { _quickSpawnOnSelect = cb; }
export function getQuickSpawnCallback(): ((cliType: string, machineId?: string) => void) | null { return _quickSpawnOnSelect; }
export function openQuickSpawn(
  onSelect: (cliType: string, machineId?: string) => void,
  preselectedCliType?: string,
  machineAware = false,
): void {
  quickSpawn.visible = true;
  quickSpawn.preselectedCliType = preselectedCliType;
  quickSpawn.machineAware = machineAware;
  setQuickSpawnCallback(onSelect);
}
export function closeQuickSpawn(): void {
  quickSpawn.visible = false;
  quickSpawn.preselectedCliType = undefined;
  quickSpawn.machineAware = false;
  setQuickSpawnCallback(null);
}

// ============================================================================
// Dir Picker
// ============================================================================

type DirPickerItem = { name: string; path: string; projectId?: string; projectName?: string };

export const dirPicker = reactive({
  visible: false,
  cliType: '',
  items: [] as DirPickerItem[],
  preselectedPath: undefined as string | undefined,
  /** '' = this PC; otherwise the fleet peer id the spawn goes to. */
  machineId: '',
  loading: false,
  error: '',
  requestId: 0,
  /** The New session role choice. Kept across close, so "Choose another tool" carries it to the next picker. */
  roleId: ADHOC,
});
export function openDirPicker(
  cliType: string,
  items: DirPickerItem[],
  preselectedPath?: string,
  machineId = '',
): number {
  dirPicker.requestId++;
  dirPicker.visible = true;
  dirPicker.cliType = cliType;
  dirPicker.items = [...items];
  dirPicker.preselectedPath = preselectedPath;
  dirPicker.machineId = machineId;
  dirPicker.loading = false;
  dirPicker.error = '';
  return dirPicker.requestId;
}
export function closeDirPicker(): void {
  dirPicker.requestId++;
  dirPicker.visible = false;
  dirPicker.cliType = '';
  dirPicker.items = [];
  dirPicker.preselectedPath = undefined;
  dirPicker.machineId = '';
  dirPicker.loading = false;
  dirPicker.error = '';
  // A finished or cancelled New session starts the next one as Ad hoc. "Choose another tool" only hides
  // the picker (no close), so its role carries over.
  dirPicker.roleId = ADHOC;
}

// ============================================================================
// Form Modal
// ============================================================================

export const formModal = reactive({
  visible: false,
  title: '',
  fields: [] as Array<{
    key: string;
    label: string;
    defaultValue?: string;
    placeholder?: string;
    type?: 'text' | 'select' | 'textarea' | 'multiline' | 'checkbox';
    options?: Array<{ label: string; value: string }>;
    browse?: boolean;
    showLabels?: boolean;
  }>,
});

let _formModalResolve: ((values: Record<string, string> | null) => void) | null = null;
export function setFormModalResolve(cb: ((values: Record<string, string> | null) => void) | null): void { _formModalResolve = cb; }
export function getFormModalResolve(): ((values: Record<string, string> | null) => void) | null { return _formModalResolve; }

// ============================================================================
// Tool Editor
// ============================================================================

export interface ToolEditorEnvEntry {
  name: string;
  value: string;
  mode?: 'replace' | 'append' | 'prepend';
}

/** An API tool block as the editor round-trips it (mirrors ApiToolConfig in the main process). */
export interface ToolEditorApiConfig {
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  allowedTools: string[];
  systemPrompt?: string;
  maxToolRounds?: number;
  temperature?: number;
  /** Concurrent model requests (server slots) for this API tool; subagents queue for them. */
  slots?: number;
}

export interface ToolEditorComfyUiConfig {
  endpoint: string;
  startCommand?: string;
  profiles: Array<{
    id: string;
    name: string;
    kind: 'image' | 'video';
    workflow: Record<string, unknown>;
    mappings: Record<string, { nodeId: string; input: string }>;
    defaults?: Record<string, string | number>;
    outputNodeIds: string[];
  }>;
}

export interface ToolEditorBridgeData {
  /** Which CLI family this tool speaks; absent = not mapped. Saved on its own channel. */
  provider?: string;
  /** Deny rules in force per provider, shown read only. */
  denyRulesByProvider?: Record<string, HookDenyRule[]>;
  /** Present = API tool; null/absent = a CLI spawned in a PTY. */
  api?: ToolEditorApiConfig | null;
  comfyUi?: ToolEditorComfyUiConfig | null;
  name: string;
  env: Array<ToolEditorEnvEntry>;
  initialPromptDelay: number;
  spawnCommand: string;
  resumeCommand: string;
  continueCommand: string;
  /** Blank = the built-in command of the tool's CLI family, if any. */
  headlessCommand?: string;
  renameCommand: string;
  helmPreambleForInterSession?: boolean;
  largeTextAsTempFile: boolean;
  messReminders?: boolean;
  saveMemoriesOnClose?: boolean;
  disabledHookInjections?: string[];
  overrunStopPercent?: number;
  /** The one cache timer: null = Default, 0 = Off, N = custom minutes. */
  cacheExpireMinutes?: number | null;
  contextWindow?: number;
  contextLimits?: ContextLimits | null;
  /** Keep-warm ping text; blank = the default. */
  keepWarmPrompt?: string;
  mouseTracking?: boolean;
  bindingProfileId?: string;
  submitSuffix: string;
  helmActions: { clear: string; compact: string; export: string; stop: string };
  initialPrompt: Array<{ label: string; sequence: string }>;
}


/**
 * Normalise the editor's API block for saving: trimmed strings, blank optionals
 * dropped, ticks de-duplicated, a non-positive round cap omitted (loader default).
 * null means "this is a CLI type" and clears any stored block.
 */
export function buildApiToolPayload(api: unknown): ToolEditorApiConfig | null {
  if (!api || typeof api !== 'object') return null;
  const raw = api as Record<string, unknown>;
  const text = (key: string) => (typeof raw[key] === 'string' ? (raw[key] as string).trim() : '');
  const allowed = Array.isArray(raw.allowedTools)
    ? [...new Set(raw.allowedTools.filter((name): name is string => typeof name === 'string' && name.trim() !== ''))]
    : [];
  const rounds = Math.floor(Number(raw.maxToolRounds));
  const slots = Math.floor(Number(raw.slots));
  const temperature = typeof raw.temperature === 'number' && Number.isFinite(raw.temperature) && raw.temperature >= 0
    ? raw.temperature
    : undefined;
  return {
    baseUrl: text('baseUrl'),
    model: text('model'),
    ...(text('apiKeyEnv') ? { apiKeyEnv: text('apiKeyEnv') } : {}),
    allowedTools: allowed,
    ...(text('systemPrompt') ? { systemPrompt: text('systemPrompt') } : {}),
    ...(rounds > 0 ? { maxToolRounds: rounds } : {}),
    ...(slots > 0 ? { slots } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

/** The editor's cache timer as a save option: a whole number >= 0, else Default (null). */
function cacheTimerOption(value: unknown): number | null {
  const minutes = typeof value === 'number' ? value : NaN;
  return Number.isInteger(minutes) && minutes >= 0 ? minutes : null;
}

export function buildToolEditorOptions(values: Record<string, any>): {
  api?: ToolEditorApiConfig | null;
  comfyUi?: ToolEditorComfyUiConfig | null;
  env?: ToolEditorEnvEntry[];
  renameCommand?: string;
  spawnCommand?: string;
  resumeCommand?: string;
  continueCommand?: string;
  headlessCommand?: string;
  helmPreambleForInterSession?: boolean;
  largeTextAsTempFile?: boolean;
  messReminders?: boolean;
  saveMemoriesOnClose?: boolean;
  disabledHookInjections?: string[];
  overrunStopPercent?: number;
  cacheExpireMinutes?: number | null;
  contextWindow?: number;
  contextLimits?: ContextLimits | null;
  keepWarmPrompt?: string;
  mouseTracking?: boolean;
  bindingProfileId?: string;
  submitSuffix?: string;
  helmActions?: { clear?: string; compact?: string; export?: string; stop?: string };
} {
  const fields = ['renameCommand', 'spawnCommand', 'resumeCommand', 'continueCommand', 'headlessCommand'] as const;
  const options: Record<string, string> = {};
  for (const field of fields) {
    options[field] = typeof values[field] === 'string' ? values[field].trim() : '';
  }
  const ha = values.helmActions ?? {};
  const helmActions = {
    clear: typeof ha.clear === 'string' ? ha.clear.trim() : '',
    compact: typeof ha.compact === 'string' ? ha.compact.trim() : '',
    export: typeof ha.export === 'string' ? ha.export.trim() : '',
    stop: typeof ha.stop === 'string' ? ha.stop.trim() : '',
  };
  const env = Array.isArray(values.env)
    ? values.env
        .map((item: any) => ({
          name: typeof item?.name === 'string' ? item.name.trim() : '',
          value: typeof item?.value === 'string' ? item.value : '',
          ...(item.mode === 'append' || item.mode === 'prepend' ? { mode: item.mode } : {}),
        }))
        .filter((item: ToolEditorEnvEntry) => item.name.length > 0)
    : [];
  return {
    ...options,
    env,
    helmPreambleForInterSession: values.helmPreambleForInterSession !== false,
    largeTextAsTempFile: Boolean(values.largeTextAsTempFile),
    messReminders: values.messReminders !== false,
    saveMemoriesOnClose: values.saveMemoriesOnClose !== false,
    disabledHookInjections: values.disabledHookInjections ?? [],
    overrunStopPercent: Number(values.overrunStopPercent) > 0 ? Number(values.overrunStopPercent) : 0,
    // Always stated: null = Default (clears the key), 0 = Off, N = custom minutes.
    cacheExpireMinutes: cacheTimerOption(values.cacheExpireMinutes),
    mouseTracking: Boolean(values.mouseTracking),
    contextWindow: Number(values.contextWindow) > 0 ? Number(values.contextWindow) : 0,
    contextLimits: isValidContextLimits(values.contextLimits) ? { amber: values.contextLimits.amber, red: values.contextLimits.red } : null,
    keepWarmPrompt: typeof values.keepWarmPrompt === 'string' ? values.keepWarmPrompt.trim() : '',
    bindingProfileId: typeof values.bindingProfileId === 'string' ? values.bindingProfileId : '',
    submitSuffix: typeof values.submitSuffix === 'string' ? values.submitSuffix : '\\r',
    helmActions,
    api: buildApiToolPayload(values.api),
    comfyUi: values.comfyUi && typeof values.comfyUi === 'object' ? structuredClone(values.comfyUi) : null,
  };
}

// ============================================================================
// Runtime Group Name (create / rename)
// ============================================================================

export const runtimeGroupName = reactive({
  visible: false,
  mode: 'create' as 'create' | 'rename',
  /** Prefilled name (rename mode). */
  initialName: '',
  /** Current colour; set ⇒ the rename box shows the colour picker. */
  initialColor: undefined as string | undefined,
});

type RuntimeGroupNameSubmit = (name: string, color?: string) => void;

/** Called with the entered name (and picked colour, in rename mode) when the user confirms. */
let _runtimeGroupNameOnSubmit: RuntimeGroupNameSubmit | null = null;
export function getRuntimeGroupNameCallback(): RuntimeGroupNameSubmit | null { return _runtimeGroupNameOnSubmit; }

export function openRuntimeGroupNameModal(
  mode: 'create' | 'rename',
  onSubmit: RuntimeGroupNameSubmit,
  initialName = '',
  initialColor?: string,
): void {
  runtimeGroupName.visible = true;
  runtimeGroupName.mode = mode;
  runtimeGroupName.initialName = initialName;
  runtimeGroupName.initialColor = initialColor;
  _runtimeGroupNameOnSubmit = onSubmit;
}

export function closeRuntimeGroupNameModal(): void {
  runtimeGroupName.visible = false;
  runtimeGroupName.initialName = '';
  _runtimeGroupNameOnSubmit = null;
}

// ============================================================================
// Runtime Group Move Submenu (context-menu "Move to group ▸")
// ============================================================================

export const runtimeGroupMove = reactive({
  visible: false,
  /** Session being moved. */
  sessionId: '',
  /** Runtime group id the session is currently in (for the ✓ marker), or ''. */
  currentGroupId: '',
  /** Groups to list: { id, name }. */
  groups: [] as Array<{ id: string; name: string }>,
});

export function openRuntimeGroupMoveSubmenu(
  sessionId: string,
  currentGroupId: string | null,
  groups: Array<{ id: string; name: string }>,
): void {
  runtimeGroupMove.visible = true;
  runtimeGroupMove.sessionId = sessionId;
  runtimeGroupMove.currentGroupId = currentGroupId ?? '';
  runtimeGroupMove.groups = [...groups];
}

export function closeRuntimeGroupMoveSubmenu(): void {
  runtimeGroupMove.visible = false;
  runtimeGroupMove.sessionId = '';
  runtimeGroupMove.currentGroupId = '';
  runtimeGroupMove.groups = [];
}

// ============================================================================
// Runtime Group Close (3-way dialog)
// ============================================================================

export const runtimeGroupClose = reactive({
  visible: false,
  groupId: '',
  groupName: '',
  memberCount: 0,
});

/** mode is 'keep' (dissolve, keep sessions) or 'closeAll' (close sessions too). */
let _runtimeGroupCloseOnConfirm: ((mode: 'keep' | 'closeAll') => void) | null = null;
export function getRuntimeGroupCloseCallback(): ((mode: 'keep' | 'closeAll') => void) | null { return _runtimeGroupCloseOnConfirm; }

export function openRuntimeGroupCloseModal(
  groupId: string,
  groupName: string,
  memberCount: number,
  onConfirm: (mode: 'keep' | 'closeAll') => void,
): void {
  runtimeGroupClose.visible = true;
  runtimeGroupClose.groupId = groupId;
  runtimeGroupClose.groupName = groupName;
  runtimeGroupClose.memberCount = memberCount;
  _runtimeGroupCloseOnConfirm = onConfirm;
}

export function closeRuntimeGroupCloseModal(): void {
  runtimeGroupClose.visible = false;
  runtimeGroupClose.groupId = '';
  runtimeGroupClose.groupName = '';
  runtimeGroupClose.memberCount = 0;
  _runtimeGroupCloseOnConfirm = null;
}

// ============================================================================
// Guard helper — check if ANY bridge modal is visible (for race condition guard)
// ============================================================================

export function isAnyBridgeModalVisible(): boolean {
  const escProtection = useEscProtection();

  return closeConfirm.visible || contextMenu.visible || planDeleteConfirm.visible ||
    bulkCleanup.visible || quickSpawn.visible || dirPicker.visible ||
    formModal.visible ||
    runtimeGroupName.visible || runtimeGroupClose.visible ||
    runtimeGroupMove.visible || escProtection.isProtecting.value;
}

