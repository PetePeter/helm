<script setup lang="ts">
/**
 * One SM's band across the board: its head cell (SM row, progress, ASK, the
 * Queued / Done counters into plan mode) and a FactoryStageCell per stage.
 */
import AppButton from '../common/AppButton.vue';
import Badge from '../common/Badge.vue';
import FactoryMemberRow from './FactoryMemberRow.vue';
import FactoryStageCell from './FactoryStageCell.vue';
import { BOARD_STAGES, type BoardLane } from '../../factory/factory-board.js';
import { floorFocusId } from '../../factory/factory-floor-nav.js';
import type { MemberSessionView } from '../../factory/factory-tree.js';
import type { FactorySessionView } from '../../factory/factory-navigator.js';

defineProps<{
  lane: BoardLane;
  views: ReadonlyMap<string, MemberSessionView>;
  activeSessionId: string | null;
  previewSource?: (sessionId: string) => string[];
}>();

const emit = defineEmits<{
  open: [sessionId: string, view: FactorySessionView];
  /** Show the lane's plans in plan mode (Queued / Done counters). */
  openPlans: [lane: BoardLane];
  /** Ask to take the lane's sequence off the factory. */
  remove: [lane: BoardLane];
}>();
const forward = (id: string, view: FactorySessionView) => emit('open', id, view);
</script>

<template>
  <div class="factory-lane" role="row" :aria-label="lane.title">
    <div class="factory-lane__head" :class="{ 'factory-lane__head--asking': lane.asking }" role="rowheader">
      <div class="factory-lane__title">
        <span class="factory-lane__name">{{ lane.title }}</span>
        <Badge v-if="lane.asking" tone="warn">ASK</Badge>
        <Badge v-if="lane.conflict" tone="error" :title="`Conflicts with the target in ${lane.conflict.join(', ')}`">Conflict</Badge>
        <span class="factory-lane__count">{{ lane.done.length }}/{{ lane.total }}</span>
        <AppButton
          v-if="lane.removable"
          variant="ghost"
          size="sm"
          class="focusable"
          :data-focus-id="floorFocusId.laneRemove(lane.id)"
          :aria-label="`Remove ${lane.title} from this factory`"
          title="Remove this sequence from the factory"
          @click="emit('remove', lane)"
        >✕</AppButton>
      </div>
      <div class="factory-lane__progress" aria-hidden="true">
        <span class="factory-lane__fill" :style="{ width: `${lane.total ? (lane.done.length / lane.total) * 100 : 0}%` }" />
      </div>
      <FactoryMemberRow
        v-if="lane.manager && views.get(lane.manager.member.sessionId)"
        :row="lane.manager"
        :view="views.get(lane.manager.member.sessionId)!"
        :active="lane.manager.member.sessionId === activeSessionId"
        @open="forward"
      />
      <span v-else-if="!lane.manager" class="factory-lane__waiting">Waiting for a sequence manager</span>
      <div class="factory-lane__counters">
        <AppButton
          variant="ghost"
          size="sm"
          class="focusable"
          :data-focus-id="floorFocusId.laneQueued(lane.id)"
          :disabled="!lane.dirPath"
          @click="emit('openPlans', lane)"
        >Queued {{ lane.queued.length }}</AppButton>
        <AppButton
          variant="ghost"
          size="sm"
          class="focusable"
          :data-focus-id="floorFocusId.laneDone(lane.id)"
          :disabled="!lane.dirPath"
          @click="emit('openPlans', lane)"
        >Done {{ lane.done.length }}</AppButton>
      </div>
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
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
  padding: var(--spacing-xs);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
}
/* The ask highlights the SM's head cell only, never the whole band. */
.factory-lane__head--asking {
  border-color: var(--status-blocked);
  background: color-mix(in srgb, var(--status-blocked) 9%, var(--bg-secondary));
}
.factory-lane__title {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
}
.factory-lane__name { flex: 1; min-width: 0; font-size: var(--font-size-md); font-weight: 600; color: var(--text-primary); }
.factory-lane__count { font-size: var(--font-size-sm); color: var(--text-secondary); }
.factory-lane__waiting { font-size: var(--font-size-sm); color: var(--text-secondary); }
.factory-lane__progress {
  height: 4px;
  border-radius: 2px;
  background: var(--bg-tertiary);
  overflow: hidden;
}
.factory-lane__fill { display: block; height: 100%; background: var(--status-coding); }
.factory-lane__counters { display: flex; gap: var(--spacing-xs); }
</style>
