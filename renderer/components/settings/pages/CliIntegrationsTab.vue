<script setup lang="ts">
/**
 * CliIntegrationsTab.vue — Settings → 🪝 CLI Integrations (G1).
 *
 * One row per canonical PROVIDER (Claude Code / Codex / Copilot — always the
 * same three, independent of the user's CLI types): install state read off
 * the CLI's own config file on disk (never a stored flag), Install / Update /
 * Remove buttons, and the hook registration code a fresh install would write
 * — built in the main process by the same builders the installer uses, shown
 * ready to copy for hand registration on machines Helm shouldn't touch.
 * G1 is plumbing — installing changes nothing visible except that hook
 * events start arriving in the log.
 *
 * "Python not found" is a first-class state, not an error toast: the installer
 * refuses rather than writing a hook config that points at an interpreter
 * that isn't there.
 *
 * A second Claude/Codex account runs under its own CLAUDE_CONFIG_DIR /
 * CODEX_HOME and reads hooks from THAT folder, so the "Login folders" section
 * lists each such folder (with the CLI types sharing it) and installs there.
 *
 * The Tool mapping section is where the user's own CLI types are mapped onto
 * a provider (auto-migrated on load, correctable here) — that mapping is what
 * hook capability resolves against.
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import AppButton from '../../common/AppButton.vue';
import { configClient, toolsClient } from '../../../ipc/clients.js';
import { useActiveProfileRole } from '../../../composables/useActiveProfileRole.js';
import { useHookLoginFolders } from '../../../composables/useHookLoginFolders.js';
import AdminOnlyHint from '../primitives/AdminOnlyHint.vue';
import SectionHeader from '../primitives/SectionHeader.vue';
import {
  DEFAULT_REMINDER_MODES,
  REMINDER_IDS,
  type ReminderDeliveryMode,
  type ReminderId,
} from '../../../../src/session/reminder-delivery.js';
import {
  HOOK_INJECTION_DEFINITIONS,
  type HookInjectionId,
  type HookInjectionOverrides,
} from '../../../../src/session/hooks/hook-injections.js';

type HookStatus = 'installed' | 'outdated' | 'not-installed' | 'interpreter-missing';

interface HookIntegrationItem {
  /** The canonical provider — install/uninstall key on this, not on CLI types. */
  provider: string;
  label: string;
  status: HookStatus;
  /** G9: false = this CLI can never take injected reminders (Copilot). */
  canInject?: boolean;
  /** The CLI's user-level config file and the hook block to merge into it. */
  configPath?: string;
  snippet?: string;
}

/** One settings row per standing reminder (docs/cli-hooks.md, G9). */
const REMINDER_META: Record<ReminderId, { label: string; detail: string }> = {
  helmMsgRules: {
    label: 'Inter-session rules',
    detail: 'The [HELM_MSG_RULES] block on messages from other sessions',
  },
  remoteChatInstruction: {
    label: 'Remote chat reply instruction',
    detail: 'The reply instruction for a phone message while the user is away',
  },
};

const MODE_TEXT: Record<ReminderDeliveryMode, string> = {
  hook: 'Hook (out-of-band)',
  pty: 'Prepend (prompt text)',
  off: 'Off',
};

const items = ref<HookIntegrationItem[]>([]);
const { isAdmin } = useActiveProfileRole();
const loginFolders = useHookLoginFolders();
const loading = ref(true);
const busyId = ref<string | null>(null);
const errorText = ref('');
/** Set only in a sandbox build: hooks come from the real install and cannot be changed here. */
const sandboxNote = ref('');
/** Hook files may be written only by an admin, and never from a sandbox (it refuses anyway). */
const hooksLocked = computed(() => !isAdmin.value || sandboxNote.value !== '');

/** Tool mapping: which CLI family each configured tool speaks (drives capability). */
interface ToolMappingEntry {
  key: string;
  label: string;
  provider: string;
}
const toolMapping = ref<ToolMappingEntry[]>([]);
const mappingBusy = ref(false);

const STATUS_TEXT: Record<HookStatus, string> = {
  installed: 'Installed',
  outdated: 'Update available',
  'not-installed': 'Not installed',
  'interpreter-missing': 'Python not found',
};

