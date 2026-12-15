import { beforeEach, describe, expect, it } from 'vitest';
import { GridController, type GridWindowPort } from '../src/electron/grid-controller';
import { GridRegistry } from '../src/session/grid-registry';
import { WindowManager } from '../src/electron/window-manager';
import type { GridSnapshot } from '../src/types/grid';

/** Real registry and real window manager; only the OS window and the broadcast are fakes (the Electron edge). */
class FakeWindow implements GridWindowPort {
  focused = 0;
  closed = false;
  focusedTiles: string[] = [];
  constructor(readonly windowId: number, private onClose: () => void) {}
  focus(): void { this.focused++; }
  close(): void { if (this.closed) return; this.closed = true; this.onClose(); }
  focusTile(id: string): void { this.focusedTiles.push(id); }
}

function setup(sessionIds: string[]) {
  const registry = new GridRegistry();
  const windowManager = new WindowManager();
  const windowIds = new Map<string, number | undefined>(sessionIds.map(id => [id, undefined]));
  const snapshots: GridSnapshot[] = [];
  const windows = new Map<number, FakeWindow>();
  let nextWindowId = 100;
  let failOpen = false;

  const controller: GridController = new GridController({
    registry,
    windowManager,
    sessions: {
      getSession: id => (windowIds.has(id) ? { id } : null),
      updateSession: (id, patch) => {
        if (!windowIds.has(id)) throw new Error('gone');
        if ('windowId' in patch) windowIds.set(id, patch.windowId);
      },
    },
    openWindow: gridId => {
      if (failOpen) throw new Error('window failed');
      const win = new FakeWindow(nextWindowId++, () => controller.onWindowClosed(gridId));
      windows.set(gridId, win);
      return win;
    },
    broadcast: snapshot => snapshots.push(snapshot),
  });
  return {
    controller, registry, windowManager, windowIds, windows, snapshots,
    setFailOpen: (v: boolean) => { failOpen = v; },
  };
}

describe('GridController placement and PTY ownership', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup(['a', 'b', 'c', 'd']); });

  it('hands every opened session to the grid window and marks it away from main', () => {
    const res = ctx.controller.open(['a', 'b']);
    expect(res.success).toBe(true);
    const gridId = (res as { gridId: number }).gridId;
    const winId = ctx.windows.get(gridId)!.windowId;

    expect(ctx.windowManager.getWindowIdForSession('a')).toBe(winId);
    expect(ctx.windowManager.getWindowIdForSession('b')).toBe(winId);
    expect(ctx.windowManager.getWindowIdForSession('c')).toBeUndefined();
    expect(ctx.windowIds.get('a')).toBe(winId);
    expect(ctx.snapshots.at(-1)!.grids[0].sessionIds).toEqual(['a', 'b']);
  });

  it('refuses an empty selection, an unknown session and a remote peer session', () => {
    expect(ctx.controller.open([])).toMatchObject({ success: false });
    expect(ctx.controller.open(['a', 'nope'])).toMatchObject({ success: false });
    expect(ctx.registry.snapshot().grids).toEqual([]);

    const remote = new GridController({
      registry: ctx.registry, windowManager: ctx.windowManager,
      sessions: { getSession: id => ({ id, remote: { peerId: 'p', sessionId: id } }), updateSession: () => {} },
      openWindow: () => { throw new Error('should not open'); }, broadcast: () => {},
    });
    expect(remote.open(['a'])).toMatchObject({ success: false });
  });

  it('pulling a session to main releases the PTY to main and keeps a placeholder tile', () => {
    const { gridId } = ctx.controller.open(['a', 'b']) as { gridId: number };

    expect(ctx.controller.pullToMain('a')).toEqual({ success: true });

    expect(ctx.windowManager.getWindowIdForSession('a')).toBeUndefined();
    expect(ctx.windowManager.getWindowIdForSession('b')).toBeDefined();
    expect(ctx.windowIds.get('a')).toBeUndefined();
    const grid = ctx.snapshots.at(-1)!.grids.find(g => g.id === gridId)!;
    expect(grid.sessionIds).toEqual(['a', 'b']);
    expect(grid.inMain).toEqual(['a']);
  });

  it('taking a placeholder back reassigns the PTY to the grid window', () => {
    const { gridId } = ctx.controller.open(['a']) as { gridId: number };
    ctx.controller.pullToMain('a');

    expect(ctx.controller.takeBack('a')).toEqual({ success: true });

    expect(ctx.windowManager.getWindowIdForSession('a')).toBe(ctx.windows.get(gridId)!.windowId);
    expect(ctx.snapshots.at(-1)!.grids[0].inMain).toEqual([]);
  });

  it('refuses to take back a session that is already placed', () => {
    ctx.controller.open(['a']);
    expect(ctx.controller.takeBack('a')).toMatchObject({ success: false });
  });

  it('moves a session between grids so only one window ever owns it', () => {
    const g1 = (ctx.controller.open(['a', 'b']) as { gridId: number }).gridId;
    const g2 = (ctx.controller.open(['b', 'c']) as { gridId: number }).gridId;

    expect(ctx.windowManager.getWindowIdForSession('b')).toBe(ctx.windows.get(g2)!.windowId);
    expect(ctx.windowManager.getSessionsInWindow(ctx.windows.get(g1)!.windowId)).toEqual(['a']);
  });

  it('closes a grid window that loses its last session to a newer grid', () => {
    const g1 = (ctx.controller.open(['a']) as { gridId: number }).gridId;
    ctx.controller.open(['a', 'b']);

    expect(ctx.windows.get(g1)!.closed).toBe(true);
    expect(ctx.registry.snapshot().grids.map(g => g.id)).not.toContain(g1);
    expect(ctx.windowManager.getWindowIdForSession('a')).not.toBe(ctx.windows.get(g1)!.windowId);
  });

  it('rolls back and reports when the window cannot be created', () => {
    ctx.setFailOpen(true);
    expect(ctx.controller.open(['a'])).toMatchObject({ success: false });
    expect(ctx.registry.snapshot().grids).toEqual([]);
    expect(ctx.windowManager.getWindowIdForSession('a')).toBeUndefined();
  });

  it('a failed open leaves sessions in the grid that held them, still owned by its window', () => {
    const g1 = (ctx.controller.open(['a', 'b']) as { gridId: number }).gridId;
    const win1 = ctx.windows.get(g1)!;
    ctx.controller.pullToMain('b');
    ctx.snapshots.length = 0;

    ctx.setFailOpen(true);
    expect(ctx.controller.open(['a', 'b', 'c'])).toMatchObject({ success: false });

    expect(ctx.registry.placementOf('a')).toEqual({ kind: 'grid', gridId: g1 });
    expect(ctx.registry.placementOf('b')).toEqual({ kind: 'main' });
    expect(ctx.registry.gridOf('b')).toBe(g1);
    expect(ctx.windowManager.getWindowIdForSession('a')).toBe(win1.windowId);
    expect(ctx.windowManager.getWindowIdForSession('c')).toBeUndefined();
    expect(win1.closed).toBe(false);
    expect(ctx.snapshots.at(-1)!.grids.find(g => g.id === g1)!.sessionIds).toEqual(['a', 'b']);
  });

  it('a failed open does not close the window of a grid it would have emptied', () => {
    const g1 = (ctx.controller.open(['a']) as { gridId: number }).gridId;
    ctx.setFailOpen(true);
    expect(ctx.controller.open(['a'])).toMatchObject({ success: false });
    expect(ctx.windows.get(g1)!.closed).toBe(false);
    expect(ctx.registry.placementOf('a')).toEqual({ kind: 'grid', gridId: g1 });
  });
});

