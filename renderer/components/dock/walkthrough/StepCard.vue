<script setup lang="ts">
import type { WalkthroughStep } from '../../../../src/types/walkthrough.js';

defineProps<{ step: WalkthroughStep; slide?: boolean }>();
</script>

<template>
  <footer :class="{ slide }" aria-live="polite">
    <strong v-if="slide">{{ step.label }}</strong>
    <div><small>{{ slide ? 'Path' : 'How I got here' }}</small>{{ step.path }}</div>
    <div>
      <small>{{ slide ? 'Check' : "What I'm showing" }}</small>
      <b v-if="!slide">{{ step.label }}</b> {{ step.intent }}
    </div>
    <div>
      <small>{{ slide ? 'Verdict' : 'Outcome' }}</small>
      <b class="badge" :class="step.outcome">{{ step.seeding ? 'seeding' : step.outcome }}</b> {{ step.note }}
    </div>
  </footer>
</template>

<style scoped src="./outcomes.css"></style>
<style scoped>
footer {
  display: grid;
  grid-template-columns: 1fr 1.3fr 1fr;
  align-items: start;
  gap: 2cqw;
  padding: 1em 3%;
  line-height: 1.4;
  background: var(--bg-secondary);
  font-size: clamp(18px, 2cqw, 32px);
  border-top: 1px solid var(--border);
}
small {
  display: block;
  margin-bottom: .4em;
  font-size: .75em;
  font-weight: bold;
  text-transform: uppercase;
  letter-spacing: .06em;
  color: var(--accent);
}
.slide {
  grid-template-columns: 1fr;
  align-content: center;
  padding: 0;
  border: none;
  background: transparent;
}
.slide strong { font-size: 1.5em; line-height: 1.15; }
.slide div {
  background: var(--bg-secondary);
  padding: .7em;
  border: 1px solid var(--border);
  border-radius: .6em;
}
@container (max-width: 600px) {
  footer { grid-template-columns: 1fr; }
}
</style>
