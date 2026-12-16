<script setup lang="ts">
/**
 * GridFooter — who has the keyboard, the pager, and how the page was computed.
 *
 * Left: the keyboard owner (or that nobody has it yet), the gamepad's target when
 * the pad has been used, and the "Tap Ctrl" hint,
 * which becomes the accent HUD pill while the HUD is up. Centre: the pager, only
 * when the shown tiles exceed one page. Right: tiles per page, or a warning when
 * the window is smaller than one minimum tile.
 */
import { computed } from 'vue';
import { getCliDisplayName } from '../../utils.js';
import { DEFAULT_GRID_FONT } from '../../grid/grid-layout.js';
import { GRID_ICONS } from './grid-icons.js';
import GridPadKey from './GridPadKey.vue';
import SandboxBadge from '../common/SandboxBadge.vue';
import { useGridContext } from './grid-context.js';

const ctx = useGridContext();
const grid = ctx.grid;

const view = computed(() => grid.view);
const owner = computed(() => (grid.ownerId ? ctx.sessionsById.value.get(grid.ownerId) ?? null : null));
const maximisedName = computed(() => (view.value.maximisedId ? ctx.sessionsById.value.get(view.value.maximisedId)?.name ?? '' : ''));
const showDots = computed(() => view.value.pages <= 7);
const zoomPercent = computed(() => Math.round((grid.font / DEFAULT_GRID_FONT) * 100));
const clipped = computed(() => view.value.layout.belowMinimum && !view.value.maximisedId);
const narrower = computed(() => grid.area.width < view.value.layout.tileMinWidth);
</script>

<template>
  <div class="grid-footer">
    <div class="grid-footer__left">
      <span v-if="owner" class="grid-owner">
        <svg class="grid-ic" viewBox="0 0 14 12"><rect x="1" y="2.5" width="12" height="7" rx="1.2" /><path d="M3.5 5h.01M6 5h.01M8.5 5h.01M10.5 5h.01M4 7.4h6" /></svg>
        Keyboard → <b>{{ owner.name }}</b>
        <span class="grid-owner__cli">{{ getCliDisplayName(owner.cliType) }}</span>
      </span>
      <span v-else class="grid-owner grid-owner--off">
        <svg class="grid-ic" viewBox="0 0 14 12"><rect x="1" y="2.5" width="12" height="7" rx="1.2" /><path d="M3.5 5h.01M6 5h.01M8.5 5h.01M10.5 5h.01M4 7.4h6" /></svg>
        No tile has keyboard input
      </span>
      <span v-if="ctx.padTarget.value" class="grid-owner grid-owner--off" :class="{ 'grid-owner--idle': !grid.padActive }" title="Gamepad">
        <svg class="grid-ic" viewBox="0 0 14 12"><path :d="GRID_ICONS.pad" /></svg>
        {{ ctx.padTarget.value.prefix }} → <b>{{ ctx.padTarget.value.name }}</b>
      </span>
      <template v-if="grid.hudOpen">
        <span class="grid-hudpill">HUD</span>
        <span class="grid-hint"><kbd>Esc</kbd> or tap <kbd>Ctrl</kbd> to close</span>
      </template>
      <span v-else-if="maximisedName" class="grid-hint"><b>{{ maximisedName }}</b> maximised · tap <kbd>Ctrl</kbd> for shortcuts</span>
      <span v-else class="grid-hint">Tap <kbd>Ctrl</kbd> for shortcuts</span>
    </div>

    <div class="grid-pager">
      <template v-if="view.pages > 1">
        <button type="button" class="grid-pager__btn" :disabled="view.page === 0" title="Previous page" @click="grid.setPageBy(-1)">
          <svg class="grid-ic" viewBox="0 0 12 12"><path :d="GRID_ICONS.left" /></svg>
        </button>
        <template v-if="showDots">
          <button
            v-for="n in view.pages"
            :key="n"
            type="button"
            class="grid-pager__dot"
            :class="{ 'grid-pager__dot--on': n - 1 === view.page }"
            :title="`Page ${n}`"
            @click="grid.setPage(n - 1)"
          />
        </template>
        <span class="grid-pager__n">{{ view.page + 1 }} / {{ view.pages }}</span>
        <button type="button" class="grid-pager__btn" :disabled="view.page === view.pages - 1" title="Next page" @click="grid.setPageBy(1)">
          <svg class="grid-ic" viewBox="0 0 12 12"><path :d="GRID_ICONS.right" /></svg>
        </button>
        <span class="grid-hint">HUD <kbd>←</kbd><kbd>→</kbd> <GridPadKey label="LB" /><GridPadKey label="RB" /></span>
      </template>
      <span v-else class="grid-hint">1 page</span>
    </div>

    <div class="grid-footer__right">
      <span v-if="clipped" class="grid-footer__stat grid-warn">⚠ window {{ narrower ? 'narrower' : 'shorter' }} than one 80×20 tile</span>
      <span v-else class="grid-footer__stat">
        <span v-if="grid.font !== DEFAULT_GRID_FONT" class="grid-zpill">Zoom {{ grid.font }}px · {{ zoomPercent }}%</span>
        {{ view.layout.cols }} × {{ view.layout.rows }} = {{ view.layout.perPage }} per page · tile ≥ 80×20 @ {{ grid.font }}px
      </span>
      <SandboxBadge inline />
    </div>
  </div>
