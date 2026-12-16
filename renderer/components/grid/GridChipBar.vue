<script setup lang="ts">
/**
 * GridChipBar — one chip per session in this grid; a click shows or hides its tile.
 *
 * Shown chips take the app's filter-chip look (accent border + tint), hidden ones
 * go dashed and dim, and a chip whose session is in the main window waits,
 * unclickable, until it returns. The dot is the session's activity colour from
 * the one shared palette.
 */
import { computed } from 'vue';
import { getActivityColor } from '../../state-colors.js';
import { useGridContext } from './grid-context.js';
import { useFlashAttention } from '../../composables/useFlashAttention.js';

const flash = useFlashAttention();

const ctx = useGridContext();
const grid = ctx.grid;

const chips = computed(() => grid.memberIds.map((id, index) => {
  const session = ctx.sessionsById.value.get(id);
  const visibleIndex = grid.view.visibleIds.indexOf(id);
  const page = visibleIndex < 0 ? 0 : Math.floor(visibleIndex / grid.view.layout.perPage);
  return {
    id,
    name: session?.name ?? id,
    color: getActivityColor(session?.activityLevel ?? 'idle'),
    inMain: grid.inMain.has(id),
    hidden: grid.hidden.has(id),
    // Which other page the tile is on, so a chip never hides a tile without saying where it went.
    otherPage: visibleIndex >= 0 && !grid.view.maximisedId && page !== grid.view.page ? page + 1 : 0,
    key: grid.hudOpen && index < 9 ? String(index + 1) : '',
  };
}));

function onChip(event: MouseEvent, id: string): void {
  if (event.shiftKey) grid.soloChipById(id);
  else grid.toggleChipById(id);
}

function chipTitle(chip: { inMain: boolean; hidden: boolean }): string {
  if (chip.inMain) return 'In the main window';
  return chip.hidden ? 'Show tile' : 'Hide tile';
}
</script>

<template>
  <div class="grid-chipbar">
    <span class="grid-chipbar__label">Show</span>
    <div class="grid-seg">
      <button type="button" @click="grid.showAllChips()">All</button>
      <button type="button" @click="grid.hideAllChips()">None</button>
    </div>
    <span class="grid-chipbar__rule" />
    <button
      v-for="chip in chips"
      :key="chip.id"
      type="button"
      class="grid-chip"
      :class="{ 'grid-chip--on': !chip.hidden && !chip.inMain, 'grid-chip--off': chip.hidden && !chip.inMain, 'grid-chip--main': chip.inMain, 'grid-chip--flash-pulse': flash.entries.get(chip.id)?.phase === 'pulse', 'grid-chip--flash-solid': flash.entries.get(chip.id)?.phase === 'solid' }"
      :data-chip="chip.id"
      :title="chipTitle(chip)"
      @click="onChip($event, chip.id)"
    >
      <b v-if="chip.key" class="grid-chip__num">{{ chip.key }}</b>
      <i class="grid-chip__dot" :style="{ background: chip.color }" />
      <span class="grid-chip__name">{{ chip.name }}</span>
      <template v-if="chip.inMain">&nbsp;↙</template>
      <sup v-if="chip.otherPage">p{{ chip.otherPage }}</sup>
    </button>
    <span v-if="grid.hudOpen" class="grid-chipbar__count grid-chipbar__count--hud">keys <kbd>1</kbd>…<kbd>9</kbd> toggle the chips</span>
    <span v-else class="grid-chipbar__count">
      {{ grid.view.visibleIds.length }} shown<template v-if="grid.view.hiddenCount"> · {{ grid.view.hiddenCount }} hidden</template><template v-if="grid.view.inMainCount"> · {{ grid.view.inMainCount }} in main</template>
    </span>
  </div>
</template>

<style scoped>
.grid-chipbar {
  height: 40px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 8px;
  background: var(--bg-secondary); border-bottom: 1px solid var(--border); overflow: hidden;
}
.grid-chipbar__label { color: var(--text-secondary); font-size: 11px; flex: none; }
.grid-chipbar__rule { width: 1px; height: 20px; background: var(--border); flex: none; }
.grid-chipbar__count { margin-left: auto; color: var(--text-secondary); font-size: 11px; flex: none; padding-left: 8px; }
.grid-chipbar__count--hud { color: var(--text-primary); }
.grid-chipbar__count kbd {
  font: 600 10px var(--font-mono); padding: 0 4px; border: 1px solid #444; border-bottom-width: 2px;
  border-radius: 4px; background: var(--bg-tertiary); color: var(--text-primary);
}

.grid-seg { display: inline-flex; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; flex: none; }
.grid-seg button { padding: 2px 10px; font: inherit; font-size: 12px; color: var(--text-secondary); background: var(--bg-tertiary); border: 0; cursor: pointer; }
.grid-seg button + button { border-left: 1px solid var(--border); }
.grid-seg button:hover { color: var(--text-primary); }

.grid-chip {
  display: inline-flex; align-items: center; gap: 6px; min-height: 24px; padding: 2px 10px 2px 8px;
  border: 1px solid var(--border); border-radius: 999px; background: var(--bg-secondary);
  color: var(--text-secondary); font: inherit; font-size: 12px; flex: none; white-space: nowrap; cursor: pointer;
}
.grid-chip:hover { border-color: var(--accent); background: var(--bg-hover); }
.grid-chip--on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, var(--bg-secondary)); color: var(--accent); }
.grid-chip--off { border-style: dashed; color: var(--text-dim); }
.grid-chip--off .grid-chip__dot { opacity: 0.4; }
.grid-chip--main { border-style: dashed; color: var(--text-secondary); background: none; }
.grid-chip--main:hover { border-color: var(--border); background: none; cursor: default; }
.grid-chip__dot { width: 8px; height: 8px; border-radius: 50%; flex: none; display: inline-block; }
.grid-chip sup { font-size: 9px; color: var(--text-secondary); margin-left: -2px; }
.grid-chip__num {
  display: inline-grid; place-items: center; min-width: 14px; height: 14px; border-radius: 3px;
  background: var(--accent); color: var(--accent-contrast); font: 700 10px var(--font-mono); margin-right: -2px;
}
.grid-chip--off .grid-chip__num, .grid-chip--main .grid-chip__num { background: var(--bg-tertiary); color: var(--text-secondary); }
/* Flash attention, as on the tile header: the chip matters most when its tile is switched off. */
@keyframes grid-chip-flash-beat {
  0%,   49% { background-color: var(--bg-secondary); color: var(--text-primary); }
  50%, 100% { background-color: var(--accent); color: var(--accent-contrast); }
}
.grid-chip.grid-chip--flash-pulse { animation: grid-chip-flash-beat 1s infinite; border-style: solid; }
.grid-chip.grid-chip--flash-solid { background-color: var(--accent); color: var(--accent-contrast); border-style: solid; }
</style>