async function loadStatus(): Promise<void> {
  const result = await configClient.hooksGetStatus();
  if (result.success) {
    items.value = result.items;
    sandboxNote.value = typeof result.sandboxNote === 'string' ? result.sandboxNote : '';
    errorText.value = '';
  } else {
    errorText.value = result.error ?? 'Could not read hook install state';
  }
  loading.value = false;
}

async function install(item: HookIntegrationItem): Promise<void> {
  if (!isAdmin.value) return;
  busyId.value = item.provider;
  try {
    const result = await configClient.hooksInstall(item.provider);
    if (!result.success) errorText.value = result.error ?? 'Install failed';
  } finally {
    busyId.value = null;
  }
  await loadStatus();
}

async function remove(item: HookIntegrationItem): Promise<void> {
  if (!isAdmin.value) return;
  busyId.value = item.provider;
  try {
    const result = await configClient.hooksUninstall(item.provider);
    if (!result.success) errorText.value = result.error ?? 'Remove failed';
  } finally {
    busyId.value = null;
  }
  await loadStatus();
}

async function loadToolMapping(): Promise<void> {
  const result = await toolsClient.toolsGetAll();
  toolMapping.value = Object.entries(result?.cliTypes ?? {}).map(([key, entry]) => ({
    key,
    label: (entry as { displayName?: string; name?: string }).displayName
      ?? (entry as { displayName?: string; name?: string }).name
      ?? key,
    provider: (entry as { provider?: string }).provider ?? '',
  }));
}

async function setToolProvider(entry: ToolMappingEntry, provider: string): Promise<void> {
  mappingBusy.value = true;
  try {
    const result = await toolsClient.toolsSetCliTypeProvider(entry.key, provider === '' ? null : (provider as 'claude' | 'codex' | 'copilot'));
    if (result.success) {
      entry.provider = provider;
      errorText.value = '';
    } else {
      errorText.value = result.error ?? 'Could not save the mapping';
    }
  } finally {
    mappingBusy.value = false;
  }
}

/** Same hand-off as the MCP setup snippets: clipboard, nothing else. */
function copySnippet(text: string): void {
  void navigator.clipboard.writeText(text);
}

/** How a hand-registered block comes back out — per provider's config shape. */
function unregisterHint(item: HookIntegrationItem): string {
  return item.provider === 'copilot'
    ? 'Manual remove: delete the file (or just the shim entries if you added your own)'
    : 'Manual remove: delete the entries whose command runs helm-hook-shim.py';
}

const reminderModes = ref<Partial<Record<ReminderId, ReminderDeliveryMode>>>({});
const reminderBusy = ref(false);
const injectionOverrides = ref<HookInjectionOverrides>({});
const injectionLoading = ref(true);
const selectedInjectionId = ref<HookInjectionId>(HOOK_INJECTION_DEFINITIONS[0].id);
const injectionStatus = ref('');
let injectionSaveTimer: ReturnType<typeof setTimeout> | undefined;
let injectionSaveVersion = 0;
let injectionSaveQueue: Promise<void> = Promise.resolve();

const selectedInjection = computed(() =>
  HOOK_INJECTION_DEFINITIONS.find((item) => item.id === selectedInjectionId.value) ?? HOOK_INJECTION_DEFINITIONS[0],
);
const selectedInjectionText = computed({
  get: () => injectionOverrides.value[selectedInjectionId.value] ?? selectedInjection.value.defaultTemplate,
  set: (value: string) => updateInjection(selectedInjectionId.value, value),
});
const injectionGroups = computed(() => [...new Set(HOOK_INJECTION_DEFINITIONS.map((item) => item.group))]);

function hasInjectionOverride(id: HookInjectionId): boolean {
  return Object.prototype.hasOwnProperty.call(injectionOverrides.value, id);
}

const reminders = computed(() =>
  REMINDER_IDS.map((id) => ({
    id,
    ...REMINDER_META[id],
    saved: reminderModes.value[id],
    effective: reminderModes.value[id] ?? DEFAULT_REMINDER_MODES[id],
  })),
);

/**
 * "hook" that cannot be honoured falls back to prepend — and the pane SAYS
 * so. A setting that quietly means something else is worse than no setting.
 */
