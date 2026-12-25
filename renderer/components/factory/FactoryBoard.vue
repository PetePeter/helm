<script setup lang="ts">
/**
 * The factory floor: column headers, one band per SM, attached ad hoc sessions,
 * and the empty / all-merged states. Layout only — the board model comes from
 * factory-board.ts. One scroll panel for the whole board, both ways.
 */
import { computed } from 'vue';
import EmptyState from '../common/EmptyState.vue';
import FactoryLane from './FactoryLane.vue';
import FactoryMemberRow from './FactoryMemberRow.vue';
import { useSessionPreviews } from '../../composables/useSessionPreviews.js';
import { sessionsState } from '../../screens/sessions-state.js';
import { resolveSessionPreviewLines } from '../../session-preview-lines.js';
import { BOARD_STAGE_LABELS, BOARD_STAGES, boardGridColumns, type BoardLane, type FactoryBoard } from '../../factory/factory-board.js';
import type { MemberSessionView } from '../../factory/factory-tree.js';
import type { FactorySessionView } from '../../factory/factory-navigator.js';

const props = defineProps<{
  board: FactoryBoard;
  views: ReadonlyMap<string, MemberSessionView>;
  activeSessionId: string | null;
}>();

const emit = defineEmits<{
  open: [sessionId: string, view: FactorySessionView];
  openPlans: [lane: BoardLane];
  remove: [lane: BoardLane];
}>();
const forward = (id: string, view: FactorySessionView) => emit('open', id, view);

const { linesFor } = useSessionPreviews();
// Same depth as the session list's previews (Settings → Session list → Preview lines).
const previewSource = (sessionId: string) => linesFor(sessionId, resolveSessionPreviewLines(sessionsState.groupPrefs));
const gridColumns = boardGridColumns();

const stageCounts = computed(() => Object.fromEntries(BOARD_STAGES.map(stage => [
  stage,
  props.board.lanes.reduce((sum, lane) => sum + lane.columns[stage].length, 0),
])));
</script>

<template>
  <div class="factory-board" :style="{ '--board-columns': gridColumns }">
    <EmptyState
      v-if="board.isEmpty && board.hasLanded"
      title="Floor clear"
      hint="Every sequence has landed. A band appears here when the factory manager starts the next one."
      icon="🏭"
    />
    <EmptyState
      v-else-if="board.isEmpty"
      title="Nothing on the floor yet"
      hint="A band appears here for each sequence manager the factory manager starts."
      icon="🏭"
    />
    <template v-else>
      <div v-if="board.allDone" class="factory-board__done" role="status">✓ All merged — every plan on the floor has landed.</div>

      <div v-if="board.lanes.length" class="factory-board__grid" role="table" aria-label="Factory floor">
        <div class="factory-board__columns" role="row">
          <span role="columnheader" class="factory-board__sticky">Sequence manager</span>
          <span v-for="stage in BOARD_STAGES" :key="stage" role="columnheader">
            {{ BOARD_STAGE_LABELS[stage] }} <b>{{ stageCounts[stage] }}</b>
          </span>
        </div>
        <FactoryLane
          v-for="lane in board.lanes"
          :key="lane.id"
          :lane="lane"
          :views="views"
          :active-session-id="activeSessionId"
          :preview-source="previewSource"
          @open="forward"
          @open-plans="lane => emit('openPlans', lane)"
          @remove="lane => emit('remove', lane)"
        />
      </div>

      <section v-if="board.attached.length" class="factory-board__attached" aria-label="Attached sessions">
        <h3 class="factory-board__label">Attached sessions <b>{{ board.attached.length }}</b></h3>
        <template v-for="row in board.attached" :key="row.member.sessionId">
          <FactoryMemberRow
            v-if="views.get(row.member.sessionId)"
            :row="row"
            :view="views.get(row.member.sessionId)!"
            :active="row.member.sessionId === activeSessionId"
            @open="forward"
          />
        </template>
      </section>
    </template>
  </div>
</template>

<style scoped>
.factory-board {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  flex: 1;
  min-height: 0;
  /* Columns keep their minimum width (boardGridColumns); a smaller pane scrolls both ways. */
  overflow: auto;
  padding: var(--spacing-sm) var(--spacing-md);
}
.factory-board__grid {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  /* As wide as the column minimums need, so the grid overflows rather than squashes. */
  min-width: min-content;
}
.factory-board__sticky {
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--bg-primary);
}
.factory-board__columns {
  display: grid;
  grid-template-columns: var(--board-columns);
  gap: var(--spacing-sm);
  padding: 0 var(--spacing-sm);
}
.factory-board__columns,
.factory-board__label {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-weight: 500;
  text-transform: uppercase;
}
.factory-board__columns b,
.factory-board__label b { color: var(--text-primary); }
.factory-board__done {
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--status-coding);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--status-coding) 9%, transparent);
  color: var(--text-primary);
  font-size: var(--font-size-md);
}
.factory-board__attached { display: flex; flex-direction: column; gap: var(--spacing-xs); }
</style>
