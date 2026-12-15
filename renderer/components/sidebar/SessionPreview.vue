<script setup lang="ts">
/**
 * A session's passive PTY tail: read-only, never focused, clicks fall through.
 * Shared by the Session List row and the Factory board card.
 */
defineProps<{
  /** The tail; null shows the dashed placeholder instead. */
  lines: readonly string[] | null;
  /** Shown when the tail is empty. */
  emptyText?: string;
  placeholder?: string;
}>();
</script>

<template>
  <div v-if="lines" class="session-preview">
    <span v-for="(line, index) in lines" :key="index" class="session-preview__line">{{ line }}</span>
    <span v-if="lines.length === 0" class="session-preview__line">{{ emptyText ?? 'No output yet' }}</span>
  </div>
  <div v-else class="session-preview session-preview--none">{{ placeholder }}</div>
</template>

<style scoped>
/* Constant mid grey — no fade, no brighter last line. The
   box is at least the configured number of lines tall and stretches to the
   info cell when that is taller. */
.session-preview {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  justify-content: flex-start;
  min-width: 0;
  min-height: calc(var(--session-preview-lines, 3) * 12px + 8px);
  padding: 4px 6px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  font: var(--font-size-xs)/12px var(--font-mono);
  color: var(--text-secondary);
  pointer-events: none;
  user-select: none;
}
.session-preview__line {
  display: block;
  white-space: pre;
  overflow: hidden;
  text-overflow: clip;
}
/* A row with nothing to tail still holds the column, quietly. */
.session-preview--none {
  justify-content: center;
  background: none;
  border-style: dashed;
  font-family: inherit;
  font-size: var(--font-size-sm);
}
</style>