function fallbackText(effective: ReminderDeliveryMode): string {
  if (effective !== 'hook') return '';
  const falling = items.value.filter(
    (item) => item.canInject === false || item.status === 'not-installed' || item.status === 'interpreter-missing',
  );
  if (falling.length === 0) return '';
  return (
    'Falls back to prepend for: ' +
    falling
      .map((item) => `${item.label} (${item.canInject === false ? 'cannot inject' : STATUS_TEXT[item.status].toLowerCase()})`)
      .join(', ') +
    '.'
  );
}

async function loadReminderModes(): Promise<void> {
  const result = await configClient.configGetReminderDelivery();
  if (result.success) reminderModes.value = result.modes ?? {};
}

async function setReminderMode(id: ReminderId, mode: ReminderDeliveryMode): Promise<void> {
  reminderBusy.value = true;
  try {
    const result = await configClient.configSetReminderDelivery({ [id]: mode });
    if (result.success) {
      reminderModes.value = result.modes ?? {};
      errorText.value = '';
    } else {
      errorText.value = result.error ?? 'Could not save reminder delivery';
    }
  } finally {
    reminderBusy.value = false;
  }
}

async function loadHookInjections(): Promise<void> {
  try {
    const result = await configClient.configGetHookInjections();
    if (result.success) injectionOverrides.value = result.overrides ?? {};
    else injectionStatus.value = result.error ?? 'Could not read hook injections';
  } catch (error) {
    injectionStatus.value = String(error);
  } finally {
    injectionLoading.value = false;
  }
}

function updateInjection(id: HookInjectionId, value: string): void {
  if (!isAdmin.value) return;
  injectionOverrides.value = { ...injectionOverrides.value, [id]: value };
  injectionStatus.value = 'Saving…';
  if (injectionSaveTimer) clearTimeout(injectionSaveTimer);
  const version = ++injectionSaveVersion;
  injectionSaveTimer = setTimeout(() => void saveInjection(id, value, version), 350);
}

function selectInjection(id: HookInjectionId): void {
  if (!isAdmin.value) return;
  if (injectionSaveTimer) {
    clearTimeout(injectionSaveTimer);
    void saveInjection(selectedInjectionId.value, selectedInjectionText.value, injectionSaveVersion);
  }
  selectedInjectionId.value = id;
}

async function saveInjection(id: HookInjectionId, value: string, version: number): Promise<void> {
  if (!isAdmin.value) return;
  injectionSaveTimer = undefined;
  const save = injectionSaveQueue.then(async () => {
    try {
      const result = await configClient.configSetHookInjections({ [id]: value });
      if (version !== injectionSaveVersion) return;
      if (result.success) injectionStatus.value = 'Saved';
      else injectionStatus.value = result.error ?? 'Could not save hook injection';
    } catch (error) {
      if (version === injectionSaveVersion) injectionStatus.value = String(error);
    }
  });
  injectionSaveQueue = save.then(() => undefined, () => undefined);
  await save;
}

async function resetHookInjections(): Promise<void> {
  if (!isAdmin.value) return;
  if (injectionSaveTimer) clearTimeout(injectionSaveTimer);
  injectionSaveTimer = undefined;
  ++injectionSaveVersion;
  injectionStatus.value = 'Saving…';
  const reset = injectionSaveQueue.then(async () => {
    try {
      const result = await configClient.configResetHookInjections();
      if (result.success) {
        injectionOverrides.value = {};
        injectionStatus.value = 'Defaults restored';
      } else injectionStatus.value = result.error ?? 'Could not reset hook injections';
    } catch (error) {
      injectionStatus.value = String(error);
    }
  });
  injectionSaveQueue = reset.then(() => undefined, () => undefined);
  await reset;
}

onMounted(() => {
  void loadStatus();
  void loginFolders.refresh();
  void loadReminderModes();
  void loadHookInjections();
  void loadToolMapping();
});

onUnmounted(() => {
  if (injectionSaveTimer) {
    clearTimeout(injectionSaveTimer);
    void saveInjection(selectedInjectionId.value, selectedInjectionText.value, injectionSaveVersion);
  }
});
</script>

