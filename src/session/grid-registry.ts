import { EventEmitter } from 'events';
import type { GridInfo, GridSnapshot, SessionPlacement } from '../types/grid.js';

/**
 * GridRegistry — where every session lives: the main window or one grid tile.
 *
 * Pure bookkeeping, no Electron. The IPC edge (`grid-handlers.ts`) owns the
 * windows and the PTY ownership handshake and calls this to decide *what* moves;
 * it hands every method's result back to the renderers as a snapshot.
 *
 * The invariants this class exists to hold:
 *  - a session belongs to at most ONE grid (membership is exclusive);
 *  - a member is either placed in its grid or "in main" (its tile is then a
 *    placeholder the user can take back or drop);
 *  - a grid with no members is gone.
 */

interface Grid {
  id: number;
  members: string[];
  inMain: Set<string>;
}

export interface OpenResult {
  gridId: number;
  /** Sessions that were placed in another grid and now belong to this one. */
  stolenFromGrids: string[];
  /** Grids that lost their last member and were removed. */
  closedGrids: number[];
}

export interface RemoveResult {
  gridId: number;
  /** True when the session's terminal was in the grid, so it must hand the PTY back to main. */
  wasPlaced: boolean;
  /** True when this was the grid's last member. */
  gridClosed: boolean;
}

export class GridRegistry extends EventEmitter {
  private grids = new Map<number, Grid>();
  private gridOfSession = new Map<string, number>();
  private nextId = 1;

  /**
   * Open a new grid with `sessionIds`. A session already in another grid moves
   * here — a grid keeps the set it opened with and nothing is added later.
   */
  open(sessionIds: readonly string[]): OpenResult {
    const members = [...new Set(sessionIds)];
    if (members.length === 0) throw new Error('A grid needs at least one session');

    const stolenFromGrids: string[] = [];
    const closedGrids: number[] = [];
    for (const sessionId of members) {
      const previous = this.gridOfSession.get(sessionId);
      if (previous === undefined) continue;
      const grid = this.grids.get(previous)!;
      if (!grid.inMain.has(sessionId)) stolenFromGrids.push(sessionId);
      this.detachMember(grid, sessionId);
      if (grid.members.length === 0 && !closedGrids.includes(grid.id)) {
        this.grids.delete(grid.id);
        closedGrids.push(grid.id);
      }
    }

    const id = this.nextId++;
    this.grids.set(id, { id, members, inMain: new Set() });
    for (const sessionId of members) this.gridOfSession.set(sessionId, id);
    this.emitChanged();
    return { gridId: id, stolenFromGrids, closedGrids };
  }

  /**
   * Remember the current placement; the returned function puts it back exactly
   * (members, placeholders, emptied grids) and announces it. For a multi-step
   * operation that can fail partway, like opening a window. Grid ids are not
   * rewound, so an undone grid's id is never handed out again.
   */
  checkpoint(): () => void {
    const grids = new Map<number, Grid>();
    for (const [id, grid] of this.grids) grids.set(id, { id, members: [...grid.members], inMain: new Set(grid.inMain) });
    const gridOfSession = new Map(this.gridOfSession);
    return () => {
      this.grids = new Map([...grids].map(([id, grid]) => [id, { id, members: [...grid.members], inMain: new Set(grid.inMain) }]));
      this.gridOfSession = new Map(gridOfSession);
      this.emitChanged();
    };
  }

  /**
   * Remove a grid. Returns the sessions whose terminal was in it — the caller
   * hands those back to main. Placeholder members were already in main.
   */
  closeGrid(gridId: number): string[] {
    const grid = this.grids.get(gridId);
    if (!grid) return [];
    const returned = grid.members.filter(id => !grid.inMain.has(id));
    for (const id of grid.members) this.gridOfSession.delete(id);
    this.grids.delete(gridId);
    this.emitChanged();
    return returned;
  }

  /** Bring a placed session back to the main window; its tile becomes a placeholder. */
  pullToMain(sessionId: string): boolean {
    const grid = this.gridFor(sessionId);
    if (!grid || grid.inMain.has(sessionId)) return false;
    grid.inMain.add(sessionId);
    this.emitChanged();
    return true;
  }

  /** The user took a placeholder's session back into its tile. */
  returnToGrid(sessionId: string): boolean {
    const grid = this.gridFor(sessionId);
    if (!grid || !grid.inMain.has(sessionId)) return false;
    grid.inMain.delete(sessionId);
    this.emitChanged();
    return true;
  }

  /**
   * Drop a session's tile. Used for "Remove tile" on a placeholder and when the
   * session itself closes (it simply leaves; nothing is handed back).
   */
  removeSession(sessionId: string): RemoveResult | null {
    const grid = this.gridFor(sessionId);
    if (!grid) return null;
    const wasPlaced = !grid.inMain.has(sessionId);
    this.detachMember(grid, sessionId);
    const gridClosed = grid.members.length === 0;
    if (gridClosed) this.grids.delete(grid.id);
    this.emitChanged();
    return { gridId: grid.id, wasPlaced, gridClosed };
  }

  /** Where a session's terminal currently is. */
  placementOf(sessionId: string): SessionPlacement {
    const grid = this.gridFor(sessionId);
    if (!grid || grid.inMain.has(sessionId)) return { kind: 'main' };
    return { kind: 'grid', gridId: grid.id };
  }

  /** The grid a session belongs to, whether its terminal is placed there or in main. */
  gridOf(sessionId: string): number | undefined {
    return this.gridOfSession.get(sessionId);
  }

  /** Sessions whose terminal is in a grid right now. Main must skip these when cycling. */
  placedSessionIds(): string[] {
    const out: string[] = [];
    for (const grid of this.grids.values()) {
      for (const id of grid.members) if (!grid.inMain.has(id)) out.push(id);
    }
    return out;
  }

  /** Sessions whose terminal is in grid `gridId`. */
  placedIn(gridId: number): string[] {
    const grid = this.grids.get(gridId);
    return grid ? grid.members.filter(id => !grid.inMain.has(id)) : [];
  }

  hasGrid(gridId: number): boolean {
    return this.grids.has(gridId);
  }

  snapshot(): GridSnapshot {
    const grids: GridInfo[] = [...this.grids.values()].map(grid => ({
      id: grid.id,
      name: `Grid ${grid.id}`,
      sessionIds: [...grid.members],
      inMain: grid.members.filter(id => grid.inMain.has(id)),
    }));
    return { grids };
  }

  private gridFor(sessionId: string): Grid | undefined {
    const id = this.gridOfSession.get(sessionId);
    return id === undefined ? undefined : this.grids.get(id);
  }

  private detachMember(grid: Grid, sessionId: string): void {
    grid.members = grid.members.filter(id => id !== sessionId);
    grid.inMain.delete(sessionId);
    this.gridOfSession.delete(sessionId);
  }

  private emitChanged(): void {
    this.emit('changed', this.snapshot());
  }
}
