<script setup lang="ts">
/**
 * One factory member. Deliberately thin: every fact comes from the pure join in
 * factory-tree.ts, and every action is the app's existing one — the ⋮ button and
 * right-click open the SAME session menu the session list uses, so a factory
 * member keeps compact, clear, export, rename, keep-warm and the rest.
 */
import { computed, ref } from 'vue';
import ContextRing from '../sidebar/ContextRing.vue';
import { showSessionMenu } from '../../stores/modal-bridge.js';
import type { FactorySessionView } from '../../factory/factory-navigator.js';
import type { FactoryTreeRow, MemberSessionView } from '../../factory/factory-tree.js';

const props = defineProps<{
  row: FactoryTreeRow;
  view: MemberSessionView;
  /** This member is the app's active session. */
  active: boolean;
  /** Take the pane's initial gamepad focus. */
  autofocus?: boolean;
}>();

const emit = defineEmits<{
  open: [sessionId: string, view: FactorySessionView];
  toggle: [sessionId: string];
}>();

const sessionId = computed(() => props.row.member.sessionId);
/** Managers answer in Chat; everything else opens where its work happens. */
const primaryView = computed<FactorySessionView>(() => (props.row.role.opensChat ? 'chat' : 'terminal'));
const roleTitle = computed(() => props.row.role.label);

/**
 * The row is the D-pad stop. Its twisty and ⌨ 💬 ⋮ buttons join the focus order
 * only while focus is inside the row, so a long tree costs one stop per row
 * rather than four or five, and the icons are still one press away once a row
 * is reached.
 */
const focusWithin = ref(false);

function onFocusOut(event: FocusEvent): void {
  const row = event.currentTarget as HTMLElement;
  if (!(event.relatedTarget instanceof Node) || !row.contains(event.relatedTarget)) focusWithin.value = false;
}

function open(view: FactorySessionView): void {
  if (props.view.live) emit('open', sessionId.value, view);
}

function openMenu(event: MouseEvent): void {
  if (!props.view.live) return;
  event.preventDefault();
  event.stopPropagation();
  showSessionMenu(sessionId.value, { x: event.clientX, y: event.clientY });
}
</script>

<template>
  <div
    class="factory-row focusable"
    :class="{
      'factory-row--active': active,
      'factory-row--gone': !view.live,
    }"
    :style="{ '--factory-depth': row.depth }"
    role="treeitem"
    tabindex="0"
    :aria-level="row.depth + 1"
    :aria-expanded="row.collapsible ? !row.collapsed : undefined"
    :aria-selected="active"
    :data-focus-id="`member:${sessionId}`"
    :data-autofocus="autofocus ? '' : undefined"
    @click="open(primaryView)"
    @keydown.enter.self.prevent="open(primaryView)"
    @keydown.space.self.prevent="open(primaryView)"
    @contextmenu="openMenu"
    @focusin="focusWithin = true"
    @focusout="onFocusOut"
  >
    <div class="factory-row__line">
      <button
        v-if="row.collapsible"
        type="button"
        class="factory-row__twisty"
        :class="{ focusable: focusWithin }"
        :data-focus-id="`member:${sessionId}:toggle`"
        :aria-label="row.collapsed ? `Expand ${view.displayName}` : `Collapse ${view.displayName}`"
        :title="row.collapsed ? 'Expand' : 'Collapse'"
        @click.stop="emit('toggle', sessionId)"
      >{{ row.collapsed ? '▸' : '▾' }}</button>
      <span v-else class="factory-row__twisty factory-row__twisty--none" aria-hidden="true" />

      <ContextRing
        :activity-level="view.activityLevel"
        :cli-type="view.session?.cliType"
        :context-usage="view.session?.contextUsage"
        :context-history="view.session?.contextHistory"
      />
      <span class="factory-role" :class="`factory-role--${row.role.tone}`" :title="roleTitle">{{ row.role.tag }}</span>
      <span v-if="row.member.planId" class="factory-row__plan" title="Plan">{{ row.member.planId }}</span>
      <span class="factory-row__name">{{ view.displayName }}</span>
      <span v-if="row.member.branch" class="factory-row__branch" :title="`Branch ${row.member.branch}`">{{ row.member.branch }}</span>
      <span v-if="row.collapsed && row.hiddenCount" class="factory-row__hidden">{{ row.hiddenCount }} hidden</span>
      <span v-if="!view.live" class="factory-row__hidden">not running</span>

      <span class="factory-row__spacer" />
      <span
        v-if="view.eta"
        class="factory-row__eta"
        :class="{ 'factory-row__eta--late': view.eta.isLate }"
        :title="view.eta.title"
      >{{ view.eta.text }}</span>

      <div v-if="view.live" class="factory-row__actions">
        <button
          type="button"
          class="factory-row__btn"
          :class="{ focusable: focusWithin }"
          :data-focus-id="`member:${sessionId}:terminal`"
          :aria-label="`Open ${view.displayName} terminal`"
          title="Terminal"
          @click.stop="open('terminal')"
        >⌨</button>
        <button
          type="button"
          class="factory-row__btn"
          :class="{ focusable: focusWithin }"
          :data-focus-id="`member:${sessionId}:chat`"
          :aria-label="`Open ${view.displayName} chat`"
          title="Chat"
          @click.stop="open('chat')"
        >💬</button>
        <button
          type="button"
          class="factory-row__btn"
          :class="{ focusable: focusWithin }"
          :data-focus-id="`member:${sessionId}:menu`"
          :aria-label="`Actions for ${view.displayName}`"
          :title="`Actions for ${view.displayName}`"
          aria-haspopup="menu"
          @click.stop="openMenu"
        >⋮</button>
      </div>
    </div>
    <div v-if="view.mission" class="factory-row__mission" :title="view.mission">{{ view.mission }}</div>
  </div>
