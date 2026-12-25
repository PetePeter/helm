<script setup lang="ts">
/** The layout of a setting that is one folder: what it is for, the path, the buttons, and why the last change failed. */
defineProps<{ title: string; path: string; pathClass?: string; off?: boolean; error?: string }>();
</script>

<template>
  <div>
    <div class="settings-panel__header">
      <span class="settings-panel__title">{{ title }}</span>
    </div>
    <div class="settings-help"><slot name="help" /></div>
    <p class="folder-setting__path" :class="[pathClass, { 'folder-setting__path--off': off }]">{{ path }}</p>
    <slot />
    <div class="folder-setting__actions"><slot name="actions" /></div>
    <p v-if="error" class="folder-setting__error" role="alert">{{ error }}</p>
    <slot name="after" />
  </div>
</template>

<style scoped>
.folder-setting__path {
  margin: var(--spacing-sm) 0;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
  user-select: text;
}

.folder-setting__path--off {
  color: var(--text-dim);
}

.folder-setting__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--spacing-sm);
}

.folder-setting__error {
  color: var(--danger);
  font-size: var(--font-size-sm);
}
</style>
