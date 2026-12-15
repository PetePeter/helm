<script setup lang="ts">
/** One sequence across the board: its head (SM row or title) and a cell per stage. */
import FactoryStageCell from './FactoryStageCell.vue';
import FactoryMemberRow from './FactoryMemberRow.vue';
import { BOARD_STAGES, type BoardLane } from '../../factory/factory-board.js';
import type { MemberSessionView } from '../../factory/factory-tree.js';
import type { FactorySessionView } from '../../factory/factory-navigator.js';

defineProps<{
  lane: BoardLane;
  views: ReadonlyMap<string, MemberSessionView>;
  activeSessionId: string | null;
  previewSource?: (sessionId: string) => string[];
}>();

const emit = defineEmits<{ open: [sessionId: string, view: FactorySessionView] }>();
const forward = (id: string, view: FactorySessionView) => emit('open', id, view);
</script>

<template>
  <div class="factory-lane" role="row" :aria-label="lane.title">
    <div class="factory-lane__head" role="rowheader">
      <div class="factory-lane__title">
        <span class="factory-lane__name">{{ lane.title }}</span>
        <span class="factory-lane__count">{{ lane.merged }}/{{ lane.total }}</span>
      </div>
      <div class="factory-lane__progress" aria-hidden="true">
        <span class="factory-lane__fill" :style="{ width: `${lane.total ? (lane.merged / lane.total) * 100 : 0}%` }" />
      </div>
      <FactoryMemberRow
        v-if="lane.manager && views.get(lane.manager.member.sessionId)"
        :row="lane.manager"
        :view="views.get(lane.manager.member.sessionId)!"
        :active="lane.manager.member.sessionId === activeSessionId"
        @open="forward"
      />
    </div>
    <FactoryStageCell
      v-for="stage in BOARD_STAGES"
      :key="stage"
      :cards="lane.columns[stage]"
      :views="views"
      :active-session-id="activeSessionId"
      :preview-source="previewSource"
      @open="forward"
    />
  </div>
</template>

<style scoped>
.factory-lane {
  display: grid;
  grid-template-columns: var(--board-columns);
  gap: var(--spacing-sm);
  padding: var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
}
/* The head stays put while the board scrolls sideways. */
.factory-lane__head {
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}
.factory-lane__title {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--spacing-sm);
}
.factory-lane__name { font-size: var(--font-size-md); font-weight: 600; color: var(--text-primary); }
.factory-lane__count { font-size: var(--font-size-sm); color: var(--text-secondary); }
.factory-lane__progress {
  height: 4px;
  border-radius: 2px;
  background: var(--bg-tertiary);
  overflow: hidden;
}
.factory-lane__fill { display: block; height: 100%; background: var(--status-coding); }
</style>
