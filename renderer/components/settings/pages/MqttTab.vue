<script setup lang="ts">
/**
 * MQTT triggers — broker connection and topic → prompt rules.
 * The broker password is write-only here: the page only learns whether one is set.
 */
import { sortByName } from '../../../utils/sort-by-name.js';
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import AppButton from '../../common/AppButton.vue';
import Badge from '../../common/Badge.vue';
import EmptyState from '../../common/EmptyState.vue';
import SettingsCard from '../primitives/SettingsCard.vue';
import FieldRow from '../primitives/FieldRow.vue';
import ToggleRow from '../primitives/ToggleRow.vue';
import PlaceholderHelp from '../../common/PlaceholderHelp.vue';
import { eventsClient, mqttClient, projectsClient } from '../../../ipc/clients.js';
import { useAppStore } from '../../../stores/app.js';
import { getCliDisplayName } from '../../../utils.js';
import type { MqttRule, MqttSnapshot, MqttTopicInfo, CreateMqttRuleParams } from '../../../../src/types/mqtt-trigger.js';
import { MQTT_PROMPT_PLACEHOLDERS, promptPlaceholderIssues, topicFilterWarning } from '../../../../src/session/mqtt-trigger.js';
import type { ProjectRecord } from '../../../../src/types/project.js';

const appStore = useAppStore();
const snapshot = ref<MqttSnapshot | null>(null);
const projects = ref<ProjectRecord[]>([]);
const error = ref('');

const broker = reactive({ enabled: false, url: '', username: '', password: '' });
const rule = reactive({
  name: '', topic: '', prompt: '',
  targetKind: 'session' as 'session' | 'spawn',
  sessionId: '', respawn: false, cliType: '', dirPath: '', reuse: true, intervalSec: 5,
});

const STATUS_TONE = { connected: 'ok', connecting: 'warn', error: 'error', disabled: 'neutral' } as const;
const statusTone = computed(() => STATUS_TONE[snapshot.value?.status ?? 'disabled']);
const sessions = computed(() => appStore.state.sessions.filter(session => !session.remote));
const cliTypes = computed(() => appStore.state.availableSpawnTypes.length ? appStore.state.availableSpawnTypes : appStore.state.cliTypes);
const canCreate = computed(() => rule.name.trim() && rule.topic.trim() && rule.prompt.trim()
  && (rule.targetKind === 'session' ? rule.sessionId : rule.cliType && rule.dirPath));

/** The rule being edited in the form; null = the form adds a new rule. */
const editingId = ref<string | null>(null);
const promptInput = ref<HTMLTextAreaElement | null>(null);
const promptIssues = computed(() => promptPlaceholderIssues(rule.prompt));
const topicWarning = computed(() => topicFilterWarning(rule.topic));
/** `{name}` — built in script: a `}}` inside a template mustache ends it early. */
const braced = (name: string): string => `{${name}}`;
/** Split a stored prompt into text and placeholder parts so the list can highlight them. */
function promptParts(prompt: string): { text: string; token: boolean }[] {
  return prompt.split(/(\{(?:topic|payload)[^{}]*\})/g).filter(Boolean)
    .map(text => ({ text, token: /^\{(?:topic|payload)/.test(text) }));
}

function insertPlaceholder(token: string): void {
  const el = promptInput.value;
  const start = el?.selectionStart ?? rule.prompt.length;
  const end = el?.selectionEnd ?? start;
  rule.prompt = rule.prompt.slice(0, start) + token + rule.prompt.slice(end);
  requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(start + token.length, start + token.length); });
}

/** Broker browser: what the last scan found. null = not scanned yet. */
const topics = ref<MqttTopicInfo[] | null>(null);
const scanning = ref(false);

async function browseTopics(): Promise<void> {
  scanning.value = true;
  const found = await run(() => mqttClient.mqttDiscover({}));
  scanning.value = false;
  if (found) topics.value = found;
}

