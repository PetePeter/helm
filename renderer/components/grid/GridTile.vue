<script setup lang="ts">
/**
 * GridTile — one session's terminal in the grid.
 *
 * Read-only until focused: the quiet border says "view only", a click gives the
 * tile the keyboard (full accent border, glow and tint on header and body, no
 * side stripes). The header carries the state ring and dot, name, CLI, ETA and
 * three buttons: send back to the main window, maximise, hide. Double-clicking
 * the header maximises; double-clicking the body stays word-select.
 *
 * A member that was pulled back to the main window leaves a hatched placeholder
 * in its slot instead of a terminal.
 *
 * The gamepad's cursor is a softer ring (accent at 40%, no glow, grey `pad`
 * badge) so it never reads as the keyboard owner; it greys out while the grid is
 * not the window the pad drives.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import ContextRing from '../sidebar/ContextRing.vue';
import { formatSessionEta } from '../../session-eta.js';
import { getCliDisplayName } from '../../utils.js';
import { GRID_ICONS } from './grid-icons.js';
import { useGridContext } from './grid-context.js';
import { useFlashAttention } from '../../composables/useFlashAttention.js';

const props = defineProps<{
  sessionId: string;
  /** HUD letter for this tile, or null past row 3 / column 10. */
  letter: string | null;
}>();
const emit = defineEmits<{ contextmenu: [event: MouseEvent, sessionId: string] }>();

const ctx = useGridContext();
const grid = ctx.grid;

const session = computed(() => ctx.sessionsById.value.get(props.sessionId));
const name = computed(() => session.value?.name ?? props.sessionId);
const cliName = computed(() => (session.value ? getCliDisplayName(session.value.cliType) : ''));
const isInMain = computed(() => grid.inMain.has(props.sessionId));
const flash = useFlashAttention();
/** Flash attention on the header only: discreet, the terminal stays readable. */
const flashPhase = computed(() => flash.entries.get(props.sessionId)?.phase ?? null);
const isOwner = computed(() => grid.ownerId === props.sessionId && !isInMain.value);
const isMaximised = computed(() => grid.view.maximisedId === props.sessionId);
/** The pad cursor sits here. The keyboard owner already wears the stronger ring, so it keeps just that. */
const isPadCursor = computed(() => grid.padCursor === props.sessionId && !isOwner.value);
const eta = computed(() => (session.value?.eta ? formatSessionEta(session.value.eta) : null));
const size = computed(() => ctx.dimensions.value[props.sessionId] ?? null);

const bodyRef = ref<HTMLElement | null>(null);
let resizeObserver: ResizeObserver | null = null;

/**
 * The terminal surface exists only while the tile is live: a placeholder has no
 * body, and a placeholder taken back gets one later, so this follows the element
 * rather than the component's mount.
 */
watch(bodyRef, (el, previous) => {
  if (previous) {
    resizeObserver?.disconnect();
    resizeObserver = null;
  }
  ctx.registerBody(props.sessionId, el);
  if (el && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => ctx.scheduleTileFit(props.sessionId));
    resizeObserver.observe(el);
  }
}, { flush: 'post', immediate: true });

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  ctx.registerBody(props.sessionId, null);
});

/** Any press inside a live tile gives it the keyboard; a placeholder takes its session back instead. */
function onPress(event: MouseEvent): void {
  // Header and placeholder buttons act on their own; a press on one is not a focus or a take-back.
  if ((event.target as HTMLElement).closest('button')) return;
  // Picking a tile with the mouse ends the HUD, as picking one with a letter does.
  if (grid.hudOpen) grid.closeHud();
  if (isInMain.value) void ctx.takeBack(props.sessionId);
  else ctx.focusTile(props.sessionId);
}

function onHeaderDoubleClick(event: MouseEvent): void {
  if ((event.target as HTMLElement).closest('button')) return;
  grid.toggleMaximise(props.sessionId);
}
</script>