<template>
  <div class="settings-cli-integrations-panel settings-sections">
    <div class="tg-section settings-span">
      <SectionHeader title="CLI Integrations" />
      <p class="settings-form__hint">
        Installs Helm's lifecycle hooks into each CLI's own user-level config, once per CLI —
        not per session. Hook events arrive while Helm is running and are logged; nothing else
        changes yet. Remove is always available and touches only Helm's own block.
      </p>
      <p v-if="sandboxNote" class="settings-form__hint" data-testid="sandbox-hook-note">
        {{ sandboxNote }}
      </p>
      <p v-if="errorText" class="settings-form__hint settings-cli-integrations-panel__error">
        {{ errorText }}
      </p>
      <div v-if="loading" class="settings-list-item">
        <div class="settings-list-item__info">
          <span class="settings-list-item__name">Reading install state…</span>
        </div>
      </div>
      <div
        v-for="item in items"
        :key="item.provider"
        class="settings-list-item"
      >
        <div class="settings-list-item__info">
          <span class="settings-list-item__name">{{ item.label }}</span>
          <span class="settings-list-item__detail">{{ STATUS_TEXT[item.status] }}</span>
          <template v-if="item.snippet">
            <span class="settings-list-item__detail">{{ item.configPath }}</span>
            <pre class="hook-command-block">{{ item.snippet }}</pre>
            <div class="hook-snippet-actions">
              <AppButton
                variant="secondary"
                size="sm"
                class="focusable"
                :aria-label="`Copy hook registration code for ${item.label}`"
                @click="copySnippet(item.snippet!)"
              >
                Copy
              </AppButton>
            </div>
            <span v-if="item.provider === 'claude'" class="settings-list-item__detail">
              If a custom Claude status line is configured, Install/Update adds live context usage and Remove restores it.
              Copying the hook block alone does not add the badge.
            </span>
            <span class="settings-list-item__detail">{{ unregisterHint(item) }}</span>
          </template>
        </div>
        <div class="tg-btn-row">
          <AppButton
            variant="primary"
            size="sm"
            v-if="item.status === 'not-installed' || item.status === 'outdated'"
            class="focusable"
            :disabled="hooksLocked || busyId === item.provider || item.status === 'interpreter-missing'"
            @click="install(item)"
          >
            {{ item.status === 'outdated' ? 'Update' : 'Install' }}
          </AppButton>
          <AppButton
            variant="secondary"
            size="sm"
            v-if="item.status !== 'not-installed' && item.status !== 'interpreter-missing'"
            class="focusable"
            :disabled="hooksLocked || busyId === item.provider"
            @click="remove(item)"
          >
            Remove
          </AppButton>
          <AdminOnlyHint :show="!isAdmin" />
        </div>
      </div>
      <p v-if="!loading && items.length === 0" class="settings-form__hint">
        No CLI types with hook integrations configured.
      </p>
      <p v-if="items.some(item => item.status === 'interpreter-missing')" class="settings-form__hint">
        A working Python interpreter is required — Helm ships without one. Install Python
        (python.org or the Microsoft Store) and reload this pane.
      </p>
    </div>

    <div v-if="loginFolders.accountFolders.value.length > 0" class="tg-section settings-span">
      <SectionHeader title="Login folders" />
      <p class="settings-form__hint">
        A second account runs the same CLI under its own login folder
        (<code>CLAUDE_CONFIG_DIR</code> / <code>CODEX_HOME</code> on the tool) and reads hooks
        from there, so each folder needs its own install. Tools that share a folder share one.
      </p>
      <p v-if="loginFolders.error.value" class="settings-form__hint settings-cli-integrations-panel__error">
        {{ loginFolders.error.value }}
      </p>
      <div
        v-for="folder in loginFolders.accountFolders.value"
        :key="loginFolders.keyOf(folder)"
        class="settings-list-item"
        data-testid="login-folder-row"
      >
        <div class="settings-list-item__info">
          <span class="settings-list-item__name">{{ folder.label }} — {{ folder.dir }}</span>
          <span class="settings-list-item__detail">
            {{ folder.installable ? STATUS_TEXT[folder.status] : (folder.reason ?? 'Hooks cannot be installed into this folder') }}
          </span>
          <span class="settings-list-item__detail">
            Used by: {{ folder.cliTypes.map(cliType => cliType.label).join(', ') }}
          </span>
        </div>
        <div class="tg-btn-row">
          <AppButton
            v-if="loginFolders.needsHooks(folder)"
            variant="primary"
            size="sm"
            class="focusable"
            :disabled="hooksLocked || loginFolders.busyDir.value === loginFolders.keyOf(folder)"
            @click="loginFolders.install(folder)"
          >
            {{ folder.status === 'outdated' ? 'Update hooks' : 'Install hooks' }}
          </AppButton>
          <AppButton
            v-if="folder.installable && folder.status !== 'not-installed' && folder.status !== 'interpreter-missing'"
            variant="secondary"
            size="sm"
            class="focusable"
            :disabled="hooksLocked || loginFolders.busyDir.value === loginFolders.keyOf(folder)"
            @click="loginFolders.remove(folder)"
          >
            Remove
          </AppButton>
          <AdminOnlyHint :show="!isAdmin" />
        </div>
      </div>
    </div>

    <div class="tg-section">
      <SectionHeader title="Tool mapping" />
      <p class="settings-form__hint">
        Which CLI family each of your tools actually speaks. Auto-filled from
        names and commands where the answer is obvious — correct it here when
        it guessed wrong. A tool mapped to Claude or Codex can take injected
        reminders once that provider's hooks are installed; Copilot and
        unmapped tools always get prepended text.
      </p>
      <div
        v-for="entry in toolMapping"
        :key="entry.key"
        class="settings-list-item"
      >
        <div class="settings-list-item__info">
          <span class="settings-list-item__name">{{ entry.label }}</span>
        </div>
        <div class="tg-btn-row">
          <select
            class="focusable"
            :value="entry.provider"
            :disabled="mappingBusy"
            :aria-label="`Provider for ${entry.label}`"
            @change="setToolProvider(entry, ($event.target as HTMLSelectElement).value)"
          >
            <option value="">Not mapped</option>
            <option value="claude">Claude</option>
            <option value="codex">Codex</option>
            <option value="copilot">Copilot</option>
          </select>
        </div>
      </div>
    </div>

    <div class="tg-section">
      <SectionHeader title="Reminder delivery" />
      <p class="settings-form__hint">
        How standing reminders reach a session. Hook delivers them out-of-band via the
        CLI's own hooks — the transcript stays clean and nothing is spent per message;
        a recipient without usable hooks falls back to prepend automatically, as shown
        per row. Prepend keeps today's behaviour exactly. Off suppresses the reminder
        on both paths.
      </p>
      <div
        v-for="reminder in reminders"
        :key="reminder.id"
        class="settings-list-item"
      >
        <div class="settings-list-item__info">
          <span class="settings-list-item__name">
            {{ reminder.label }}
            <em v-if="!reminder.saved" class="settings-cli-integrations-panel__default">(default)</em>
          </span>
          <span class="settings-list-item__detail">{{ reminder.detail }}</span>
          <span
            v-if="fallbackText(reminder.effective)"
            class="settings-list-item__detail settings-cli-integrations-panel__fallback"
          >
            {{ fallbackText(reminder.effective) }}
          </span>
        </div>
        <div class="tg-btn-row">
          <select
            class="focusable"
            :value="reminder.effective"
            :disabled="reminderBusy"
            :aria-label="`Delivery mode for ${reminder.label}`"
            @change="setReminderMode(reminder.id, ($event.target as HTMLSelectElement).value as ReminderDeliveryMode)"
          >
            <option v-for="(text, mode) in MODE_TEXT" :key="mode" :value="mode">{{ text }}</option>
          </select>
        </div>
      </div>
    </div>

    <div class="tg-section settings-span">
      <div class="hook-injection-heading">
        <div>
          <SectionHeader title="Hook injections" />
          <p class="settings-form__hint">
            Edit the text Helm adds through CLI hooks. Changes save automatically. Use the listed placeholders to keep dynamic details.
          </p>
        </div>
        <div class="hook-injection-heading__actions">
          <span class="settings-form__hint" role="status" aria-live="polite">{{ injectionStatus }}</span>
          <AdminOnlyHint :show="!isAdmin" />
          <AppButton variant="secondary" size="sm" class="focusable" :disabled="!isAdmin || injectionLoading" @click="resetHookInjections">Reset defaults</AppButton>
        </div>
      </div>
      <div class="hook-injection-editor">
        <nav class="hook-injection-list" aria-label="Hook injections">
          <template v-for="group in injectionGroups" :key="group">
            <h4 class="hook-injection-list__group">{{ group }}</h4>
            <button
              v-for="item in HOOK_INJECTION_DEFINITIONS.filter((entry) => entry.group === group)"
              :key="item.id"
              class="hook-injection-list__item focusable"
              :class="{ 'hook-injection-list__item--selected': selectedInjectionId === item.id }"
              :aria-current="selectedInjectionId === item.id ? 'page' : undefined"
              :disabled="!isAdmin"
              @click="selectInjection(item.id)"
            >
              <span>{{ item.label }}</span>
              <span v-if="hasInjectionOverride(item.id)" class="hook-injection-list__custom">Edited</span>
            </button>
          </template>
        </nav>
        <section class="hook-injection-detail" :aria-label="selectedInjection.label">
          <h4>{{ selectedInjection.label }}</h4>
          <p class="settings-form__hint">{{ selectedInjection.description }}</p>
          <label class="hook-injection-detail__label" :for="`hook-injection-${selectedInjection.id}`">Injection text</label>
          <textarea
            :id="`hook-injection-${selectedInjection.id}`"
            v-model="selectedInjectionText"
            class="hook-injection-detail__textarea focusable"
            rows="12"
            maxlength="10000"
            spellcheck="false"
            :disabled="!isAdmin || injectionLoading"
            :aria-label="`${selectedInjection.label} template`"
          />
          <p class="settings-form__hint">Template placeholders such as &#123;&#123;tokens&#125;&#125;, &#123;&#123;red&#125;&#125; and &#123;&#123;content&#125;&#125; are replaced when the hook runs.</p>
        </section>
      </div>
    </div>

  </div>
