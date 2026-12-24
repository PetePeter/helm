import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useGridStore } from '../../renderer/stores/grid';
import { setPadFocusedGridId } from '../../renderer/grid/pad-focus';
import { createGridPadHandler } from '../../renderer/grid/grid-pad-handler';

const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

/** The real store with the pad focused on this grid; only the edges (IPC, bindings) are recorded. */
function setup(over: { inMain?: string[]; modal?: () => boolean } = {}) {
  const grid = useGridStore();
  grid.setInfo({ id: 1, name: 'Grid 1', font: null });
  grid.setArea(1904, 960);
  grid.setSnapshot({ grids: [{ id: 1, name: 'Grid 1', sessionIds: ids, inMain: over.inMain ?? [] }] });
  setPadFocusedGridId(1);

  const calls = {
    takeBack: [] as string[],
    bindings: [] as Array<{ sessionId: string; button: string }>,
    scrolls: [] as Array<{ sessionId: string; direction: string; lines: number }>,
    releases: [] as string[],
  };
  const pad = createGridPadHandler({
    grid,
    takeBack: (id) => { calls.takeBack.push(id); },
    runBinding: (sessionId, button, scroll) => {
      calls.bindings.push({ sessionId, button });
      scroll('down', 3);
    },
    scroll: (sessionId, direction, lines) => { calls.scrolls.push({ sessionId, direction, lines }); },
    releaseBinding: (button) => { calls.releases.push(button); },
    modalOpen: over.modal ?? (() => false),
  });
  return { grid, pad, calls };
}

describe('grid pad handler', () => {
  beforeEach(() => { setActivePinia(createPinia()); setPadFocusedGridId(null); });

  it('walks the cursor, then A gives that tile the keyboard and closes the HUD', () => {
    const { grid, pad } = setup();
    grid.openHud();
    pad.handleButton('DPadRight');
    pad.handleButton('DPadRight');
    expect(grid.padCursor).toBe('b');

    pad.handleButton('A');

    expect(grid.ownerId).toBe('b');
    expect(grid.hudOpen).toBe(false);
  });

  it('while a tile is focused, buttons go to that session\'s bindings and B steps back', () => {
    const { grid, pad, calls } = setup();
    pad.handleButton('DPadRight');
    pad.handleButton('A');
    expect(grid.ownerId).toBe('a');

    pad.handleButton('X');
    pad.handleButton('LeftBumper');
    pad.handleButton('DPadDown');
    expect(calls.bindings.map(c => `${c.sessionId}:${c.button}`)).toEqual(['a:X', 'a:LeftBumper', 'a:DPadDown']);
    // LB did not page and the D-pad did not move the cursor: they belong to the CLI now.
    expect(grid.view.page).toBe(0);
    expect(grid.padCursor).toBe('a');

    pad.handleButton('B');
    expect(grid.ownerId).toBeNull();
    expect(calls.bindings).toHaveLength(3);
  });

  it('A on a placeholder takes its session back, like clicking it', () => {
    const { grid, pad, calls } = setup({ inMain: ['a'] });
    pad.handleButton('DPadRight');
    pad.handleButton('A');
    expect(calls.takeBack).toEqual(['a']);
    expect(grid.ownerId).toBeNull();
  });

  it('ignores every press while another window has the pad', () => {
    const { grid, pad, calls } = setup();
    setPadFocusedGridId(null);
    pad.handleButton('DPadRight');
    pad.handleButton('A');
    expect(grid.padCursor).toBeNull();
    expect(grid.ownerId).toBeNull();

    setPadFocusedGridId(2);
    pad.handleButton('DPadRight');
    expect(grid.padCursor).toBeNull();
    expect(calls.bindings).toEqual([]);
  });

  it('keeps the cursor where it was across a focus loss, and picks up again when focus returns', () => {
    const { grid, pad } = setup();
    pad.handleButton('DPadRight');
    pad.handleButton('DPadRight');
    setPadFocusedGridId(null);
    expect(grid.padActive).toBe(false);
    expect(grid.padCursor).toBe('b');
    setPadFocusedGridId(1);
    pad.handleButton('DPadDown');
    expect(grid.padCursor).toBe('d');
  });

  it('the HUD keeps the cursor controls but lets nothing through to a terminal', () => {
    const { grid, pad, calls } = setup();
    pad.handleButton('DPadRight');
    pad.handleButton('A');
    grid.openHud();
    pad.handleButton('X');
    expect(calls.bindings).toEqual([]);
    pad.handleButton('B');
    expect(grid.ownerId).toBeNull();
    pad.handleButton('DPadRight');
    expect(grid.padCursor).toBe('b');
  });

  it('does nothing while a dialog is open over the grid', () => {
    let open = false;
    const { grid, pad } = setup({ modal: () => open });
    pad.handleButton('DPadRight');
    open = true;
    pad.handleButton('DPadRight');
    pad.handleButton('A');
    expect(grid.padCursor).toBe('a');
    expect(grid.ownerId).toBeNull();
  });

  it('always lets a held binding be released, whoever has the pad', () => {
    const { pad, calls } = setup();
    setPadFocusedGridId(null);
    pad.handleRelease('RightTrigger');
    expect(calls.releases).toEqual(['RightTrigger']);
  });
});
