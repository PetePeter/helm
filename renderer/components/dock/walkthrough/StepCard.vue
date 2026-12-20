<script setup lang="ts">
import { computed } from 'vue';
import ReviewStatus from './ReviewStatus.vue';
import { renderStepMarkdown } from '../../../artifacts/render-artifact.js';
import { stepDescription, type WalkthroughStep } from '../../../../src/types/walkthrough.js';

const props = defineProps<{ step: WalkthroughStep; slide?: boolean }>();
const description = computed(() => renderStepMarkdown(stepDescription(props.step)));
</script>

<template>
  <footer :class="{ slide }" aria-live="polite">
    <h3>{{ step.label }}</h3>
    <div v-if="description" :key="step.id" class="description" v-html="description" />
    <div class="observation">
      <ReviewStatus :step="step" />
      <small v-if="step.note.trim()">{{ step.note }}</small>
    </div>
  </footer>
</template>

<style scoped>
footer {
  min-width: 0;
  display: grid;
  gap: .35em;
  padding: .8em 3%;
  line-height: 1.4;
  background: var(--bg-secondary);
  font-size: clamp(16px, 1.6cqw, 24px);
  border-top: 1px solid var(--border);
  overflow-wrap: anywhere;
}
h3 { margin: 0; font-size: 1.2em; line-height: 1.25; max-height: 3.75em; overflow: auto; }
.description { max-height: min(28vh, 9em); overflow: auto; }
.description :deep(p) { margin: 0; }
.description :deep(p + p) { margin-top: .4em; }
.description :deep(pre) { white-space: pre-wrap; }
.observation { display: flex; align-items: center; flex-wrap: wrap; gap: .5em; }
.observation small { min-width: 0; max-height: 4.2em; overflow: auto; white-space: pre-wrap; }
.slide {
  align-self: center;
  padding: 0;
  border: none;
  background: transparent;
}
.slide .description { max-height: 50vh; }
</style>