/** A bound rule is stored as a reuse spawn holding a live session; the form shows it as that session. */
function boundSession(target: MqttRule['target']): string | null {
  if (target.kind !== 'spawn' || !target.reuse || !target.ownSessionId) return null;
  return sessions.value.some(session => session.id === target.ownSessionId) ? target.ownSessionId : null;
}

let offChanged: (() => void) | null = null;

function apply(next: MqttSnapshot): void {
  snapshot.value = next;
  broker.enabled = next.broker.enabled;
  broker.url = next.broker.url;
  broker.username = next.broker.username ?? '';
}

async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
  error.value = '';
  try { return await action(); }
  catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason); return undefined; }
}

async function saveBroker(): Promise<void> {
  const next = await run(() => mqttClient.mqttSetBroker({
    enabled: broker.enabled,
    url: broker.url.trim(),
    username: broker.username.trim(),
    // Blank keeps the stored password.
    ...(broker.password ? { password: broker.password } : {}),
  }));
  if (next) { apply(next); broker.password = ''; }
}

async function clearPassword(): Promise<void> {
  const next = await run(() => mqttClient.mqttSetBroker({ password: '' }));
  if (next) apply(next);
}

function resetForm(): void {
  editingId.value = null;
  Object.assign(rule, { name: '', topic: '', prompt: '', targetKind: 'session', sessionId: '', respawn: false, cliType: '', dirPath: '', reuse: true, intervalSec: 5 });
}

function editRule(target: MqttRule): void {
  editingId.value = target.id;
  const bound = boundSession(target.target);
  Object.assign(rule, {
    name: target.name, topic: target.topic, prompt: target.prompt,
    targetKind: bound ? 'session' : target.target.kind,
    sessionId: bound ?? (target.target.kind === 'session' ? target.target.sessionId : ''),
    respawn: bound !== null,
    cliType: target.target.kind === 'spawn' ? target.target.cliType : '',
    dirPath: target.target.kind === 'spawn' ? target.target.dirPath : '',
    reuse: target.target.kind === 'spawn' ? target.target.reuse : true,
    intervalSec: Math.round(target.minIntervalMs / 1000),
  });
}

function sameTarget(a: MqttRule['target'], b: CreateMqttRuleParams['target']): boolean {
  if (b.kind === 'session' && b.onClose === 'respawn') return boundSession(a) === b.sessionId;
  if (a.kind === 'session' || b.kind === 'session') return a.kind === b.kind && (a as { sessionId?: string }).sessionId === (b as { sessionId?: string }).sessionId;
  return a.cliType === b.cliType && a.dirPath === b.dirPath && a.reuse === b.reuse;
}

async function saveRule(): Promise<void> {
  const params: CreateMqttRuleParams = {
    name: rule.name.trim(),
    topic: rule.topic.trim(),
    prompt: rule.prompt,
    target: rule.targetKind === 'session'
      ? { kind: 'session', sessionId: rule.sessionId, ...(rule.respawn ? { onClose: 'respawn' as const } : {}) }
      : { kind: 'spawn', cliType: rule.cliType, dirPath: rule.dirPath, reuse: rule.reuse },
    minIntervalMs: Math.max(0, rule.intervalSec) * 1000,
  };
  const existing = editingId.value ? snapshot.value?.rules.find(r => r.id === editingId.value) : undefined;
  if (existing) {
    // Resending an unchanged target would make a reuse rule forget the session it spawned.
    const { target, ...rest } = params;
    const update = sameTarget(existing.target, target) ? rest : params;
    if (await run(() => mqttClient.mqttUpdateRule(existing.id, update))) resetForm();
    return;
  }
  if (await run(() => mqttClient.mqttCreateRule(params))) resetForm();
}

function setEnabled(target: MqttRule, enabled: boolean): void {
  void run(() => mqttClient.mqttUpdateRule(target.id, { enabled }));
}

function deleteRule(target: MqttRule): void {
  if (editingId.value === target.id) resetForm();
  void run(() => mqttClient.mqttDeleteRule(target.id));
}

