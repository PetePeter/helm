<script setup lang="ts">
/**
 * One piece of live work on the floor. The card shows the plan; the member
 * working it is the ordinary FactoryMemberRow, so its ring, ETA, mission and
 * ⌨ 💬 ⋮ actions (and the one memberPrimaryView rule) are exactly the tree's.
 * The terminal preview is the shared SessionPreview, overlaid on hover or focus
 * only (cardPreviewVisible), so the lane never reflows.
 */
import { computed, ref } from 'vue';
import Badge from '../common/Badge.vue';
import SessionPreview from '../sidebar/SessionPreview.vue';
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
  ? props.previewSource!(props.card.owner.member.sessionId) : null));

function onFocusOut(event: FocusEvent): void {
  const card = event.currentTarget as HTMLElement;
  if (!(event.relatedTarget instanceof Node) || !card.contains(event.relatedTarget)) focused.value = false;
}
</script>

<template>
  <article
    class="factory-card"
    :class="[`factory-card--${card.stage}`, { 'factory-card--blocked': card.blocked }]"
    :data-card="card.key"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false"
    @focusin="focused = true"
    @focusout="onFocusOut"
  >
    <div class="factory-card__head">
      <span v-if="card.ref" class="factory-card__id">{{ card.ref }}</span>
      <span class="factory-card__title" :title="card.title">{{ card.title }}</span>
      <Badge v-if="card.conflict" tone="error" :title="`Conflicts in ${card.conflict.join(', ')}`">Conflict</Badge>
      <Badge v-else-if="card.blocked" tone="warn" :title="card.plan?.stateInfo">Blocked</Badge>
      <Badge v-else-if="card.stage === 'ready'" tone="ok">Done</Badge>
    </div>
    <FactoryMemberRow
      v-if="card.owner && view"
      :row="card.owner"
      :view="view"
      :active="active"
      @open="(id, target) => emit('open', id, target)"
    />
    <div v-if="showPreview" class="factory-card__preview">
      <SessionPreview :lines="previewLines" />
    </div>
  </article>
</template>

<style scoped>
.factory-card {
  --stage-color: var(--status-coding);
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
.factory-card--review { --stage-color: var(--status-review); }
.factory-card--ready { --stage-color: var(--status-ready); }
.factory-card--blocked { --stage-color: var(--status-blocked); }

.factory-card__head {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  min-width: 0;
}
.factory-card__id { flex: none; font-family: var(--font-mono); font-size: var(--font-size-sm); color: var(--text-secondary); }
.factory-card__title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-primary);
}
.factory-card__preview {
  position: absolute;
  top: calc(100% + 2px);
  left: 0;
  right: 0;
  z-index: 3;
  display: flex;
}
</style>