</template>

<style scoped>
.grid-footer {
  height: 32px; flex: none; border-top: 1px solid var(--border); background: var(--bg-secondary);
  display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; padding: 0 8px; gap: 12px;
  font-size: 12px; color: var(--text-secondary);
}
.grid-footer__left { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; }
.grid-footer__right { display: flex; align-items: center; justify-content: flex-end; min-width: 0; white-space: nowrap; }
.grid-footer__stat { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.grid-ic { width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; flex: none; }

.grid-owner {
  display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px; white-space: nowrap;
  border: 1px solid var(--accent); background: var(--accent-tint); color: var(--accent);
}
.grid-owner b { color: var(--text-primary); font-weight: 600; }
.grid-owner--off { border-color: var(--border); background: var(--bg-tertiary); color: var(--text-secondary); }
.grid-owner--idle { opacity: 0.55; }
.grid-owner__cli {
  font-size: 10px; padding: 0 6px; border-radius: 9px; line-height: 14px; flex: none;
  border: 1px solid color-mix(in srgb, var(--accent) 40%, var(--border)); color: var(--accent);
}
.grid-hint { color: var(--text-dim); font-size: 11px; white-space: nowrap; }
.grid-hint b { color: var(--text-secondary); font-weight: 600; }
.grid-hint kbd, .grid-pager kbd {
  font: 600 10px var(--font-mono); padding: 0 4px; border: 1px solid #444; border-bottom-width: 2px;
  border-radius: 4px; background: var(--bg-tertiary); color: var(--text-primary); white-space: nowrap;
}
.grid-hudpill {
  padding: 0 7px; border-radius: 4px; background: var(--accent); color: var(--accent-contrast);
  font: 700 10px/18px var(--font-mono); letter-spacing: 0.5px; flex: none;
}
.grid-warn { color: var(--warning); }
.grid-zpill {
  padding: 0 8px; border-radius: 999px; margin-right: 8px; font-size: 11px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border)); background: var(--accent-tint); color: var(--accent);
}

.grid-pager { display: flex; align-items: center; gap: 8px; }
.grid-pager__btn {
  width: 24px; height: 24px; display: inline-grid; place-items: center; padding: 0; cursor: pointer;
  border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-tertiary); color: var(--text-primary);
}
.grid-pager__btn:disabled { opacity: 0.35; cursor: default; }
.grid-pager__dot { width: 8px; height: 8px; padding: 0; border: 0; border-radius: 50%; background: var(--text-dim); cursor: pointer; }
.grid-pager__dot--on { background: var(--accent); box-shadow: 0 0 0 2px var(--accent-tint); }
.grid-pager__n { font-family: var(--font-mono); min-width: 44px; text-align: center; color: var(--text-primary); }
</style>
