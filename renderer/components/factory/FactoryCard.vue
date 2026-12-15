<script setup lang="ts">
/**
 * One plan on the floor. The card shows the plan; the member working it is the
 * ordinary FactoryMemberRow, so its ring, ETA, mission and actions (and the
 * FM/SM → Chat rule) are exactly the tree's. The terminal preview is an overlay
 * shown on hover or focus only (cardPreviewVisible), so the lane never reflows.
 */
import { computed, ref } from 'vue';
import FactoryMemberRow from './FactoryMemberRow.vue';
import { cardPreviewVisible, type BoardCard } from '../../factory/factory-board.js';
import type { MemberSessionView } from '../../factory/factory-tree.js';
import type { FactorySessionView } from '../../factory/factory-navigator.js';

const props = defineProps<{
  card: BoardCard;
  view?: MemberSessionView;
  active: boolean;
  /** Reads a session's passive PTY tail. */
  previewSource?: (sessionId: string) => string[];
}>();

const emit = defineEmits<{ open: [sessionId: string, view: FactorySessionView] }>();

const hovered = ref(false);
const focused = ref(false);
const showPreview = computed(() => !!props.previewSource
  && cardPreviewVisible(props.card, { hovered: hovered.value, focused: focused.value, ownerLive: !!props.view?.live }));
const previewLines = computed(() => (showPreview.value && props.card.owner
  ? props.previewSource!(props.card.owner.member.sessionId) : []));

function onFocusOut(event: FocusEvent): void {
  const card = event.currentTarget as HTMLElement;
  if (!(event.relatedTarget instanceof Node) || !card.contains(event.relatedTarget)) focused.value = false;
}
</script>

<template>
  <article
    class="factory-card"
    :class="[`factory-card--${card.stage}`, { 'factory-card--blocked': card.blocked }]"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false"
    @focusin="focused = true"
    @focusout="onFocusOut"
  >
    <div class="factory-card__head">
      <span class="factory-card__id">{{ card.plan.humanId ?? card.plan.id.slice(0, 8) }}</span>
      <span class="factory-card__spacer" />
      <span v-if="card.blocked" class="factory-card__flag" :title="card.plan.stateInfo">Blocked</span>
      <span v-else-if="card.stage === 'ready'" class="factory-card__flag">Done</span>
    </div>
    <div class="factory-card__title" :title="card.plan.title">{{ card.plan.title }}</div>
    <div v-if="card.blocked && card.plan.stateInfo" class="factory-card__why">⚠ {{ card.plan.stateInfo }}</div>
    <FactoryMemberRow
      v-if="card.owner && view"
      :row="card.owner"
      :view="view"
      :active="active"
      @open="(id, target) => emit('open', id, target)"
    />
    <div v-if="showPreview" class="factory-card__preview" aria-hidden="true">
      <span v-for="(line, index) in previewLines" :key="index" class="factory-card__line">{{ line }}</span>
      <span v-if="!previewLines.length" class="factory-card__line">No output yet</span>
    </div>
  </article>
</template>

<style scoped>
.factory-card {
  --stage-color: var(--status-planning);
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid color-mix(in srgb, var(--stage-color) 55%, var(--border));
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--stage-color) 7%, var(--bg-secondary));
  min-width: 0;
  /* Anchors the preview overlay: it floats over the cards below, never pushing them. */
  position: relative;
}
.factory-card--inProgress { --stage-color: var(--status-coding); }
.factory-card--review { --stage-color: var(--status-review); }
.factory-card--ready { --stage-color: var(--status-ready); }
.factory-card--merged { --stage-color: var(--status-done); }
.factory-card--blocked { --stage-color: var(--status-blocked); }

.factory-card__head {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  font-size: var(--font-size-sm);
}
.factory-card__id { font-family: var(--font-mono); color: var(--text-secondary); }
.factory-card__spacer { flex: 1; }
.factory-card__flag {
  padding: 0 var(--spacing-sm);
  border: 1px solid var(--stage-color);
  border-radius: 9px;
  color: var(--stage-color);
  text-transform: uppercase;
}
.factory-card__title {
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.factory-card--merged .factory-card__title { color: var(--text-secondary); font-weight: 500; }
.factory-card__preview {
  position: absolute;
  top: calc(100% + 2px);
  left: 0;
  right: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  box-shadow: var(--shadow-md, 0 4px 12px rgb(0 0 0 / 35%));
  pointer-events: none;
}
.factory-card__line {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}
.factory-card__why { font-size: var(--font-size-sm); color: var(--status-blocked); }
</style>
