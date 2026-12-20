<script setup lang="ts">
import ReviewStatus from './ReviewStatus.vue';
import { computed } from 'vue';
import { issueLabel, type WalkthroughIssue, type WalkthroughStep } from '../../../../src/types/walkthrough.js';
import { stepRows } from './step-rows.js';
import StepCard from './StepCard.vue';

const props = defineProps<{ issues?: WalkthroughIssue[]; steps: WalkthroughStep[]; step: WalkthroughStep }>();
defineEmits<{ openIssue: [id: string]; jump: [id: string] }>();

const rows = computed(() => stepRows(props.steps));
</script>

<template>
  <section class="sidebar-layout">
    <div class="preview">
      <slot />
      <StepCard :step="step" />
    </div>
    <nav aria-label="Steps">
      <strong v-if="issues?.length">Issues</strong>
      <button v-for="issue in issues" :key="issue.planId" type="button" @click="$emit('openIssue', issue.planId)">
        {{ issueLabel(issue) }}
      </button>
      <strong>Steps</strong>
      <div v-for="{ item, number } in rows" :key="item.id"
              :class="{ subcase: item.parentStepId }"
              :aria-current="item.id === step.id ? 'step' : undefined">
        <button type="button" @click="$emit('jump', item.id)"><span>{{ number }} · {{ item.label }}</span></button>
        <ReviewStatus :step="item" />
      </div>
    </nav>
  </section>
</template>

<style scoped src="./outcomes.css"></style>
<style scoped>
.sidebar-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max(30%, 240px);
  min-height: 0;
}
.preview {
  container-type: inline-size;
  display: grid;
  grid-template-rows: minmax(160px, 1fr) auto;
  overflow: auto;
}
nav {
  display: flex;
  flex-direction: column;
  gap: .6em;
  overflow: auto;
  padding: 1em;
  font-size: clamp(16px, 1.4cqw, 24px);
}
strong { color: var(--accent); text-transform: uppercase; }
button {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: .5em;
  text-align: start;
  font: inherit;
  color: inherit;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: .6em;
  padding: .75em;
  cursor: pointer;
}
button:hover { background: var(--bg-tertiary); }
nav > div { display: flex; align-items: center; flex-wrap: wrap; gap: .5em; }
nav > div button { flex: 1; }
[aria-current] button {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-secondary));
}
.subcase { margin-inline-start: 1.2em; }
@container (max-width: 640px) {
  .sidebar-layout { grid-template-columns: 1fr; grid-template-rows: minmax(200px, 3fr) minmax(140px, 2fr); }
}
</style>
