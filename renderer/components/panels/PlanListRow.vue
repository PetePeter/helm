<script setup lang="ts">
/**
 * One plan row of the planner list, shared by Outline and Status modes:
 * sequence bar, status dot, id, title, blocked reason, blocker chips and the
 * unblocks count. Mode-specific bits (fold arrow, "also after", sequence pill)
 * come in through the `lead` / `extra` slots and `sequencePill`.
 */
import { computed } from 'vue';
import type { PlanItem } from '../../../src/types/plan.js';
import PlanTeamBadge from '../common/PlanTeamBadge.vue';
import { getDisplayTitle } from '../../types.js';
import { PLAN_SIZE_EFFORT } from '../../../src/types/plan.js';
import { getPlanStatusColor } from '../../state-colors.js';
import { sequenceOf, type PlanGraph } from '../../plans/plan-list-model.js';

const props = defineProps<{
  item: PlanItem;
  graph: PlanGraph;
  rowClass: Record<string, boolean>;
  selected: boolean;
  /** Indent in tree levels (Outline). */
  depth?: number;
  /** Show the sequence as a pill (Status) instead of naming it on cross-sequence chips (Outline). */
  sequencePill?: boolean;
  expanded?: boolean;
}>();
const emit = defineEmits<{ select: [id: string]; edit: [id: string] }>();

const sequence = computed(() => sequenceOf(props.graph, props.item.id));
const chips = computed(() => (props.graph.after.get(props.item.id) ?? []).map((id) => {
  const blocker = props.graph.byId.get(id)!;
  const theirs = sequenceOf(props.graph, id);
  return {
    id, label: blocker.humanId ?? id.slice(0, 6), title: blocker.title, done: blocker.status === 'done',
    // Name the other sequence when the dependency leaves this one.
    crossSequence: !props.sequencePill && theirs?.id !== sequence.value?.id
      ? (theirs ?? { title: 'no sequence', color: 'var(--text-secondary)' })
      : null,
  };
}));
const unblocks = computed(() => props.graph.before.get(props.item.id)?.length ?? 0);
</script>

<template>
  <div
    class="pl-row"
    :class="rowClass"
    :style="depth ? { paddingLeft: `calc(var(--spacing-sm) + ${depth * 20}px)` } : undefined"
    role="treeitem"
    :aria-selected="selected"
    :aria-expanded="expanded"
    :data-plan-id="item.id"
    @click="emit('select', item.id)"
    @dblclick="emit('edit', item.id)"
  >
    <span v-if="sequence" class="pl-row__seqbar" :style="{ background: sequence.color }"></span>
    <slot name="lead" />
    <span class="pl-dot" :style="{ background: getPlanStatusColor(item.status) }"></span>
    <span class="pl-id">{{ item.humanId }}</span>
    <span v-if="item.size" class="pl-size" :title="`Size ${item.size}: ${PLAN_SIZE_EFFORT[item.size]}`">{{ item.size }}</span>
    <span class="pl-title">{{ getDisplayTitle(item.title, item.type) }}</span>
    <span v-if="item.status === 'blocked' && item.stateInfo" class="pl-why">— {{ item.stateInfo }}</span>
    <PlanTeamBadge :plan="item" class="pl-team" />
    <span v-if="sequencePill && sequence" class="pl-pill" :style="{ color: sequence.color, borderColor: sequence.color }">{{ sequence.title }}</span>
    <slot name="extra" />
    <span v-for="chip in chips" :key="chip.id" class="pl-dep" :class="chip.done ? 'pl-dep--done' : 'pl-dep--open'" :title="`Waits on ${chip.title}`">
      ⟵ {{ chip.label }}<template v-if="chip.crossSequence"> · <span :style="{ color: chip.crossSequence.color }">{{ chip.crossSequence.title }}</span></template>
    </span>
    <span v-if="unblocks" class="pl-dep" title="Plans this unblocks">→ {{ unblocks }}</span>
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
