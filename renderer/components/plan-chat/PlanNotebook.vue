<script setup lang="ts">
/** The plan's notes: what is open in the order it is taken, then facts, dead ends and the rest. */
import { computed, reactive } from 'vue';
import PlanChatText from './PlanChatText.vue';
import { MEMORY_KIND_LABELS } from '../../memories/memory-kinds.js';
import { planPersonStyle } from '../../plans/plan-person-colors.js';
import { timeLeftText } from '../../plans/plan-chat-text.js';
import { useNow } from '../../composables/useNow.js';
import type { PlanNotebookNote, PlanNotebookView } from '../../../src/types/plan-chat.js';

const props = defineProps<{ notebook: PlanNotebookView }>();
const now = useNow();
const opened = reactive(new Set<string>());

const sections = computed(() => [
  { title: 'Open', notes: props.notebook.open, open: true },
  { title: 'Facts', notes: props.notebook.facts, open: false },
  { title: 'Dead ends', notes: props.notebook.deadEnds, open: false },
  { title: 'Other', notes: props.notebook.other, open: false },
].filter((section) => section.notes.length > 0));

/** Whoever takes the next note gets this one. */
const nextId = computed(() => props.notebook.open.find((note) => !note.taken && !note.stuck)?.id);

function hasMore(note: PlanNotebookNote): boolean {
  return !!(note.detail || note.evidence || note.scope);
}

function toggle(id: string): void {
  if (!opened.delete(id)) opened.add(id);
}
</script>

<template>
  <div class="plan-notebook">
    <p v-if="!sections.length" class="plan-notebook__empty">Nothing in the notebook yet.</p>
    <section v-for="section in sections" :key="section.title" class="plan-notebook__section">
      <h4 class="plan-notebook__title">{{ section.title }}, {{ section.notes.length }}</h4>
      <article v-for="note in section.notes" :key="note.id" class="plan-note" :class="{ 'plan-note--user': !note.author }">
        <div><span class="plan-note__kind">{{ MEMORY_KIND_LABELS[note.kind].one }}</span><PlanChatText :text="note.text" /></div>
        <div class="plan-note__foot">
          <span class="plan-note__from">
            <span v-if="note.author" class="plan-note__person" :style="planPersonStyle(note.author)">{{ note.author.name }}</span>
            <template v-else>From you</template>
            <template v-if="section.open && note.id === nextId"> · first in line</template>
            <template v-if="note.evidence"> · {{ note.evidence.source }}</template>
            <template v-if="section.open && note.tries"> · put back {{ note.tries }}×</template>
          </span>
          <span v-if="section.open" class="plan-note__taken">
            <template v-if="note.taken"><span class="plan-note__person" :style="planPersonStyle(note.taken)">{{ note.taken.name }}</span><template v-if="timeLeftText(note.taken, now)">, {{ timeLeftText(note.taken, now) }}</template></template>
            <template v-else>{{ note.stuck ? 'Stuck' : 'Free' }}</template>
          </span>
          <button v-if="hasMore(note)" type="button" class="plan-note__more focusable" :aria-expanded="opened.has(note.id)" @click="toggle(note.id)">{{ note.evidence ? 'Evidence' : 'More' }} {{ opened.has(note.id) ? '⌄' : '›' }}</button>
        </div>
        <div v-if="opened.has(note.id)" class="plan-note__detail">
          <q v-if="note.evidence"><PlanChatText :text="note.evidence.quote" /></q>
          <PlanChatText v-if="note.detail" :text="note.detail" />
          <span v-if="note.scope">Applies to: {{ note.scope }}</span>
        </div>
      </article>
    </section>
  </div>
</template>

<style scoped>
.plan-notebook { min-height: 0; overflow: auto; padding: 10px 12px; }
.plan-notebook__empty { margin: 0; color: var(--text-secondary); font-size: var(--font-size-sm); }
.plan-notebook__section { display: flex; flex-direction: column; gap: 7px; margin-bottom: 14px; }
.plan-notebook__title { margin: 0; color: var(--text-secondary); font-size: 11px; font-weight: 400; letter-spacing: 0.6px; }
.plan-note { padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-secondary); color: var(--text-primary); font-size: 13px; line-height: 1.4; }
.plan-note--user { border-color: color-mix(in srgb, var(--accent) 28%, var(--border)); background: color-mix(in srgb, var(--accent) 5%, var(--bg-secondary)); }
.plan-note__kind { margin-right: 6px; color: var(--text-secondary); font-size: 11px; font-weight: 600; }
.plan-note__foot { display: flex; align-items: baseline; gap: var(--spacing-sm); margin-top: 3px; color: var(--text-secondary); font-size: 11px; }
.plan-note__from { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.plan-note__person { color: var(--person); }
.plan-note__taken { flex: 0 1 auto; text-align: right; overflow-wrap: anywhere; }
.plan-note__more { flex: none; padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
.plan-note__more:hover { color: var(--text-primary); }
.plan-note__more:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.plan-note__detail { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--border); color: var(--text-secondary); font-size: var(--font-size-sm); }
</style>