describe('GridController return-on-close', () => {
  it('returns every placed session to main when the grid window closes, placeholders included in the count', () => {
    const ctx = setup(['a', 'b', 'c']);
    const { gridId } = ctx.controller.open(['a', 'b', 'c']) as { gridId: number };
    ctx.controller.pullToMain('b');

    ctx.windows.get(gridId)!.close();

    for (const id of ['a', 'b', 'c']) {
      expect(ctx.windowManager.getWindowIdForSession(id)).toBeUndefined();
      expect(ctx.windowIds.get(id)).toBeUndefined();
    }
    expect(ctx.snapshots.at(-1)!.grids).toEqual([]);
  });

  it('is safe when the window-closed signal arrives twice', () => {
    const ctx = setup(['a']);
    const { gridId } = ctx.controller.open(['a']) as { gridId: number };
    ctx.controller.onWindowClosed(gridId);
    expect(() => ctx.controller.onWindowClosed(gridId)).not.toThrow();
  });

  it('removes a closed session from its grid and closes the window when it was the last', () => {
    const ctx = setup(['a', 'b']);
    const { gridId } = ctx.controller.open(['a', 'b']) as { gridId: number };

    ctx.controller.sessionGone('a');
    expect(ctx.snapshots.at(-1)!.grids[0].sessionIds).toEqual(['b']);
    expect(ctx.windowManager.getWindowIdForSession('a')).toBeUndefined();
    expect(ctx.windows.get(gridId)!.closed).toBe(false);

    ctx.controller.sessionGone('b');
    expect(ctx.windows.get(gridId)!.closed).toBe(true);
  });

  it('ignores a closing session that was never in a grid', () => {
    const ctx = setup(['a']);
    const before = ctx.snapshots.length;
    ctx.controller.sessionGone('a');
    expect(ctx.snapshots.length).toBe(before);
  });

  it('removing a placed tile sends the session home; removing a placeholder just drops it', () => {
    const ctx = setup(['a', 'b', 'c']);
    ctx.controller.open(['a', 'b', 'c']);
    ctx.controller.pullToMain('b');

    ctx.controller.removeTile('a');
    expect(ctx.windowManager.getWindowIdForSession('a')).toBeUndefined();
    ctx.controller.removeTile('b');

    expect(ctx.snapshots.at(-1)!.grids[0].sessionIds).toEqual(['c']);
    expect(ctx.windowManager.getWindowIdForSession('c')).toBeDefined();
  });
});

describe('GridController focus', () => {
  it('raises the grid and focuses a placed tile, but only raises for a placeholder', () => {
    const ctx = setup(['a', 'b']);
    const { gridId } = ctx.controller.open(['a', 'b']) as { gridId: number };
    ctx.controller.pullToMain('b');
    const win = ctx.windows.get(gridId)!;

    expect(ctx.controller.focusSession('a')).toEqual({ success: true });
    expect(ctx.controller.focusSession('b')).toEqual({ success: true });

    expect(win.focused).toBe(2);
    expect(win.focusedTiles).toEqual(['a']);
    expect(ctx.controller.focusSession('zzz')).toMatchObject({ success: false });
  });
});
