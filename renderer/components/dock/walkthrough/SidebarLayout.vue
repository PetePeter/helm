<script setup lang="ts">
import { computed } from 'vue';
import type { WalkthroughStep } from '../../../../src/types/walkthrough.js';
import StepCard from './StepCard.vue';

const props = defineProps<{ steps: WalkthroughStep[]; step: WalkthroughStep }>();
defineEmits<{ jump: [id: string] }>();

function suffix(index: number): string {
  return (index >= 26 ? suffix(Math.floor(index / 26) - 1) : '') + String.fromCharCode(97 + index % 26);
}

// Subcases may arrive after later main steps have already been published.
const rows = computed(() => {
  const groups = new Map<string | undefined, WalkthroughStep[]>();
  for (const step of props.steps) {
    const siblings = groups.get(step.parentStepId) ?? [];
    siblings.push(step);
    groups.set(step.parentStepId, siblings);
  }
  const result: { item: WalkthroughStep; number: string }[] = [];
  function visit(parent?: string, prefix = '') {
    groups.get(parent)?.forEach((item, index) => {
      const number = prefix ? prefix + suffix(index) : String(index + 1);
      result.push({ item, number });
      visit(item.id, number);
    });
  }
  visit();
  return result;
});
</script>

<template>
  <section class="sidebar-layout">
    <div class="preview">
      <slot />
      <StepCard :step="step" />
    </div>
    <nav aria-label="Steps">
      <strong>Steps</strong>
      <button v-for="{ item, number } in rows" :key="item.id" type="button"
              :class="{ subcase: item.parentStepId }"
              :aria-current="item.id === step.id ? 'step' : undefined" @click="$emit('jump', item.id)">
        <span>{{ number }} · {{ item.label }}</span>
        <b class="badge" :class="item.outcome">{{ item.outcome }}</b>
      </button>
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
button[aria-current] {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-secondary));
}
.subcase { margin-inline-start: 1.2em; }
@container (max-width: 640px) {
  .sidebar-layout { grid-template-columns: 1fr; grid-template-rows: minmax(200px, 3fr) minmax(140px, 2fr); }
}
</style>
