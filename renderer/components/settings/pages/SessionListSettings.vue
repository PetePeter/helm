<script setup lang="ts">
/**
 * SessionListSettings.vue: Session List display settings (PTY preview height).
 */
import { computed } from 'vue';
import { sessionsState } from '../../../screens/sessions-state.js';
import { setSessionPreviewLines, setSessionPreviewMinWidth } from '../../../screens/sessions.js';
import {
  isSessionPreviewLines,
  previewLinesLabel,
  resolveSessionPreviewLines,
  resolveSessionPreviewMinWidth,
  SESSION_PREVIEW_MIN_WIDTH_OPTIONS,
  SESSION_PREVIEW_LINE_OPTIONS,
} from '../../../session-preview-lines.js';

const lines = computed(() => resolveSessionPreviewLines(sessionsState.groupPrefs));
const minWidth = computed(() => resolveSessionPreviewMinWidth(sessionsState.groupPrefs));
/** The stored width is offered even when it is not one of the presets. */
const widthOptions = computed(() => [...new Set([...SESSION_PREVIEW_MIN_WIDTH_OPTIONS, minWidth.value])].sort((a, b) => a - b));

function onWidthChange(event: Event): void {
  void setSessionPreviewMinWidth(Number((event.target as HTMLSelectElement).value));
}

function onChange(event: Event): void {
  const value = Number((event.target as HTMLSelectElement).value);
  if (isSessionPreviewLines(value)) void setSessionPreviewLines(value);
}
</script>

<template>
  <div class="settings-session-list-panel">
    <div class="settings-panel__header">
      <span class="settings-panel__title">Session List</span>
    </div>

    <div class="settings-help">
      <p><strong>Preview lines</strong> shows the last lines of each session's terminal beside its row.
        It appears only while the list is at least <strong>Show preview from</strong> wide; narrower lists use compact rows with no preview.
        It is read-only: clicking a row still just selects the session.</p>
      <p>Choose <strong>Off</strong> to keep rows compact at every width.</p>
    </div>

    <label class="session-list-setting">
      <span>Preview lines</span>
      <select class="app-select app-select--secondary app-select--sm focusable" :value="lines" @change="onChange">
        <option v-for="n in SESSION_PREVIEW_LINE_OPTIONS" :key="n" :value="n">{{ previewLinesLabel(n) }}</option>
      </select>
    </label>

    <label class="session-list-setting">
      <span>Show preview from</span>
      <select class="app-select app-select--secondary app-select--sm focusable" :value="minWidth" :disabled="lines === 0" @change="onWidthChange">
        <option v-for="px in widthOptions" :key="px" :value="px">{{ px }}px list width</option>
      </select>
    </label>
  </div>
</template>

<style scoped>
.session-list-setting {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: var(--spacing-sm) 0;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
}
</style>
