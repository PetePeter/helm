<script setup lang="ts">
/**
 * MQTT topic picker — the broker's topics as a tree, with the focused topic's
 * fields beside it.
 *
 * Gamepad / keyboard: up/down moves; right opens a folder, then enters the
 * details; left closes a folder or goes to its parent. A opens a folder or uses
 * a topic, and in the details ticks a field. B goes back, then cancels. Y rescans.
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import Badge from '../common/Badge.vue';
import EmptyState from '../common/EmptyState.vue';
import { useModalStack, type InterceptKey } from '../../composables/useModalStack.js';
import { useModalAutofocus } from '../../composables/useModalAutofocus.js';
import { toDirection } from '../../utils.js';
import { ancestorPaths, buildTopicTree, visibleRows, type TopicRow } from '../../utils/mqtt-topic-tree.js';
import type { MqttTopicInfo } from '../../../src/types/mqtt-trigger.js';

const MODAL_ID = 'mqtt-topic-picker';
/** No digits: they belong to the filter box. */
const KEYS = new Set<InterceptKey>(['arrows', 'tab', 'enter', 'escape', 'space']);
/** With this few top levels, open them: a lone closed folder is a wasted step. */
const AUTO_OPEN_ROOTS = 3;

const props = defineProps<{
  visible: boolean;
  /** null = no scan finished yet. */
  topics: MqttTopicInfo[] | null;
  scanning: boolean;
  error?: string;
  /** The topic already in the form; revealed on open. */
  current?: string;
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'select', topic: string, fields: string[]): void;
  (e: 'rescan'): void;
}>();

const overlayRef = ref<HTMLElement | null>(null);
const modalStack = useModalStack();
const { focusIntoModal } = useModalAutofocus(overlayRef, '.picker-search-input');

const query = ref('');
const expanded = ref(new Set<string>());
const selectedPath = ref<string | null>(null);
const pane = ref<'tree' | 'details'>('tree');
/** Focused row of the details: a field, or the Use button after the last one. */
const detailIndex = ref(0);
const ticked = ref(new Set<string>());

const normalizedQuery = computed(() => query.value.trim().toLowerCase());
const tree = computed(() => buildTopicTree(
  (props.topics ?? []).filter(item => item.topic.toLowerCase().includes(normalizedQuery.value)),
));
// A filter shows every hit, whatever was open before.
const rows = computed(() => visibleRows(tree.value, path => normalizedQuery.value !== '' || expanded.value.has(path)));
const selectedIndex = computed(() => Math.max(0, rows.value.findIndex(row => row.node.path === selectedPath.value)));
const selected = computed<TopicRow | undefined>(() => rows.value[selectedIndex.value]);
const fields = computed(() => {
  const shape = selected.value?.node.topic?.shape;
  return shape?.type === 'json' ? shape.paths : [];
});
/** What Use puts in the form: the topic, or everything under a folder. */
const result = computed(() => {
  const node = selected.value?.node;
  if (!node) return '';
  return node.topic ? node.path : `${node.path}/#`;
});

watch(() => selected.value?.node.path, () => {
  ticked.value = new Set();
  detailIndex.value = 0;
  pane.value = 'tree';
});

function revealInitial(): void {
  const open = new Set<string>(tree.value.length <= AUTO_OPEN_ROOTS ? tree.value.map(node => node.path) : []);
  const current = props.current?.trim();
  if (current && props.topics?.some(item => item.topic === current)) {
    ancestorPaths(current).forEach(path => open.add(path));
    selectedPath.value = current;
  }
  expanded.value = open;
  void scrollToFocus();
}

/** The first result after opening sets what is unfolded; a rescan keeps the user's view. */
let revealed = false;
watch(() => props.topics, (topics) => {
  if (!props.visible || revealed || !topics) return;
  revealed = true;
  revealInitial();
});

watch(() => props.visible, (visible) => {
  if (!visible) { modalStack.pop(MODAL_ID); return; }
  query.value = '';
  selectedPath.value = null;
  ticked.value = new Set();
  pane.value = 'tree';
  revealed = props.topics !== null;
  if (revealed) revealInitial();
  modalStack.push({ id: MODAL_ID, handler: handleButton, interceptKeys: KEYS });
  void focusIntoModal();
}, { immediate: true });

onUnmounted(() => modalStack.pop(MODAL_ID));

async function scrollToFocus(): Promise<void> {
  await nextTick();
  overlayRef.value?.querySelector<HTMLElement>('[data-picker-focus="true"]')?.scrollIntoView?.({ block: 'nearest' });
}