</template>

<style scoped>
.factory-row {
  /* One indent step per tree level. */
  --factory-indent: 12px;
  margin-left: calc(var(--factory-indent) * var(--factory-depth, 0));
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  cursor: pointer;
  min-width: 0;
}
.factory-row:hover { background: var(--bg-hover); }
.factory-row:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.factory-row--active {
  border-color: var(--accent);
  background: var(--accent-tint);
}
.factory-row--gone { opacity: 0.6; cursor: default; }

.factory-row__line {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  min-width: 0;
  font-size: var(--font-size-md);
}
.factory-row__twisty {
  flex: none;
  width: 14px;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  text-align: center;
}
.factory-row__twisty--none { display: inline-block; }
button.factory-row__twisty:hover { color: var(--text-primary); }
button.factory-row__twisty:focus-visible { outline: none; box-shadow: var(--focus-ring); }

.factory-role {
  flex: none;
  padding: 0 var(--spacing-xs);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  letter-spacing: 0.3px;
}
.factory-role--fm { color: var(--status-suggested); border-color: color-mix(in srgb, var(--status-suggested) 40%, transparent); }
.factory-role--sm { color: var(--info); border-color: color-mix(in srgb, var(--info) 40%, transparent); }
.factory-role--worker { color: var(--status-coding); border-color: color-mix(in srgb, var(--status-coding) 40%, transparent); }
.factory-role--reviewer { color: var(--status-blocked); border-color: color-mix(in srgb, var(--status-blocked) 40%, transparent); }
.factory-role--adhoc { color: var(--text-primary); border-color: color-mix(in srgb, var(--text-primary) 30%, transparent); }

.factory-row__plan {
  flex: none;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}
.factory-row__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.factory-row__branch {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--text-dim);
}
.factory-row__hidden {
  flex: none;
  font-size: var(--font-size-sm);
  color: var(--text-dim);
}
.factory-row__spacer { flex: 1; }
.factory-row__eta {
  flex: none;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}
.factory-row__eta--late { color: var(--status-blocked); }

.factory-row__actions { flex: none; display: inline-flex; gap: var(--spacing-xs); }
.factory-row__btn {
  width: 26px;
  height: 22px;
  display: inline-grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--font-size-sm);
}
.factory-row__btn:hover { background: var(--bg-hover); }
.factory-row__btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }

.factory-row__mission {
  margin: 1px 0 0 22px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}
</style>
