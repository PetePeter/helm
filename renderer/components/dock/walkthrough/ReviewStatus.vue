<script setup lang="ts">
import { inject, type ComputedRef } from 'vue';
import type { WalkthroughStep } from '../../../../src/types/walkthrough.js';

defineProps<{ step: WalkthroughStep }>();
const review = inject<(id: string, value: string) => void>('reviewStep');
const ended = inject<ComputedRef<boolean>>('walkthroughEnded');
</script>

<template>
  <select v-if="review && ended === false" class="badge" :class="step.verdict ?? step.outcome"
          :aria-label="'Reviewer verdict for ' + step.label" :value="step.verdict ?? 'reset'"
          @change="review(step.id, ($event.target as HTMLSelectElement).value)">
    <option value="reset">{{ step.verdict ? 'Reset to ' : '' }}{{ step.outcome }}</option>
    <option value="pass">Pass</option>
    <option value="fail">Fail</option>
  </select>
  <b v-else class="badge" :class="step.verdict ?? step.outcome">{{ step.verdict ?? step.outcome }}</b>
  <small v-if="step.verdict"> Reviewer · Agent {{ step.outcome }}</small>
  <small v-if="step.seeding"> seeding</small>
</template>

<style scoped src="./outcomes.css"></style>