function targetLabel(target: MqttRule['target']): string {
  const bound = boundSession(target);
  if (bound) return `→ ${sessions.value.find(session => session.id === bound)?.name} (respawns if closed)`;
  if (target.kind === 'session') {
    return `→ ${sessions.value.find(session => session.id === target.sessionId)?.name ?? 'closed session'}`;
  }
  return `→ new ${getCliDisplayName(target.cliType)} in ${target.dirPath}${target.reuse ? ' (reused)' : ''}`;
}

onMounted(async () => {
  offChanged = eventsClient.onMqttChanged(apply);
  const initial = await run(() => mqttClient.mqttGet());
  if (initial) apply(initial);
  projects.value = sortByName(await projectsClient.projectList().catch(() => []) ?? []);
});

onUnmounted(() => offChanged?.());
</script>

<template>
  <div class="mqtt-tab settings-sections">
    <p class="mqtt-intro">
      React to MQTT messages (Home Assistant, Timbre, sensors): a message on a matching topic becomes a prompt
      in a session. Payload values arrive quoted, as untrusted data.
    </p>
    <p v-if="error" class="mqtt-error" role="alert">{{ error }}</p>

    <SettingsCard title="Broker" class="settings-span">
      <template #actions>
        <Badge :tone="statusTone">{{ snapshot?.status ?? 'disabled' }}</Badge>
      </template>
      <ToggleRow v-model="broker.enabled" label="Connect to the broker" />
      <FieldRow label="URL" for="mqtt-url">
        <input id="mqtt-url" v-model="broker.url" class="input focusable" placeholder="mqtt://homeassistant.local:1883" />
      </FieldRow>
      <FieldRow label="Username" for="mqtt-user">
        <input id="mqtt-user" v-model="broker.username" class="input focusable" autocomplete="off" />
      </FieldRow>
      <FieldRow label="Password" :hint="snapshot?.broker.hasPassword ? 'Set — leave blank to keep it.' : undefined" for="mqtt-pass">
        <input id="mqtt-pass" v-model="broker.password" class="input focusable" type="password" autocomplete="new-password" />
        <AppButton v-if="snapshot?.broker.hasPassword" variant="ghost" size="sm" class="focusable" @click="clearPassword">Clear</AppButton>
      </FieldRow>
      <div class="mqtt-actions">
        <AppButton variant="primary" class="focusable" :disabled="!broker.url.trim()" @click="saveBroker">Save &amp; connect</AppButton>
      </div>
    </SettingsCard>

    <SettingsCard title="Rules" class="settings-span">
      <EmptyState v-if="!snapshot?.rules.length" title="No rules yet" compact />
      <div v-for="item in snapshot?.rules ?? []" :key="item.id" class="mqtt-rule">
        <div class="mqtt-rule__head">
          <strong>{{ item.name }}</strong>
          <code>{{ item.topic }}</code>
          <span class="mqtt-rule__target">{{ targetLabel(item.target) }}</span>
          <span class="mqtt-rule__spacer"></span>
          <ToggleRow :model-value="item.enabled" label="Enabled" @update:model-value="setEnabled(item, $event)" />
          <AppButton size="sm" class="focusable" :aria-label="`Edit ${item.name}`" @click="editRule(item)">Edit</AppButton>
          <AppButton variant="danger" size="sm" class="focusable" :aria-label="`Delete ${item.name}`" @click="deleteRule(item)">Delete</AppButton>
        </div>
        <p class="mqtt-rule__prompt"><template v-for="(part, i) in promptParts(item.prompt)" :key="i"><code v-if="part.token" class="mqtt-token">{{ part.text }}</code><template v-else>{{ part.text }}</template></template></p>
        <p v-if="!promptPlaceholderIssues(item.prompt).carriesData" class="mqtt-warn">No placeholder: the agent gets this text only, not the message.</p>
        <p v-if="topicFilterWarning(item.topic)" class="mqtt-warn">{{ topicFilterWarning(item.topic) }}</p>
      </div>
    </SettingsCard>

    <SettingsCard :title="editingId ? 'Edit rule' : 'Add rule'" class="settings-span">
      <FieldRow label="Name" for="mqtt-rule-name">
        <input id="mqtt-rule-name" v-model="rule.name" class="input focusable" placeholder="Doorbell" />
      </FieldRow>
      <FieldRow label="Topic" hint="+ matches one level, # the rest." for="mqtt-rule-topic">
        <div class="mqtt-topic-input">
          <input id="mqtt-rule-topic" v-model="rule.topic" class="input focusable" placeholder="timbre/+/call/agent_question" />
          <AppButton size="sm" class="focusable" :disabled="scanning || snapshot?.status !== 'connected'" @click="browseTopics">{{ scanning ? 'Scanning…' : 'Browse topics' }}</AppButton>
        </div>
        <p v-if="topicWarning" class="mqtt-warn" role="alert">{{ topicWarning }}</p>
        <div v-if="topics" class="mqtt-topics" aria-label="Broker topics">
          <p v-if="!topics.length" class="mqtt-intro">Nothing published in the last few seconds.</p>
          <div v-for="item in topics" :key="item.topic" class="mqtt-topic">
            <button type="button" class="mqtt-topic__name focusable" :title="item.sample" @click="rule.topic = item.topic">{{ item.topic }}</button>
            <span class="mqtt-topic__meta">{{ item.count }}×{{ item.retained ? ' · retained' : '' }}</span>
            <template v-if="item.shape.type === 'json'">
              <button v-for="field in item.shape.paths" :key="field.path" type="button" class="mqtt-chip focusable" :title="field.type" @mousedown.prevent @click="insertPlaceholder(braced(`payload.${field.path}`))">{{ field.path }} <span class="mqtt-topic__type">{{ field.type }}</span></button>
            </template>
            <span v-else class="mqtt-topic__type">{{ item.shape.type }}</span>
          </div>
        </div>
      </FieldRow>
      <FieldRow label="Prompt" hint="Message data reaches the agent only through placeholders." for="mqtt-rule-prompt">
        <div class="mqtt-placeholders" aria-label="Insert placeholder">
          <PlaceholderHelp :placeholders="MQTT_PROMPT_PLACEHOLDERS" label="Prompt" @insert="insertPlaceholder" />
          <button v-for="p in MQTT_PROMPT_PLACEHOLDERS" :key="p.name" type="button" class="mqtt-chip focusable" :title="p.meaning" @mousedown.prevent @click="insertPlaceholder(braced(p.name))">{{ braced(p.name) }}</button>
        </div>
        <textarea id="mqtt-rule-prompt" ref="promptInput" v-model="rule.prompt" class="input focusable mqtt-prompt" rows="3" placeholder="SMS from {payload.contact}: {payload.details.text}"></textarea>
        <p v-if="rule.prompt.trim() && !promptIssues.carriesData" class="mqtt-warn" role="alert">The agent will not see the message: add {{ braced('payload') }} or {{ braced('payload.field') }}.</p>
        <p v-if="promptIssues.malformed.length" class="mqtt-warn mqtt-warn--bad" role="alert">Not a valid placeholder: {{ promptIssues.malformed.join(', ') }} — it will be sent literally.</p>
      </FieldRow>
      <FieldRow label="Send to" for="mqtt-rule-kind">
        <select id="mqtt-rule-kind" v-model="rule.targetKind" class="app-select app-select--secondary focusable">
          <option value="session">An existing session</option>
          <option value="spawn">A new session</option>
        </select>
      </FieldRow>
      <FieldRow v-if="rule.targetKind === 'session'" label="Session" for="mqtt-rule-session">
        <select id="mqtt-rule-session" v-model="rule.sessionId" class="app-select app-select--secondary focusable">
          <option value="" disabled>Pick a session</option>
          <option v-for="session in sessions" :key="session.id" :value="session.id">{{ session.name }}</option>
        </select>
      </FieldRow>
      <ToggleRow v-if="rule.targetKind === 'session'" v-model="rule.respawn" label="Respawn if closed">
        <template #hint>Off: the rule is deleted with the session. On: a new session of the same CLI in the same folder takes over.</template>
      </ToggleRow>
      <template v-else>
        <FieldRow label="CLI" for="mqtt-rule-cli">
          <select id="mqtt-rule-cli" v-model="rule.cliType" class="app-select app-select--secondary focusable">
            <option value="" disabled>Pick a CLI</option>
            <option v-for="cli in cliTypes" :key="cli" :value="cli">{{ getCliDisplayName(cli) }}</option>
          </select>
        </FieldRow>
        <FieldRow label="Folder" for="mqtt-rule-dir">
          <select id="mqtt-rule-dir" v-model="rule.dirPath" class="app-select app-select--secondary focusable">
            <option value="" disabled>Pick a project folder</option>
            <option v-for="project in projects" :key="project.id" :value="project.canonicalPath">{{ project.name }}</option>
          </select>
        </FieldRow>
        <ToggleRow v-model="rule.reuse" label="Reuse the session this rule spawned" />
      </template>
      <FieldRow label="Min seconds between triggers" for="mqtt-rule-interval">
        <input id="mqtt-rule-interval" v-model.number="rule.intervalSec" class="input focusable mqtt-interval" type="number" min="0" />
      </FieldRow>
      <div class="mqtt-actions">
        <AppButton v-if="editingId" class="focusable" @click="resetForm">Cancel</AppButton>
        <AppButton variant="primary" class="focusable" :disabled="!canCreate" @click="saveRule">{{ editingId ? 'Save rule' : 'Add rule' }}</AppButton>
      </div>
    </SettingsCard>
  </div>
