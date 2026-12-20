<script setup lang="ts">
import type { WalkthroughStep } from '../../../../src/types/walkthrough.js';
import StepCard from './StepCard.vue';

defineProps<{ steps: WalkthroughStep[]; step: WalkthroughStep }>();
</script>

<template>
  <section class="slide-layout">
    <div class="screenshot"><slot /></div>
    <StepCard :step="step" slide />
    <ol aria-label="Step outcomes">
      <li v-for="item in steps" :key="item.id" :class="(item.verdict ?? item.outcome)"
          :data-outcome="(item.verdict ?? item.outcome)" :aria-current="item.id === step.id ? 'step' : undefined"
          :aria-label="item.label + ' · ' + (item.verdict ?? item.outcome)" :title="item.label + ' · ' + (item.verdict ?? item.outcome)" />
    </ol>
  </section>
</template>

<style scoped src="./outcomes.css"></style>
<style scoped>
.slide-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
  grid-template-rows: 1fr auto;
  gap: 3cqw;
  padding: 3cqw 5cqw;
  overflow: auto;
}
.screenshot { display: grid; grid-template-rows: minmax(160px, 1fr); }
ol {
  grid-column: 1 / -1;
  display: flex;
  gap: .5cqw;
  list-style: none;
  padding: 4px;
  margin: 0;
}
li { flex: 1; height: 10px; border-radius: 5px; background: var(--outcome); }
li[aria-current] { outline: 2px solid var(--accent); outline-offset: 2px; }
@container (max-width: 700px) {
  .slide-layout { grid-template-columns: 1fr; grid-template-rows: minmax(180px, 40%) auto auto; }
}
</style>
