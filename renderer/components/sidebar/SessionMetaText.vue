<script setup lang="ts">
/** A session row's own line (mission, else title), shared by the session list and the Factory pane. */
defineProps<{ text: string }>();
</script>

<template>
  <span class="session-meta" :title="text || undefined">{{ text || '\u00a0' }}</span>
</template>

<style scoped>
/* Wraps so the whole mission reads; capped at three lines with an ellipsis (full text on hover) — never a marquee. */
.session-meta {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  white-space: normal;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  overflow: hidden;
}
</style>
