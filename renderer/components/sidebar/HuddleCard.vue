<script setup lang="ts">
/**
 * A huddle in the session list: one item for all its workers. It shows what their own cards would have
 * shown, added up, and says which worker needs a look. Everything it can do is open the conversation.
 */
import { computed } from 'vue';
import type { ListHuddle } from '../../factory/huddle-list.js';
import { nameBesideTitle } from '../../plans/plan-team.js';
import { chipsPresent, jointActivity, sumOf, workerSignals } from '../../plans/worker-signals.js';
import { planRowChips } from '../../session-row.js';
import { pickGroupFlashEntry, useFlashAttention } from '../../composables/useFlashAttention.js';
import ContextRing from './ContextRing.vue';
import SessionPreview from './SessionPreview.vue';
import SessionRowChips from './SessionRowChips.vue';

const props = defineProps<{
  huddle: ListHuddle;
  navIndex: number;
  depth: number;
  isActive: boolean;
  isFocused: boolean;
  shortcutKey: number | null;
  /** The list is wide enough for previews; the cell stays, so the column keeps its edge. */
  showPreview: boolean;
  messageLanded: boolean;
}>();
const emit = defineEmits<{ open: [planId: string] }>();

const flashAttention = useFlashAttention();
const workers = computed(() => props.huddle.sessions.map(workerSignals));
const chips = computed(() => planRowChips({ ...chipsPresent(workers.value), scheduled: false }, 4).shown);
const flash = computed(() => pickGroupFlashEntry(flashAttention.entries, props.huddle.sessionIds));
const shortName = (worker: { name: string }) => nameBesideTitle(worker.name, props.huddle.title);
const alerts = computed(() => workers.value.flatMap(worker => worker.alerts.map(alert => ({ key: `${worker.sessionId} ${alert}`, text: `${alert}: ${shortName(worker)}` }))));
const names = computed(() => workers.value.map(shortName).join(', '));
const tooltip = computed(() => [
  `${props.huddle.plan} ${props.huddle.title}`,
  ...workers.value.map((worker, index) => {
    const facts = [...worker.alerts];
    if (worker.unread) facts.push(`${worker.unread} new`);
    if (worker.notifications.length) facts.push(`🔔 ${worker.notifications.length}`);
    if (worker.scheduledAt) facts.push(`⏰ ${worker.scheduledAt}`);
    return `${shortName(worker)}${index === 0 ? ' (lead)' : ''}${facts.length ? `: ${facts.join(' · ')}` : ''}`;
  }),
].join('\n'));
</script>

<template>
  <div
    class="huddle-card"
    :class="[{ active: isActive, focused: isFocused, 'message-landed': messageLanded }, flash && `huddle-card--flash-${flash.phase}`]"
    :style="{ '--row-depth': depth }"
    :data-huddle-id="huddle.planId"
    :data-nav-index="navIndex"
    @click="emit('open', huddle.planId)"
    @contextmenu.prevent.stop
  >
    <div class="huddle-card__info" :title="tooltip">
      <div class="huddle-card__line">
        <ContextRing title="" :activity-level="jointActivity(workers)" />
        <span v-if="shortcutKey !== null" class="huddle-card__key">^{{ shortcutKey }}</span>
        <span class="huddle-card__name">{{ huddle.title }}</span>
        <SessionRowChips
          :keys="chips"
          :notification-count="sumOf(workers, worker => worker.notifications.length)"
          :notifications-open="false"
          :unread-chat-count="sumOf(workers, worker => worker.unread)"
          :todos="workers.flatMap(worker => worker.todos)"
          :pending-subagents="sumOf(workers, worker => worker.subagents)"
          :artifact-count="sumOf(workers, worker => worker.artifacts)"
          :flashing="!!flash"
          @toggle-notifications="emit('open', huddle.planId)"
          @show-artifacts="emit('open', huddle.planId)"
        />
      </div>
      <div class="huddle-card__line huddle-card__line--meta">
        <span class="huddle-card__size">Huddle, {{ workers.length }} workers</span>
        <template v-if="alerts.length"><span v-for="alert in alerts" :key="alert.key" class="huddle-card__alert">{{ alert.text }}</span></template>
        <span v-else class="huddle-card__names">{{ names }}</span>
      </div>
    </div>
    <div v-if="showPreview" class="huddle-card__preview" aria-hidden="true"><SessionPreview :lines="null" placeholder="Open to see the workers" /></div>
  </div>
</template>

<style scoped>
/* Same box, indent and selection ring as a session card, so the list reads as one column. */
.huddle-card { position: relative; display: flex; flex: 0 0 auto; align-items: stretch; gap: var(--spacing-sm); cursor: pointer; }
.huddle-card__info { display: flex; min-width: 0; flex: 1 1 0; flex-direction: column; gap: 2px; margin-left: calc(var(--row-depth, 0) * var(--session-row-indent, 12px)); padding: var(--spacing-xs) var(--spacing-sm); border: 1px solid transparent; border-radius: var(--radius-md, 8px); transition: all 0.15s; }
.huddle-card:hover .huddle-card__info,
.huddle-card.focused .huddle-card__info { background: var(--bg-tertiary); }
.huddle-card.active .huddle-card__info { background: var(--bg-hover); }
.huddle-card.active::after { content: ''; position: absolute; inset: 0 0 0 calc(var(--row-depth, 0) * var(--session-row-indent, 12px)); border: 1px solid var(--accent); border-radius: var(--radius-md, 8px); box-shadow: inset 0 0 0 2px var(--accent), 0 0 12px 2px color-mix(in srgb, var(--accent) 55%, transparent); pointer-events: none; }
.huddle-card.focused .huddle-card__info { border-color: var(--border); }
.huddle-card.message-landed .huddle-card__info,
.huddle-card--flash-solid .huddle-card__info { border-color: var(--accent); background: var(--accent-tint); }
.huddle-card--flash-pulse .huddle-card__info { border-color: var(--accent); animation: huddle-beat 1s infinite; }
@keyframes huddle-beat { 50% { background: var(--accent-tint); } }
.huddle-card__line { display: flex; min-width: 0; align-items: center; gap: 6px; }
.huddle-card__line--meta { flex-wrap: wrap; color: var(--text-secondary); font-size: var(--font-size-sm); }
.huddle-card__key { flex: none; color: var(--text-secondary); font-size: var(--font-size-xs); }
.huddle-card__name { overflow: hidden; min-width: 0; flex: 1 1 auto; font-size: var(--font-size-md); font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.huddle-card__size { flex: none; }
.huddle-card__names { overflow: hidden; min-width: 0; flex: 1 1 0; text-overflow: ellipsis; white-space: nowrap; }
.huddle-card__alert { overflow: hidden; max-width: 100%; color: var(--text-primary); text-overflow: ellipsis; white-space: nowrap; }
.huddle-card__preview { display: flex; min-width: 0; flex: 0 0 var(--session-preview-width, 46%); width: var(--session-preview-width, 46%); }
</style>