</template>

<style scoped>
.tg-btn-row {
  display: flex;
  gap: var(--spacing-sm);
  align-items: center;
}

.settings-cli-integrations-panel__error {
  color: var(--danger, #e5534b);
}

.settings-cli-integrations-panel__default {
  font-style: normal;
  opacity: 0.7;
}

.settings-cli-integrations-panel__fallback {
  color: var(--warning, #b58900);
}

/* Same snippet treatment as McpCliSetup.vue — each SFC owns its scoped style.
   Capped height: the seven-event block must not push the pane apart. */
.hook-command-block {
  margin: 8px 0 0;
  padding: 10px 12px;
  max-height: 220px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono, "Cascadia Code", "Fira Code", monospace);
  font-size: var(--font-size-sm);
  line-height: 1.45;
}

.hook-snippet-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.hook-injection-heading,
.hook-injection-heading__actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--spacing-md);
}

.hook-injection-editor {
  display: grid;
  grid-template-columns: minmax(180px, 240px) minmax(0, 1fr);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.hook-injection-list {
  padding: var(--spacing-sm);
  border-right: 1px solid var(--border);
  background: var(--bg-secondary);
  max-height: 520px;
  overflow-y: auto;
}

.hook-injection-list__group {
  margin: var(--spacing-sm) 0 4px;
  padding: 0 8px;
  font-size: var(--font-size-sm);
  opacity: 0.7;
}

.hook-injection-list__item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 8px;
  color: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.hook-injection-list__item--selected {
  background: var(--accent-tint);
  color: var(--accent);
}

.hook-injection-list__custom {
  font-size: var(--font-size-xs);
  opacity: 0.65;
}

.hook-injection-detail {
  min-width: 0;
  padding: var(--spacing-md);
}

.hook-injection-detail__label {
  display: block;
  margin-bottom: 6px;
}

.hook-injection-detail__textarea {
  width: 100%;
  min-height: 240px;
  resize: vertical;
  padding: 10px;
  color: var(--text-primary);
  background: var(--bg-primary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono, "Cascadia Code", "Fira Code", monospace);
  font-size: var(--font-size-sm);
  line-height: 1.45;
}

@media (max-width: 700px) {
  .hook-injection-heading { align-items: flex-start; flex-direction: column; }
  .hook-injection-editor { grid-template-columns: minmax(120px, 38%) minmax(0, 1fr); }
}
</style>
