/**
 * @vitest-environment jsdom
 *
 * The real GridWindow with its real store, composable, terminal host and
 * keyboard. Only the edges are fakes: the preload bridge (`window.gamepadCli`)
 * and xterm, which needs a canvas.
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../../renderer/terminal/terminal-view.js', () => ({
  TerminalView: class {
    static instances: any[] = [];
    written: string[] = [];
    replayed: string[] = [];
    disposed = false;
    interactive = false;
    scrolled: Array<[string, number]> = [];
    constructor(public options: any) { (this.constructor as any).instances.push(this); }
    fit(): void {}
    focus(): void {}
    reveal(): void {}
    getDimensions() { return { cols: 100, rows: 30 }; }
    write(data: string): void { this.written.push(data); }
    writeReplay(data: string): void { this.replayed.push(data); }
    dispose(): void { this.disposed = true; }
    setFontSize(): void {}
    setInteractive(enabled: boolean): void { this.interactive = enabled; }
    getSelection(): string { return ''; }
    hasSelection(): boolean { return false; }
    scroll(direction: string, lines: number): void { this.scrolled.push([direction, lines]); }
  },
}));
vi.mock('../../../renderer/bindings.js', () => ({
  initConfigCache: vi.fn().mockResolvedValue(undefined),
  processBindingForSession: vi.fn(),
  processConfigRelease: vi.fn(),
}));
// The Browser Gamepad poll is the hardware edge: capture the handlers the window registers and drive them directly.
const pad = vi.hoisted(() => ({ press: (_button: string) => {}, release: (_button: string) => {}, installed: false }));
vi.mock('../../../renderer/composables/useGamepadBootstrap.js', () => ({
  setupGamepad: (press: (b: string) => void, release: (b: string) => void) => { pad.press = press; pad.release = release; pad.installed = true; },
  teardownGamepad: () => { pad.installed = false; },
}));

import GridWindow from '../../../renderer/components/grid/GridWindow.vue';
import { TerminalView } from '../../../renderer/terminal/terminal-view.js';
import { useGridStore } from '../../../renderer/stores/grid.js';
import { processBindingForSession, processConfigRelease } from '../../../renderer/bindings.js';
import { setPadFocusedGridId } from '../../../renderer/grid/pad-focus.js';
import { resetKeyHandlers } from '../../../renderer/keyboard/router.js';
import type { GridSnapshot } from '../../../src/types/grid.js';
import { __resetFlashAttention } from '../../../renderer/composables/useFlashAttention.js';

const SESSIONS = ['a', 'b', 'c', 'd', 'e'].map(id => ({
  id, name: `sess-${id}`, cliType: 'claude-code', processId: 1, activityLevel: 'active',
}));

// What the main process answers about sandbox mode; undefined = the real instance.
let sandboxInfo: unknown;

function setupBridge(snapshot: GridSnapshot) {
  const listeners: Record<string, (arg: any) => void> = {};
  const calls: Record<string, any[][]> = {};
  const overrides: Record<string, (...args: any[]) => any> = {
    gridGetWindowInfo: async () => ({ id: 1, name: 'Grid 1', font: null }),
    gridGetSnapshot: async () => snapshot,
    terminalAttach: async () => ({ success: true, replay: 'replayed' }),
    configGetEscProtectionEnabled: async () => true,
    gridPullToMain: async () => ({ success: true }),
    gridTakeBack: async () => ({ success: true }),
    gridRemoveTile: async () => ({ success: true }),
    appGetSandbox: async () => sandboxInfo,
  };
  (window as any).sessionStore = { load: async () => SESSIONS };
  (window as any).gamepadCli = new Proxy({}, {
    get(_t, prop: string) {
      return (...args: any[]) => {
        (calls[prop] ??= []).push(args);
        if (prop.startsWith('on')) {
          listeners[prop] = args[0];
          return () => {};
        }
        return Promise.resolve(overrides[prop]?.(...args));
      };
    },
  });
  return { listeners, calls };
}

function snapshotOf(sessionIds: string[], inMain: string[] = []): GridSnapshot {
  return { grids: [{ id: 1, name: 'Grid 1', sessionIds, inMain }] };
}

async function open(snapshot: GridSnapshot) {
  const bridge = setupBridge(snapshot);
  const wrapper = mount(GridWindow, { attachTo: document.body });
  await flushPromises();
  const grid = useGridStore();
  // jsdom has no layout: give the tile area the size of a 1920x1080 window (2x2 per page).
  grid.setArea(1904, 960);
  await flushPromises();
  return { wrapper, grid, ...bridge };
}

const tapCtrl = () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', bubbles: true }));
};

describe('GridWindow', () => {
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    resetKeyHandlers();
    (TerminalView as any).instances.length = 0;
  });
  afterEach(() => {
    sandboxInfo = undefined;
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
    resetKeyHandlers();
  });

  it('shows one chip per member and only the first page of tiles', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c', 'd', 'e']));
    wrapper = t.wrapper;

    expect(wrapper.findAll('.grid-chip')).toHaveLength(5);
    expect(wrapper.findAll('.grid-tile').map(tile => tile.attributes('data-session-id'))).toEqual(['a', 'b', 'c', 'd']);
    expect(wrapper.find('.grid-pager__n').text()).toBe('1 / 2');
    expect(wrapper.find('.grid-footer__right').text()).toContain('2 × 2 = 4 per page');
  });

  it('flashes a tile header and its chip on flash_attention until the user focuses that tile', async () => {
    __resetFlashAttention();
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    t.listeners.onFlashAttention({ sessionId: 'b' });
    await flushPromises();
    const tileB = () => wrapper!.find('.grid-tile[data-session-id="b"]');
    expect(tileB().classes()).toContain('grid-tile--flash-pulse');
    expect(wrapper.find('.grid-chip[data-chip="b"]').classes()).toContain('grid-chip--flash-pulse');
    t.grid.focusTile('b');
    await flushPromises();
    expect(tileB().classes()).not.toContain('grid-tile--flash-pulse');
    expect(wrapper.find('.grid-chip[data-chip="b"]').classes()).not.toContain('grid-chip--flash-pulse');
  });

  it('shows the sandbox badge inside the footer, not floating over its text', async () => {
    sandboxInfo = { active: true, name: 'default', dir: 'C:\\box', disabledServices: [] };
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;

    const right = wrapper.get('.grid-footer__right');
    expect(right.get('[data-testid="sandbox-badge"]').classes()).toContain('sandbox-badge--inline');
    expect(right.text()).toContain('per page');
  });

  it('attaches exactly the sessions placed here, and shows a placeholder for one in main', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c'], ['b']));
    wrapper = t.wrapper;

    const attached = (t.calls.terminalAttach ?? []).map(args => args[0]).sort();
    expect(attached).toEqual(['a', 'c']);
    const placeholder = wrapper.find('.grid-tile[data-session-id="b"]');
    expect(placeholder.classes()).toContain('grid-tile--inmain');
    expect(placeholder.text()).toContain('sess-b is in the main window');
  });

  it('builds each tile\'s terminal from the replay and mounts it in the tile body', async () => {
    const t = await open(snapshotOf(['a']));
    wrapper = t.wrapper;

    const [view] = (TerminalView as any).instances;
    expect(view.replayed).toContain('replayed');
    expect(wrapper.find('.grid-tile[data-session-id="a"] .grid-tile__body').element.querySelector('.grid-term')).not.toBeNull();
  });

  it('hiding a chip removes its tile and pulls the next one up', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c', 'd', 'e']));
    wrapper = t.wrapper;

    await wrapper.find('[data-chip="b"]').trigger('click');

    expect(wrapper.findAll('.grid-tile').map(tile => tile.attributes('data-session-id'))).toEqual(['a', 'c', 'd', 'e']);
    expect(wrapper.find('[data-chip="b"]').classes()).toContain('grid-chip--off');
  });

  it('a tile is read-only until clicked, then the footer names the keyboard owner', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    expect(wrapper.find('.grid-footer').text()).toContain('No tile has keyboard input');
    const instances = (TerminalView as any).instances;
    expect(instances.every((v: any) => v.interactive === false)).toBe(true);

    await wrapper.find('.grid-tile[data-session-id="b"] .grid-tile__body').trigger('mousedown');
    await flushPromises();

    expect(wrapper.find('.grid-footer').text()).toContain('Keyboard → sess-b');
    expect(wrapper.find('.grid-tile[data-session-id="b"]').classes()).toContain('grid-tile--own');
    expect(instances.map((v: any) => v.interactive)).toEqual([false, true]);
  });

  it('send back asks main to pull the session, and does not focus the tile', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;

    await wrapper.find('.grid-tile[data-session-id="a"] button[title="Send back to main window"]').trigger('click');

    expect(t.calls.gridPullToMain).toEqual([['a']]);
    expect(useGridStore().ownerId).toBeNull();
  });

  it('a placeholder takes its session back from main, and Remove tile does only that', async () => {
    const t = await open(snapshotOf(['a', 'b'], ['b']));
    wrapper = t.wrapper;

    const buttons = wrapper.findAll('.grid-tile[data-session-id="b"] .grid-placeholder__buttons button');
    await buttons[1]!.trigger('mousedown');
    await buttons[1]!.trigger('click');
    expect(t.calls.gridRemoveTile).toEqual([['b']]);
    expect(t.calls.gridTakeBack).toBeUndefined();

    await buttons[0]!.trigger('click');
    expect(t.calls.gridTakeBack).toEqual([['b']]);
  });

  it('a placeholder taken back gets a live terminal when main announces it', async () => {
    const t = await open(snapshotOf(['a', 'b'], ['b']));
    wrapper = t.wrapper;
    expect((t.calls.terminalAttach ?? []).map(a => a[0])).toEqual(['a']);

    t.listeners.onGridChanged!(snapshotOf(['a', 'b']));
    await flushPromises();

    expect((t.calls.terminalAttach ?? []).map(a => a[0]).sort()).toEqual(['a', 'b']);
    expect(wrapper.find('.grid-tile[data-session-id="b"] .grid-tile__body .grid-term').exists()).toBe(true);
  });

  it('a session that leaves the grid takes its tile, chip and xterm with it', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;

    t.listeners.onGridChanged!(snapshotOf(['a']));
    await flushPromises();

    expect(wrapper.findAll('.grid-tile')).toHaveLength(1);
    expect(wrapper.find('[data-chip="b"]').exists()).toBe(false);
    expect((TerminalView as any).instances.filter((v: any) => v.disposed)).toHaveLength(1);
  });

  it('double-clicking a tile header maximises it, and again restores', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c']));
    wrapper = t.wrapper;

    await wrapper.find('.grid-tile[data-session-id="b"] .grid-tile__head').trigger('dblclick');
    expect(wrapper.findAll('.grid-tile').map(tile => tile.attributes('data-session-id'))).toEqual(['b']);
    await wrapper.find('.grid-tile[data-session-id="b"] .grid-tile__head').trigger('dblclick');
    expect(wrapper.findAll('.grid-tile')).toHaveLength(3);
  });

  it('tapping Ctrl opens the HUD with a letter on each tile; a letter focuses that tile and closes it', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c', 'd']));
    wrapper = t.wrapper;

    tapCtrl();
    await flushPromises();
    expect(wrapper.find('.grid-hud').exists()).toBe(true);
    expect(wrapper.findAll('.grid-hudbadge__key').map(k => k.text())).toEqual(['Q', 'W', 'A', 'S']);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', bubbles: true, cancelable: true }));
    await flushPromises();

    expect(wrapper.find('.grid-hud').exists()).toBe(false);
    expect(useGridStore().ownerId).toBe('d');
  });

  it('HUD digits toggle chips and arrows page; the HUD swallows Enter', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c', 'd', 'e']));
    wrapper = t.wrapper;
    tapCtrl();
    await flushPromises();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true, cancelable: true }));
    const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
    window.dispatchEvent(enter);
    await flushPromises();
    expect(useGridStore().hidden.has('a')).toBe(true);
    expect(enter.defaultPrevented).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(useGridStore().view.page).toBe(0);
    expect(useGridStore().view.pages).toBe(1);
  });

  it('Ctrl+wheel zooms the grid and persists the font for this monitor', async () => {
    const t = await open(snapshotOf(['a']));
    wrapper = t.wrapper;
    vi.useFakeTimers();

    window.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, cancelable: true }));
    await flushPromises();
    expect(useGridStore().font).toBe(15);
    expect(wrapper.find('.grid-ztoast').text()).toContain('Zoom 15px');

    vi.advanceTimersByTime(600);
    expect(t.calls.gridSetFont).toEqual([[15]]);
    vi.useRealTimers();
  });

  it('opens with the remembered monitor font', async () => {
    const bridge = setupBridge(snapshotOf(['a']));
    const original = (window as any).gamepadCli;
    (window as any).gamepadCli = new Proxy({}, {
      get: (_t, prop: string) => prop === 'gridGetWindowInfo'
        ? async () => ({ id: 1, name: 'Grid 1', font: 11 })
        : original[prop],
    });
    wrapper = mount(GridWindow, { attachTo: document.body });
    await flushPromises();
    expect(useGridStore().font).toBe(11);
    void bridge;
  });
});

describe('GridWindow gamepad', () => {
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    resetKeyHandlers();
    setPadFocusedGridId(null);
    pad.installed = false;
    vi.mocked(processBindingForSession).mockClear();
    vi.mocked(processConfigRelease).mockClear();
    (TerminalView as any).instances.length = 0;
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
    resetKeyHandlers();
  });

  /** Main announces this grid (id 1) as the focused window, as it does on the OS focus event. */
  async function focusGrid(t: { listeners: Record<string, (arg: any) => void> }) {
    t.listeners.onGridPadOwner!(1);
    await flushPromises();
  }
  const press = async (...buttons: string[]) => {
    for (const button of buttons) pad.press(button);
    await flushPromises();
  };

  it('polls the pad itself and lets go of it when it closes', async () => {
    const t = await open(snapshotOf(['a']));
    wrapper = t.wrapper;
    expect(pad.installed).toBe(true);
    wrapper.unmount();
    wrapper = null;
    expect(pad.installed).toBe(false);
  });

  it('ignores the pad until main says this grid has focus; then the D-pad draws a cursor on the tile and in the footer', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;

    await press('DPadRight');
    expect(wrapper.find('.grid-tile--pad').exists()).toBe(false);

    await focusGrid(t);
    await press('DPadRight', 'DPadRight');

    const tile = wrapper.find('.grid-tile[data-session-id="b"]');
    expect(tile.classes()).toContain('grid-tile--pad');
    expect(tile.find('.grid-tile__badge--pad').text()).toBe('pad');
    expect(wrapper.find('.grid-footer').text()).toContain('Pad cursor → sess-b');
  });

  it('A gives the cursor tile the keyboard like a click, and B hands it back to the cursor', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    await focusGrid(t);

    await press('DPadRight', 'A');
    const instances = (TerminalView as any).instances;
    expect(wrapper.find('.grid-tile[data-session-id="a"]').classes()).toContain('grid-tile--own');
    expect(wrapper.find('.grid-tile[data-session-id="a"] .grid-tile__badge').text()).toBe('typing');
    expect(instances.map((v: any) => v.interactive)).toEqual([true, false]);
    expect(wrapper.find('.grid-footer').text()).toContain('Keyboard → sess-a');
    expect(wrapper.find('.grid-footer').text()).toContain('Pad → sess-a');

    await press('B');
    expect(instances.map((v: any) => v.interactive)).toEqual([false, false]);
    expect(wrapper.find('.grid-tile[data-session-id="a"]').classes()).toContain('grid-tile--pad');
    expect(wrapper.find('.grid-footer').text()).toContain('Pad cursor → sess-a');
  });

  it('on a focused tile every other button is that session\'s binding, scrolling its own terminal', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    await focusGrid(t);
    vi.mocked(processBindingForSession).mockImplementation((_id, _button, scroll) => scroll('down', 5));

    await press('DPadRight', 'DPadRight', 'A');
    await press('X');

    expect(processBindingForSession).toHaveBeenCalledWith('b', 'X', expect.any(Function));
    const view = (TerminalView as any).instances.find((v: any) => v.options.sessionId === 'b');
    expect(view.scrolled).toEqual([['down', 5]]);
  });

  it('LB/RB page and Y maximises without taking the keyboard', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c', 'd', 'e']));
    wrapper = t.wrapper;
    await focusGrid(t);

    await press('DPadRight', 'RightBumper');
    expect(wrapper.find('.grid-pager__n').text()).toBe('2 / 2');
    expect(wrapper.findAll('.grid-tile').map(tile => tile.attributes('data-session-id'))).toEqual(['e']);

    await press('Y');
    expect(useGridStore().view.maximisedId).toBe('e');
    expect(useGridStore().ownerId).toBeNull();
    await press('Y', 'LeftBumper');
    expect(wrapper.find('.grid-pager__n').text()).toBe('1 / 2');
  });

  it('X hides the cursor tile and the spawn triggers do nothing', async () => {
    const t = await open(snapshotOf(['a', 'b', 'c']));
    wrapper = t.wrapper;
    await focusGrid(t);

    await press('DPadRight', 'X', 'LeftTrigger', 'RightTrigger');

    expect(wrapper.findAll('.grid-tile').map(tile => tile.attributes('data-session-id'))).toEqual(['b', 'c']);
    expect(wrapper.find('[data-chip="a"]').classes()).toContain('grid-chip--off');
    expect(processBindingForSession).not.toHaveBeenCalled();
  });

  it('A on a placeholder asks main to give the session back', async () => {
    const t = await open(snapshotOf(['a', 'b'], ['b']));
    wrapper = t.wrapper;
    await focusGrid(t);

    await press('DPadRight', 'DPadRight', 'A');

    expect(t.calls.gridTakeBack).toEqual([['b']]);
    expect(useGridStore().ownerId).toBeNull();
  });

  it('losing OS focus greys the cursor and stops the pad; the cursor is still there on return', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    await focusGrid(t);
    await press('DPadRight', 'DPadRight');

    t.listeners.onGridPadOwner!(null);
    await flushPromises();
    expect(wrapper.find('.grid-tile--pad').classes()).toContain('grid-tile--pad-idle');
    await press('DPadLeft', 'A');
    expect(useGridStore().padCursor).toBe('b');
    expect(useGridStore().ownerId).toBeNull();

    await focusGrid(t);
    expect(wrapper.find('.grid-tile--pad').classes()).not.toContain('grid-tile--pad-idle');
    await press('DPadLeft');
    expect(useGridStore().padCursor).toBe('a');
  });

  it('another grid taking focus stops this one too', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    t.listeners.onGridPadOwner!(2);
    await flushPromises();

    await press('DPadRight');
    expect(wrapper.find('.grid-tile--pad').exists()).toBe(false);
  });

  it('a button released after focus moved on still ends a held binding', async () => {
    const t = await open(snapshotOf(['a']));
    wrapper = t.wrapper;
    pad.release('RightTrigger');
    expect(processConfigRelease).toHaveBeenCalledWith('RightTrigger');
  });

  it('a pad press does not reach the terminal while the HUD is up, but B still steps back', async () => {
    const t = await open(snapshotOf(['a', 'b']));
    wrapper = t.wrapper;
    await focusGrid(t);
    await press('DPadRight', 'A');
    tapCtrl();
    await flushPromises();
    expect(wrapper.find('.grid-hud').exists()).toBe(true);
    expect(wrapper.find('.grid-hud').text()).toContain('Pad → sess-a');

    await press('X');
    expect(processBindingForSession).not.toHaveBeenCalled();
    await press('B');
    expect(useGridStore().ownerId).toBeNull();
  });
});