function select(index: number): void {
  const row = rows.value[Math.min(rows.value.length - 1, Math.max(0, index))];
  if (row) selectedPath.value = row.node.path;
}

function setExpanded(path: string, open: boolean): void {
  const next = new Set(expanded.value);
  if (open) next.add(path); else next.delete(path);
  expanded.value = next;
}

function clickRow(index: number): void {
  select(index);
  pane.value = 'tree';
  const row = rows.value[index];
  if (row?.node.children.length) setExpanded(row.node.path, !row.expanded);
}

function toggleField(path: string): void {
  const next = new Set(ticked.value);
  if (!next.delete(path)) next.add(path);
  ticked.value = next;
}

function close(): void { emit('update:visible', false); }

function use(): void {
  if (!result.value) return;
  // The payload's own order, not the order they were ticked in.
  emit('select', result.value, fields.value.map(field => field.path).filter(path => ticked.value.has(path)));
  close();
}

function handleTree(button: string): void {
  const row = selected.value;
  const dir = toDirection(button);
  if (dir === 'up') select(selectedIndex.value - 1);
  else if (dir === 'down') select(selectedIndex.value + 1);
  else if (!row) return;
  else if (dir === 'right') {
    if (row.node.children.length && !row.expanded) setExpanded(row.node.path, true);
    else pane.value = 'details';
  } else if (dir === 'left') {
    if (row.expanded && !normalizedQuery.value) setExpanded(row.node.path, false);
    else {
      const parent = rows.value.findIndex(above => above.node.path === ancestorPaths(row.node.path).at(-1));
      if (parent >= 0) select(parent);
    }
  } else if (button === 'Tab' || button === 'ShiftTab') pane.value = 'details';
  else if (button === 'A') {
    if (row.node.topic) use();
    else setExpanded(row.node.path, !row.expanded);
  }
}

function handleDetails(button: string): void {
  const dir = toDirection(button);
  if (dir === 'up') detailIndex.value = Math.max(0, detailIndex.value - 1);
  else if (dir === 'down') detailIndex.value = Math.min(fields.value.length, detailIndex.value + 1);
  else if (dir === 'left' || button === 'Tab' || button === 'ShiftTab') pane.value = 'tree';
  else if (button === 'A') {
    const field = fields.value[detailIndex.value];
    if (field) toggleField(field.path);
    else use();
  }
}

function handleButton(button: string): boolean {
  if (button === 'B') {
    if (pane.value === 'details') pane.value = 'tree';
    else close();
  } else if (button === 'Y') emit('rescan');
  else if (pane.value === 'details') handleDetails(button);
  else handleTree(button);
  void scrollToFocus();
  return true;
}

