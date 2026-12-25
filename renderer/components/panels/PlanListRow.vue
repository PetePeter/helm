<script setup lang="ts">
/**
 * One plan row of the planner list, shared by Outline and Status modes:
 * sequence bar, status dot, id, title, blocked reason, blocker chips and the
 * unblocks count. Takes everything in one `row` object and no slots: the list
 * passes the same object again while nothing in it changed, and only then can
 * Vue skip the row. Team names are read live by the badge.
 */
import PlanTeamBadge from '../common/PlanTeamBadge.vue';
import { getDisplayTitle } from '../../types.js';
import { PLAN_SIZE_EFFORT } from '../../../src/types/plan.js';
import { getPlanStatusColor } from '../../state-colors.js';
import type { PlanRow } from '../../plans/plan-list-model.js';

defineProps<{ row: PlanRow }>();
const emit = defineEmits<{ select: [id: string]; edit: [id: string]; toggleFold: [id: string] }>();
</script>

<template>
  <div
    class="pl-row"
    :class="row.rowClass"
    :style="row.outline?.depth ? { paddingLeft: `calc(var(--spacing-sm) + ${row.outline.depth * 20}px)` } : undefined"
    role="treeitem"
    :aria-selected="row.selected"
    :aria-expanded="row.outline?.foldable ? !row.outline.folded : undefined"
    :data-plan-id="row.item.id"
    @click="emit('select', row.item.id)"
    @dblclick="emit('edit', row.item.id)"
  >
    <span v-if="row.sequence" class="pl-row__seqbar" :style="{ background: row.sequence.color }"></span>
    <template v-if="row.outline">
      <button v-if="row.outline.foldable" class="pl-fold" :aria-label="row.outline.folded ? 'Unfold' : 'Fold'" @click.stop="emit('toggleFold', row.item.id)">{{ row.outline.folded ? '▸' : '▾' }}</button>
      <span v-else class="pl-fold pl-fold--blank"></span>
    </template>
    <span class="pl-dot" :style="{ background: getPlanStatusColor(row.item.status) }"></span>
    <span class="pl-id">{{ row.item.humanId }}</span>
    <span v-if="row.item.size" class="pl-size" :title="`Size ${row.item.size}: ${PLAN_SIZE_EFFORT[row.item.size]}`">{{ row.item.size }}</span>
    <span class="pl-title">{{ getDisplayTitle(row.item.title, row.item.type) }}</span>
    <span v-if="row.item.status === 'blocked' && row.item.stateInfo" class="pl-why">— {{ row.item.stateInfo }}</span>
    <PlanTeamBadge :plan="row.item" class="pl-team" />
    <span v-if="!row.outline && row.sequence" class="pl-pill" :style="{ color: row.sequence.color, borderColor: row.sequence.color }">{{ row.sequence.title }}</span>
    <template v-if="row.outline">
      <span v-if="row.outline.alsoAfter" class="pl-also">also after {{ row.outline.alsoAfter }}</span>
      <span v-if="row.outline.folded" class="pl-count">{{ row.outline.hidden }} hidden · {{ row.outline.hiddenOpen }} open<span v-if="row.outline.holdsSelection" class="pl-inside"> ◆ selection inside</span></span>
    </template>
    <span v-for="chip in row.chips" :key="chip.id" class="pl-dep" :class="chip.done ? 'pl-dep--done' : 'pl-dep--open'" :title="`Waits on ${chip.title}`">
      ⟵ {{ chip.label }}<template v-if="chip.crossSequence"> · <span :style="{ color: chip.crossSequence.color }">{{ chip.crossSequence.title }}</span></template>
    </span>
    <span v-if="row.unblocks" class="pl-dep" title="Plans this unblocks">→ {{ row.unblocks }}</span>
  </div>
</template>

<style scoped>
.pl-size { flex-shrink: 0; padding: 0 5px; border: 1px solid var(--border); border-radius: var(--radius-sm, 3px); color: var(--text-secondary); font-size: var(--font-size-xs, 11px); font-weight: 600; }
.pl-row { position: relative; display: flex; align-items: center; gap: var(--spacing-sm); padding: 5px var(--spacing-sm); border-bottom: 1px solid var(--border); cursor: pointer; font-size: var(--font-size-sm); }
.pl-row:hover { background: var(--bg-hover); }
.pl-row--selected { background: var(--accent-tint); box-shadow: var(--focus-ring); }
.pl-row--up { box-shadow: inset 3px 0 0 var(--status-ready); }
.pl-row--down { box-shadow: inset 3px 0 0 var(--warning); }
/* Out-of-focus rows under the lens stay full white: the focus rows are marked, the rest is not dimmed (user request). */
.pl-row--done .pl-title { text-decoration: line-through; color: var(--text-dim); }
.pl-row__seqbar { position: absolute; left: 0; top: 0; bottom: 0; width: 3px; }
.pl-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.pl-id { color: var(--text-secondary); font-family: var(--font-mono); font-size: 12px; width: 56px; flex: none; }
.pl-title { flex: 1; color: var(--text-primary); min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pl-why { color: var(--warning); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 30%; }
.pl-team { max-width: 30%; }
.pl-dep { font-family: var(--font-mono); font-size: 11px; padding: 1px 6px; border-radius: 3px; background: var(--bg-tertiary); border: 1px solid var(--border); color: var(--text-secondary); flex: none; white-space: nowrap; }
.pl-dep--open { color: var(--warning); }
.pl-dep--done { color: var(--status-ready); }
.pl-pill { font-size: 11px; padding: 1px 7px; border-radius: 9px; border: 1px solid; flex: none; white-space: nowrap; }
</style>