<template>
  <div
    class="grid-tile"
    :class="{
      'grid-tile--own': isOwner,
      'grid-tile--inmain': isInMain,
      'grid-tile--pad': isPadCursor,
      'grid-tile--pad-idle': isPadCursor && !grid.padActive,
      'grid-tile--flash-pulse': flashPhase === 'pulse',
      'grid-tile--flash-solid': flashPhase === 'solid',
    }"
    :data-session-id="sessionId"
    @mousedown.capture="onPress"
  >
    <div class="grid-tile__head" @dblclick="onHeaderDoubleClick">
      <ContextRing
        :activity-level="session?.activityLevel ?? 'idle'"
        :cli-type="session?.cliType"
        :session-id="session?.id"
        :context-usage="session?.contextUsage"
        :quota-usage="session?.quotaUsage"
        :context-history="session?.contextHistory"
      />
      <span class="grid-tile__name" :title="name">{{ name }}</span>
      <span v-if="session?.role === 'operator'" class="grid-pill grid-pill--role" title="Operator session">OP</span>
      <span class="grid-pill">{{ cliName }}</span>
      <span class="grid-tile__spacer" />
      <span v-if="isOwner" class="grid-tile__badge">typing</span>
      <span v-else-if="isPadCursor" class="grid-tile__badge grid-tile__badge--pad">pad</span>
      <span v-if="eta" class="grid-tile__eta" :class="{ 'grid-tile__eta--late': eta.isLate }" :title="eta.title">{{ eta.text }}</span>
      <div class="grid-tile__actions">
        <button type="button" title="Send back to main window" @click.stop="ctx.sendBack(sessionId)">
          <svg class="grid-ic" viewBox="0 0 12 12"><path :d="GRID_ICONS.ret" /></svg>
        </button>
        <button type="button" :title="isMaximised ? 'Restore' : 'Maximise'" @click.stop="grid.toggleMaximise(sessionId)">
          <svg class="grid-ic" viewBox="0 0 12 12"><path :d="isMaximised ? GRID_ICONS.restore : GRID_ICONS.max" /></svg>
        </button>
        <button type="button" title="Hide tile" @click.stop="grid.toggleChipById(sessionId)">
          <svg class="grid-ic" viewBox="0 0 12 12"><path :d="GRID_ICONS.hide" /><circle cx="6" cy="6" r="1.2" /></svg>
        </button>
      </div>
    </div>

    <div v-if="isInMain" class="grid-tile__body grid-tile__body--placeholder">
      <div class="grid-placeholder">
        <svg class="grid-placeholder__icon" viewBox="0 0 12 12" width="30" height="30"><path :d="GRID_ICONS.ret" /></svg>
        <b>{{ name }} is in the main window</b>
        <span>One place at a time. Its terminal is shown there.</span>
        <div class="grid-placeholder__buttons">
          <button type="button" class="grid-btn grid-btn--primary" @click.stop="ctx.takeBack(sessionId)">Take it back</button>
          <button type="button" class="grid-btn" @click.stop="ctx.removeTile(sessionId)">Remove tile</button>
        </div>
      </div>
    </div>
    <div v-else ref="bodyRef" class="grid-tile__body" @contextmenu.prevent="emit('contextmenu', $event, sessionId)">
      <span v-if="size" class="grid-tile__size">{{ size.cols }}×{{ size.rows }}</span>
    </div>

    <template v-if="grid.hudOpen">
      <div class="grid-tile__scrim" />
      <div class="grid-hudbadge">
        <div class="grid-hudbadge__key" :class="{ 'grid-hudbadge__key--muted': !letter }">{{ letter ?? '·' }}</div>
        <div class="grid-hudbadge__label">
          <template v-if="letter">press {{ letter }}</template>
          <template v-else>no letter · click it</template>
          <template v-if="isOwner"> · has keyboard</template>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.grid-tile {
  position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0;
  background: var(--bg-primary); border: 1px solid var(--border); border-radius: var(--radius-md); overflow: hidden;
}
.grid-tile--own {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent), 0 0 12px 2px color-mix(in srgb, var(--accent) 45%, transparent);
}
.grid-tile--own::after { content: ''; position: absolute; inset: 0; background: rgba(var(--accent-rgb), 0.05); pointer-events: none; }
.grid-tile--own .grid-tile__head { background: color-mix(in srgb, var(--accent) 14%, var(--bg-secondary)); }
.grid-tile--pad {
  border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  box-shadow: 0 0 0 2px var(--focus);
}
.grid-tile--pad-idle { border-color: var(--border); box-shadow: 0 0 0 2px var(--bg-tertiary); }
.grid-tile--inmain { border-style: dashed; border-color: #555; cursor: pointer; }
.grid-tile--inmain .grid-tile__head { opacity: 0.65; }
.grid-tile--inmain .grid-tile__actions { opacity: 0.35; }

/* Flash attention: the Session List's discrete beat (bg + text switch together), header only. */
@keyframes grid-flash-beat {
  0%,   49% { background-color: var(--bg-secondary); color: var(--text-primary); }
  50%, 100% { background-color: var(--accent); color: var(--accent-contrast); }
}
.grid-tile--flash-pulse .grid-tile__head { animation: grid-flash-beat 1s infinite; }
.grid-tile--flash-solid .grid-tile__head { background-color: var(--accent); color: var(--accent-contrast); }

.grid-tile__head {
  height: 28px; flex: none; display: flex; align-items: center; gap: 6px; padding: 0 4px 0 8px;
  background: var(--bg-secondary); border-bottom: 1px solid var(--border); font-size: 12px; position: relative; z-index: 2;
}
.grid-tile__name { flex: 0 1 auto; max-width: 42%; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.grid-tile__spacer { flex: 1; }
.grid-pill {
  font-size: 10px; padding: 0 6px; border-radius: 9px; border: 1px solid var(--border); color: var(--text-secondary);
  flex: none; line-height: 14px;
}
.grid-pill--role {
  font-weight: 600; letter-spacing: 0.3px; padding: 0 5px; border-radius: 3px; border: 0; line-height: 16px;
  background: var(--bg-tertiary);
}
.grid-tile__badge {
  font-size: 10px; font-weight: 700; letter-spacing: 0.3px; text-transform: uppercase; padding: 0 6px; border-radius: 3px;
  background: var(--accent); color: var(--accent-contrast); flex: none; line-height: 16px;
}
.grid-tile__badge--pad { background: var(--bg-tertiary); color: var(--text-primary); border: 1px solid #444; line-height: 14px; }
.grid-tile__eta { font-size: 12px; color: var(--text-secondary); white-space: nowrap; flex: none; }
.grid-tile__eta--late { color: var(--warning); }

.grid-tile__actions { display: flex; gap: 1px; flex: none; opacity: 0.6; }
.grid-tile:hover .grid-tile__actions, .grid-tile--own .grid-tile__actions { opacity: 1; }
.grid-tile__actions button {
  width: 22px; height: 22px; display: inline-grid; place-items: center; padding: 0; border: 0; cursor: pointer;
  border-radius: var(--radius-sm); background: none; color: var(--text-secondary);
}
.grid-tile__actions button:hover { color: var(--accent); background: rgba(var(--accent-rgb), 0.1); }
.grid-ic { width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; flex: none; }

.grid-tile__body {
  position: relative; flex: 1; min-height: 0; padding: 4px; background: var(--bg-primary); overflow: hidden;
}
.grid-tile__body :deep(.grid-term) { position: absolute; inset: 4px; }
.grid-tile__size {
  position: absolute; right: 6px; top: 3px; z-index: 3; pointer-events: none;
  font: 10px/14px var(--font-mono); color: var(--text-secondary); background: rgba(10, 10, 10, 0.85);
  border: 1px solid var(--border); border-radius: 3px; padding: 0 4px;
}
.grid-tile--own .grid-tile__size { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 50%, var(--border)); }

.grid-tile__body--placeholder {
  display: flex; align-items: center; justify-content: center; text-align: center;
  background: repeating-linear-gradient(135deg, var(--bg-primary) 0 10px, #0e0e0e 10px 20px);
}
.grid-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; font-size: 12px; line-height: 1.4; }
.grid-placeholder b { font-size: 14px; color: var(--text-primary); }
.grid-placeholder span { color: var(--text-secondary); }
.grid-placeholder__icon { color: var(--accent); fill: none; stroke: currentColor; stroke-width: 1.1; stroke-linecap: round; stroke-linejoin: round; }
.grid-placeholder__buttons { display: flex; gap: 8px; margin-top: 4px; }
.grid-btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: var(--radius-sm); cursor: pointer;
  font: inherit; font-size: 12px; font-weight: 500; background: var(--bg-tertiary); color: var(--text-primary);
  border: 1px solid transparent; white-space: nowrap;
}
.grid-btn--primary { background: var(--accent); color: var(--accent-contrast); }

.grid-tile__scrim { position: absolute; left: 0; right: 0; top: 28px; bottom: 0; background: rgba(10, 10, 10, 0.62); z-index: 5; pointer-events: none; }
.grid-hudbadge { position: absolute; left: 10px; top: 38px; z-index: 6; display: flex; align-items: center; gap: 8px; pointer-events: none; }
.grid-hudbadge__key {
  width: 48px; height: 48px; border-radius: 12px; background: var(--accent); color: var(--accent-contrast);
  font: 700 26px/48px var(--font-mono); text-align: center; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
}
.grid-hudbadge__key--muted {
  background: var(--bg-tertiary); color: var(--text-secondary); border: 1px solid #444; font-size: 20px; line-height: 46px;
}
.grid-hudbadge__label {
  font-size: 11px; color: var(--text-primary); background: rgba(10, 10, 10, 0.85); border: 1px solid #444;
  border-radius: 4px; padding: 0 6px; white-space: nowrap;
}
</style>
