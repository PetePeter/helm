<script setup lang="ts">
/**
 * GridHud — the shortcut overlay opened by tapping Ctrl alone.
 *
 * While it is up its keys are the HUD's and nothing reaches a terminal. The keys
 * are deliberately few: letters focus a tile (drawn in the grid's own keyboard
 * shape), 1-9 toggle chips, the arrows page, + and - zoom, Esc or Ctrl closes.
 * There are no action keys here (no Enter, Delete, Backspace, Home or End): those
 * belong to the terminals. Each column ends with the gamepad's version of the
 * same thing; the pad keeps working while the HUD is up.
 */
import { computed } from 'vue';
import { getCliDisplayName } from '../../utils.js';
import { computeLayout, DEFAULT_GRID_FONT, MAX_GRID_FONT, MIN_GRID_FONT } from '../../grid/grid-layout.js';
import { hudKeyMap } from '../../grid/grid-hud-keys.js';
import GridPadKey from './GridPadKey.vue';
import { useGridContext } from './grid-context.js';

const ctx = useGridContext();
const grid = ctx.grid;

const view = computed(() => grid.view);
const owner = computed(() => (grid.ownerId ? ctx.sessionsById.value.get(grid.ownerId) ?? null : null));
const keyMap = computed(() => hudKeyMap(view.value.cols, view.value.tileIds.length));

const FONT_STEPS = [8, 10, 12, 14, 16, 18, 20, 24].filter(f => f >= MIN_GRID_FONT && f <= MAX_GRID_FONT);
/** What each font step would give in this window, so zooming is a choice rather than a guess. */
const ladder = computed(() => FONT_STEPS.map((font) => {
  const layout = computeLayout({ areaWidth: grid.area.width, areaHeight: grid.area.height, font });
  return { font, shape: `${layout.cols}×${layout.rows}`, on: font === grid.font };
}));
const percent = computed(() => Math.round((grid.font / DEFAULT_GRID_FONT) * 100));
const was = computed(() => {
  const toast = grid.zoomToast;
  return toast && toast.fromFont !== grid.font ? `was ${toast.fromFont}px: ${toast.fromCols}×${toast.fromRows} = ${toast.fromPerPage}` : '';
});
</script>

<template>
  <div class="grid-hud" role="dialog" aria-label="Grid shortcuts">
    <div class="grid-hud__head">
      <span class="grid-hud__pill">HUD</span>
      <span class="grid-hud__title">Shortcuts</span>
      <span class="grid-hud__hint"><kbd>Esc</kbd> or tap <kbd>Ctrl</kbd> to close · keys here do not reach the terminal</span>
      <span class="grid-hud__spacer" />
      <span class="grid-hud__label">Input now</span>
      <span v-if="owner" class="grid-owner">
        Keyboard → <b>{{ owner.name }}</b>
        <span class="grid-owner__cli">{{ getCliDisplayName(owner.cliType) }}</span>
      </span>
      <span v-else class="grid-owner grid-owner--off">Keyboard → nobody yet</span>
      <span v-if="ctx.padTarget.value" class="grid-owner grid-owner--off" :class="{ 'grid-owner--idle': !grid.padActive }">
        {{ ctx.padTarget.value.prefix }} → <b>{{ ctx.padTarget.value.name }}</b>
      </span>
    </div>

    <div class="grid-hud__cols">
      <div>
        <h5>Focus a tile</h5>
        <div class="grid-kmap">
          <div v-for="(row, r) in keyMap" :key="r" class="grid-kmap__row" :class="`grid-kmap__row--${r}`">
            <span v-for="key in row" :key="key.label" class="grid-kmap__key" :class="{ 'grid-kmap__key--used': key.used }">{{ key.label }}</span>
          </div>
        </div>
        <div class="grid-hud__what">press the letter on the tile; the HUD closes and that tile has the keyboard</div>
        <div class="grid-hud__pad"><GridPadKey label="D-pad" /> cursor <GridPadKey label="A" /> take input <GridPadKey label="B" /> back</div>
      </div>

      <div>
        <h5>Chips and pages</h5>
        <div class="grid-hud__row"><div class="grid-hud__keys"><kbd>1</kbd> … <kbd>9</kbd></div><div class="grid-hud__what">toggle chip 1 – 9 (numbers on the chips)</div></div>
        <div class="grid-hud__row"><div class="grid-hud__keys"><kbd>←</kbd> <kbd>→</kbd></div><div class="grid-hud__what">previous / next page</div></div>
        <div class="grid-hud__pad"><GridPadKey label="LB" /> previous <GridPadKey label="RB" /> next</div>
        <div class="grid-hud__pad"><GridPadKey label="Y" /> maximise <GridPadKey label="X" /> hide</div>
      </div>

      <div>
        <h5>Zoom</h5>
        <div class="grid-hud__zline">{{ grid.font }}px · {{ percent }}% → <b>{{ view.layout.cols }} × {{ view.layout.rows }} = {{ view.layout.perPage }} per page</b> <span v-if="was" class="grid-hud__was">({{ was }})</span></div>
        <div class="grid-ladder">
          <span v-for="step in ladder" :key="step.font" class="grid-ladder__step" :class="{ 'grid-ladder__step--on': step.on }"><b>{{ step.font }}</b><i>{{ step.shape }}</i></span>
        </div>
        <div class="grid-hud__row"><div class="grid-hud__keys"><kbd>+</kbd> <kbd>−</kbd></div><div class="grid-hud__what">zoom in / out</div></div>
        <div class="grid-hud__what">outside the HUD: Ctrl+wheel, Ctrl+=, Ctrl+−, Ctrl+0</div>
      </div>
    </div>

    <div class="grid-hud__foot">
      While the HUD is up every key is the HUD's, Ctrl chords included. Close it and everything reaches the terminal again: Ctrl+C, D, Z, X, S, Q, W, E, R, A
      pass straight through, except the zoom chords and Ctrl+Shift+W to close the session.
    </div>
  </div>
