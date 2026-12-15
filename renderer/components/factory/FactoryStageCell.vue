<script setup lang="ts">
/**
 * One lane × stage cell. The only place that decides how a cell renders its
 * cards, so an overflow strategy for busy cells changes here alone.
 * For now every card renders, uncapped, and the cell grows to fit.
 */
import FactoryCard from './FactoryCard.vue';
import type { BoardCard } from '../../factory/factory-board.js';
import type { MemberSessionView } from '../../factory/factory-tree.js';
import type { FactorySessionView } from '../../factory/factory-navigator.js';

defineProps<{
  cards: readonly BoardCard[];
  views: ReadonlyMap<string, MemberSessionView>;
  activeSessionId: string | null;
  previewSource?: (sessionId: string) => string[];
}>();

const emit = defineEmits<{ open: [sessionId: string, view: FactorySessionView] }>();
</script>

<template>
  <div class="factory-stage-cell" role="cell">
    <FactoryCard
      v-for="card in cards"
      :key="card.key"
      :card="card"
      :view="card.owner && views.get(card.owner.member.sessionId)"
      :active="!!card.owner && card.owner.member.sessionId === activeSessionId"
      :preview-source="previewSource"
      @open="(id, view) => emit('open', id, view)"
    />
  </div>
</template>

<style scoped>
.factory-stage-cell {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}
</style>
