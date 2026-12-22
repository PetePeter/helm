<script setup lang="ts">
import { onMounted } from 'vue';
import { useAutoMemoryStore } from '../../../stores/auto-memory.js';
import SuggestionLearningSection from './SuggestionLearningSection.vue';
import ToggleRow from '../primitives/ToggleRow.vue';

const store = useAutoMemoryStore();

onMounted(() => { void store.load(); });
</script>

<template>
  <div class="settings-auto-memory-panel settings-sections">
    <div class="settings-panel__header settings-span">
      <span class="settings-panel__title">Auto memory</span>
    </div>

    <div class="settings-help settings-span">
      <p>Choose when Helm suggests existing memories and reminds sessions to save ideas.</p>
    </div>

    <ToggleRow
      class="auto-memory-setting"
      label="Auto-recall: hint at related memories when you send a prompt"
      :model-value="store.settings.autoRecall"
      @update:model-value="store.save({ autoRecall: $event })"
    />

    <ToggleRow
      class="auto-memory-setting"
      label="Idea prompts: remind sessions to save curiosities and inspiration as ideas"
      :model-value="store.settings.ideaPrompt"
      @update:model-value="store.save({ ideaPrompt: $event })"
    />

    <SuggestionLearningSection />

    <span v-if="store.error" class="auto-memory-note settings-span">{{ store.error }}</span>
  </div>
</template>

<style scoped>
.auto-memory-setting {
  padding: var(--spacing-sm) 0;
}

.auto-memory-note {
  display: block;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}
</style>
