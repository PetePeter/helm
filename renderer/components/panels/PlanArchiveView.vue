<script setup lang="ts">
/**
 * Read-only Archive view: plans and sequences archived for this directory's
 * project. Search by P-number or title; select a row (click / A / Enter) to
 * show its body, B or the same key collapses it.
 */
import { nextTick, onMounted, onUnmounted, watch } from 'vue';
import { formatDate } from '../../utils/date-format.js';
import { eventsClient } from '../../ipc/clients.js';
import {
  archiveState, collapseArchiveRow, loadArchive, moveArchiveSelection, setArchiveQuery, toggleArchiveRow, visibleArchiveRows,
} from '../../plans/plan-archive-state.js';

const props = defineProps<{ dirPath: string }>();

const KIND_LABEL = { plan: 'Plan', sequence: 'Sequence', context: 'Context' } as const;

let offPlanChanged: (() => void) | undefined;
onMounted(() => {
  // Context changes are forwarded as plan:changed too.
  offPlanChanged = eventsClient.onPlanChanged?.(() => { if (props.dirPath) void loadArchive(props.dirPath); });
});
onUnmounted(() => offPlanChanged?.());
watch(() => props.dirPath, (dir) => { if (dir) void loadArchive(dir); }, { immediate: true });

watch(() => archiveState.selectedId, async (id) => {
  if (!id) return;
  await nextTick();
  document.querySelector(`.pa-row[data-archive-id="${CSS.escape(id)}"]`)?.scrollIntoView?.({ block: 'nearest' });
});

const ARROWS: Record<string, 'up' | 'down'> = { ArrowUp: 'up', ArrowDown: 'down' };
function onKeydown(event: KeyboardEvent): void {
  const dir = ARROWS[event.key];
  if (dir) { event.preventDefault(); moveArchiveSelection(dir); }
  else if (event.key === 'Enter') { event.preventDefault(); toggleArchiveRow(); }
  else if (event.key === 'Escape' && collapseArchiveRow()) { event.preventDefault(); event.stopPropagation(); }
}
</script>

<template>
  <div class="pa" tabindex="0" @keydown="onKeydown">
    <div class="pa-toolbar">
      <input
        class="pa-search"
        type="search"
        placeholder="Search P-number or title…"
        aria-label="Search archive by P-number or title"
        :value="archiveState.query"
        @input="setArchiveQuery(($event.target as HTMLInputElement).value)"
        @keydown.stop
        @keydown.esc.prevent="setArchiveQuery('')"
      />
      <span class="pa-count">{{ visibleArchiveRows.length }} / {{ archiveState.rows.length }}</span>
    </div>
    <p v-if="archiveState.error" class="pa-empty">{{ archiveState.error }}</p>
    <p v-else-if="archiveState.rows.length === 0 && !archiveState.loading" class="pa-empty">Nothing archived</p>
    <p v-else-if="visibleArchiveRows.length === 0 && !archiveState.loading" class="pa-empty">No archived items match.</p>
    <ul v-else class="pa-list" role="listbox" aria-label="Archived items">
      <li
        v-for="row in visibleArchiveRows"
        :key="row.id"
        class="pa-row"
        :class="{ 'pa-row--selected': row.id === archiveState.selectedId, 'pa-row--expanded': row.id === archiveState.expandedId }"
        :data-archive-id="row.id"
        role="option"
        :aria-selected="row.id === archiveState.selectedId"
        :aria-expanded="row.id === archiveState.expandedId"
        @click="toggleArchiveRow(row.id)"
      >
        <div class="pa-row__head">
          <span class="pa-kind">{{ KIND_LABEL[row.kind] }}</span>
          <span class="pa-id">{{ row.humanId ?? '' }}</span>
          <span class="pa-title">{{ row.title }}</span>
          <span v-if="row.rejectedAt" class="pa-rejected">Rejected</span>
          <span class="pa-date" title="Archived">{{ formatDate(row.archivedAt) }}</span>
        </div>
        <div v-if="row.rejectedAt && row.rejectionReason" class="pa-rejection-reason">Reason: {{ row.rejectionReason }}</div>
        <pre v-if="row.id === archiveState.expandedId" class="pa-body" @click.stop>{{ row.body || '(empty)' }}</pre>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.pa { display: flex; flex-direction: column; flex: 1; min-height: 0; outline: none; }
.pa-toolbar { display: flex; align-items: center; gap: var(--spacing-sm); padding: var(--spacing-sm); border-bottom: 1px solid var(--border); }
.pa-search {
  width: 240px; padding: 2px 6px; font-size: var(--font-size-xs); color: var(--text-primary);
  background: var(--bg-primary); border: 1px solid var(--border); border-radius: var(--radius-sm);
}
.pa-search:focus-visible { outline: none; border-color: var(--accent); }
.pa-count { color: var(--text-dim); font-size: var(--font-size-xs); }
.pa-empty { color: var(--text-secondary); padding: var(--spacing-md); }
.pa-list { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 0; }
.pa-row { border-bottom: 1px solid var(--border); cursor: pointer; font-size: var(--font-size-sm); }
.pa-row:hover { background: var(--bg-hover); }
.pa-row--selected { background: var(--accent-tint); box-shadow: var(--focus-ring); }
.pa-row__head { display: flex; align-items: center; gap: var(--spacing-sm); padding: 5px var(--spacing-sm); }
.pa-rejected { flex: none; color: var(--text-secondary); font-size: var(--font-size-xs); }
.pa-rejection-reason {
  padding: 0 var(--spacing-sm) var(--spacing-sm); color: var(--text-secondary); font-size: var(--font-size-xs);
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.pa-kind {
  flex: none; width: 72px; text-align: center; font-size: var(--font-size-xs); padding: 1px 6px; border-radius: var(--radius-sm);
  background: var(--bg-tertiary); border: 1px solid var(--border); color: var(--text-secondary);
}
.pa-id { color: var(--text-secondary); font-family: var(--font-mono); font-size: var(--font-size-sm); width: 56px; flex: none; }
.pa-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }
.pa-date { flex: none; color: var(--text-dim); font-family: var(--font-mono); font-size: var(--font-size-sm); }
.pa-body {
  margin: 0 var(--spacing-sm) var(--spacing-sm); padding: var(--spacing-sm); white-space: pre-wrap; word-break: break-word;
  font-family: var(--font-mono); font-size: var(--font-size-sm); color: var(--text-secondary);
  background: var(--bg-primary); border: 1px solid var(--border); border-radius: var(--radius-sm);
  max-height: 320px; overflow-y: auto; cursor: default;
}
</style>