</template>

<style scoped>
.grid-hud {
  position: absolute; left: 50%; bottom: 44px; transform: translateX(-50%); width: 1400px; max-width: calc(100% - 32px); z-index: 30;
  background: color-mix(in srgb, var(--bg-secondary) 97%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border)); border-radius: 12px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.65); padding: 12px 16px; font-size: 13px; color: var(--text-primary); user-select: none;
}
.grid-hud__head { display: flex; align-items: center; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--border); margin-bottom: 10px; }
.grid-hud__title { font-weight: 600; }
.grid-hud__pill {
  padding: 0 7px; border-radius: 4px; background: var(--accent); color: var(--accent-contrast);
  font: 700 10px/18px var(--font-mono); letter-spacing: 0.5px; flex: none;
}
.grid-hud__hint { color: var(--text-dim); font-size: 11px; white-space: nowrap; }
.grid-hud__spacer { flex: 1; }
.grid-hud__label { font-size: 11px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--text-secondary); }
.grid-hud__cols { display: grid; grid-template-columns: 1.1fr 1fr 1.2fr; gap: 24px; }
.grid-hud h5 { font-size: 11px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--accent); margin: 0 0 6px; font-weight: 600; }
.grid-hud__row { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.grid-hud__keys { display: flex; gap: 3px; align-items: center; flex-wrap: wrap; }
.grid-hud__what { color: var(--text-secondary); font-size: 12px; }
.grid-hud__pad {
  display: flex; gap: 5px; align-items: center; flex-wrap: wrap; color: var(--text-secondary); font-size: 12px;
  margin-top: 4px; padding-top: 6px; border-top: 1px dashed var(--border);
}
.grid-hud__zline { font-size: 12px; margin-bottom: 2px; }
.grid-hud__zline b { color: var(--accent); }
.grid-hud__was { color: var(--text-secondary); }
.grid-hud__foot { margin-top: 4px; padding-top: 8px; border-top: 1px solid var(--border); color: var(--text-secondary); font-size: 12px; }
.grid-hud kbd, .grid-hud__hint kbd {
  font: 600 11px var(--font-mono); padding: 0 5px; border: 1px solid #444; border-bottom-width: 2px;
  border-radius: 4px; background: var(--bg-tertiary); color: var(--text-primary); white-space: nowrap;
}

.grid-owner {
  display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; font-size: 12px;
  border: 1px solid var(--accent); background: var(--accent-tint); color: var(--accent);
}
.grid-owner b { color: var(--text-primary); font-weight: 600; }
.grid-owner--off { border-color: var(--border); background: var(--bg-tertiary); color: var(--text-secondary); }
.grid-owner--idle { opacity: 0.55; }
.grid-owner__cli {
  font-size: 10px; padding: 0 6px; border-radius: 9px; line-height: 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 40%, var(--border)); color: var(--accent);
}

.grid-kmap { display: flex; flex-direction: column; gap: 3px; margin: 2px 0 6px; }
.grid-kmap__row { display: flex; gap: 3px; }
.grid-kmap__row--1 { margin-left: 9px; }
.grid-kmap__row--2 { margin-left: 22px; }
.grid-kmap__key {
  width: 22px; height: 22px; border-radius: 5px; border: 1px solid #444; background: var(--bg-tertiary);
  color: var(--text-dim); font: 600 11px/20px var(--font-mono); text-align: center;
}
.grid-kmap__key--used { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }

.grid-ladder { display: flex; gap: 3px; margin: 4px 0 8px; }
.grid-ladder__step {
  display: flex; flex-direction: column; align-items: center; padding: 2px 5px; border: 1px solid var(--border);
  border-radius: 5px; font-size: 10px; color: var(--text-secondary); line-height: 1.25;
}
.grid-ladder__step b { font: 600 11px var(--font-mono); color: var(--text-primary); }
.grid-ladder__step i { font-style: normal; }
.grid-ladder__step--on { border-color: var(--accent); background: var(--accent-tint); }
.grid-ladder__step--on b, .grid-ladder__step--on i { color: var(--accent); }
</style>