defineExpose({ handleButton });
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      ref="overlayRef"
      class="modal-overlay modal--visible"
      role="dialog"
      aria-label="Broker topics"
      tabindex="-1"
      @click.self="close"
    >
      <div class="modal topic-picker">
        <div class="modal-header topic-picker__header">
          <h3 class="modal-title">Broker topics</h3>
          <AppButton size="sm" tabindex="-1" :disabled="scanning" @click="emit('rescan')">{{ scanning ? 'Scanning…' : 'Rescan' }}</AppButton>
        </div>
        <div class="modal-search">
          <input
            v-model="query"
            class="field-input focusable picker-search-input"
            type="text"
            placeholder="Filter topics"
            aria-label="Filter topics"
            data-modal-arrow-navigation
            autocomplete="off"
          />
        </div>
        <p v-if="error" class="topic-picker__error" role="alert">{{ error }}</p>
        <EmptyState v-if="!rows.length" :title="scanning ? 'Listening to the broker…' : normalizedQuery ? 'No matching topics' : 'No topics found'" compact />
        <div v-else class="topic-picker__body">
          <div class="topic-picker__tree" role="tree" aria-label="Topics">
            <div
              v-for="(row, i) in rows"
              :key="row.node.path"
              class="topic-row"
              :class="{ 'topic-row--selected': i === selectedIndex, 'topic-row--active': i === selectedIndex && pane === 'tree' }"
              :style="{ paddingLeft: `calc(var(--spacing-sm) + ${row.depth} * var(--spacing-md))` }"
              role="treeitem"
              :aria-level="row.depth + 1"
              :aria-selected="i === selectedIndex"
              :aria-expanded="row.node.children.length ? row.expanded : undefined"
              :data-picker-focus="i === selectedIndex && pane === 'tree'"
              @click="clickRow(i)"
              @dblclick="row.node.topic && !row.node.children.length && use()"
            >
              <span class="topic-row__caret" aria-hidden="true">{{ row.node.children.length ? (row.expanded ? '▾' : '▸') : '' }}</span>
              <span class="topic-row__name" :class="{ 'topic-row__name--topic': row.node.topic }">{{ row.node.name || '(empty level)' }}</span>
            </div>
          </div>
          <div v-if="selected" class="topic-picker__details">
            <code class="topic-picker__path">{{ result }}</code>
            <template v-if="selected.node.topic">
              <div class="topic-picker__meta">
                <Badge v-if="selected.node.topic.example">No live message yet</Badge>
                <Badge v-else>{{ selected.node.topic.retained ? 'Stored state' : `${selected.node.topic.count} seen` }}</Badge>
              </div>
              <template v-if="fields.length">
                <p class="topic-picker__label">Fields to add to the prompt</p>
                <div
                  v-for="(field, i) in fields"
                  :key="field.path"
                  class="topic-field"
                  :class="{ 'topic-field--active': pane === 'details' && detailIndex === i }"
                  role="checkbox"
                  :aria-checked="ticked.has(field.path)"
                  :data-picker-focus="pane === 'details' && detailIndex === i"
                  @click="toggleField(field.path)"
                >
                  <span aria-hidden="true">{{ ticked.has(field.path) ? '☑' : '☐' }}</span>
                  <span class="topic-field__path">{{ field.path }}</span>
                  <span class="topic-field__type">{{ field.type }}</span>
                </div>
              </template>
              <p class="topic-picker__label">{{ selected.node.topic.example ? 'Example' : 'Latest message' }}</p>
              <pre class="topic-picker__sample">{{ selected.node.topic.sample || '(empty)' }}</pre>
            </template>
            <p v-else class="topic-picker__label">Folder: matches every topic under it.</p>
          </div>
        </div>
        <div class="modal-footer">
          <AppButton variant="secondary" tabindex="-1" @click="close">Cancel</AppButton>
          <AppButton
            variant="primary"
            tabindex="-1"
            :class="{ 'topic-picker__use--active': pane === 'details' && detailIndex === fields.length }"
            :disabled="!result"
            @click="use"
          >{{ selected && !selected.node.topic ? 'Use whole folder' : 'Use topic' }}</AppButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.topic-picker { width: min(860px, 92vw); max-width: none; }
.topic-picker__header { display: flex; align-items: center; justify-content: space-between; gap: var(--spacing-sm); }
.topic-picker__error { margin: 0; padding: var(--spacing-sm) var(--spacing-md); color: var(--danger); font-size: var(--font-size-sm); }
.topic-picker__body { display: flex; min-height: 0; height: min(56vh, 480px); }
.topic-picker__tree { flex: 1 1 45%; min-width: 0; overflow: auto; padding: var(--spacing-sm); border-right: 1px solid var(--border); }
.topic-picker__details { flex: 1 1 55%; min-width: 0; overflow-y: auto; padding: var(--spacing-md); font-size: var(--font-size-sm); }
.topic-picker__path { font-family: var(--font-mono); font-size: var(--font-size-md); color: var(--text-primary); overflow-wrap: anywhere; }
.topic-picker__meta { margin-top: var(--spacing-sm); }
.topic-picker__label { margin: var(--spacing-md) 0 var(--spacing-xs); color: var(--text-secondary); }
.topic-picker__sample { margin: 0; padding: var(--spacing-sm); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-tertiary); color: var(--text-secondary); font-family: var(--font-mono); font-size: var(--font-size-sm); white-space: pre-wrap; overflow-wrap: anywhere; }
.topic-picker__use--active { outline: 2px solid var(--accent); outline-offset: 2px; }
.topic-row, .topic-field { display: flex; align-items: center; gap: var(--spacing-xs); padding: var(--spacing-xs) var(--spacing-sm); border: 1px solid transparent; border-radius: var(--radius-sm); font-size: var(--font-size-sm); cursor: pointer; user-select: none; }
.topic-row:hover, .topic-row--selected, .topic-field:hover { background: var(--bg-tertiary); }
.topic-row--active, .topic-field--active { border-color: var(--accent); }
.topic-row__caret { flex: 0 0 1em; color: var(--text-secondary); }
.topic-row__name { color: var(--text-secondary); white-space: nowrap; }
.topic-row__name--topic { color: var(--text-primary); }
.topic-field__path { flex: 1; min-width: 0; font-family: var(--font-mono); color: var(--accent); overflow-wrap: anywhere; }
.topic-field__type { color: var(--text-secondary); }
</style>