</template>

<style scoped>
.mqtt-intro { color: var(--text-secondary); font-size: var(--font-size-sm); margin: 0; }
.mqtt-error { color: var(--danger); font-size: var(--font-size-sm); margin: 0; }
.mqtt-prompt { width: 100%; resize: vertical; font-family: inherit; }
.mqtt-placeholders { display: flex; flex-wrap: wrap; align-items: center; gap: var(--spacing-xs); margin-bottom: var(--spacing-xs); }
.mqtt-chip { font-family: var(--font-mono); font-size: var(--font-size-sm); padding: 2px var(--spacing-sm); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-tertiary); color: var(--accent); cursor: pointer; }
.mqtt-chip:hover, .mqtt-chip:focus-visible { border-color: var(--accent); }
.mqtt-token { color: var(--accent); }
.mqtt-warn { margin: var(--spacing-xs) 0 0; color: var(--warning); font-size: var(--font-size-sm); }
.mqtt-warn--bad { color: var(--danger); }
.mqtt-actions { display: flex; justify-content: flex-end; gap: var(--spacing-sm); padding-top: var(--spacing-sm); }
.mqtt-interval { width: 6em; }
.mqtt-topic-input { display: flex; gap: var(--spacing-sm); align-items: center; }
.mqtt-topic-input .input { flex: 1; }
.mqtt-topics { margin-top: var(--spacing-sm); max-height: 16em; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--spacing-xs) var(--spacing-sm); }
.mqtt-topic { display: flex; flex-wrap: wrap; align-items: center; gap: var(--spacing-xs); padding: var(--spacing-xs) 0; font-size: var(--font-size-sm); }
.mqtt-topic__name { font-family: var(--font-mono); background: none; border: none; padding: 0; color: var(--text-primary); cursor: pointer; text-decoration: underline dotted; }
.mqtt-topic__name:hover, .mqtt-topic__name:focus-visible { color: var(--accent); }
.mqtt-topic__meta, .mqtt-topic__type { color: var(--text-secondary); }
.mqtt-rule { padding: var(--spacing-sm) 0; border-bottom: 1px solid var(--border); }
.mqtt-rule:last-child { border-bottom: none; }
.mqtt-rule__head { display: flex; align-items: center; gap: var(--spacing-sm); flex-wrap: wrap; font-size: var(--font-size-sm); }
.mqtt-rule__target { color: var(--text-secondary); }
.mqtt-rule__spacer { flex: 1; }
.mqtt-rule__prompt { margin: var(--spacing-xs) 0 0; color: var(--text-secondary); font-size: var(--font-size-sm); white-space: pre-wrap; }
</style>
