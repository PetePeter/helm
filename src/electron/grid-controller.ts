import type { GridRegistry } from '../session/grid-registry.js';
import type { SessionInfo } from '../types/session.js';
import type { GridSnapshot } from '../types/grid.js';
import type { WindowManager } from './window-manager.js';
import { logger } from '../utils/logger.js';

/**
 * GridController — moves sessions between the main window and grid windows.
 *
 * The registry decides WHAT moves (placement state); this decides what that
 * means for the PTY: which renderer owns a session's terminal (`WindowManager`
 * routes `pty:data` and authorises `pty:write`/`pty:resize` from that mapping)
 * and which sessions the main window must treat as "away".
 *
 * Only the OS-window creation and the broadcast are injected, so everything
 * else runs against the real registry and window manager in tests.
 */

/** What the controller needs from one grid BrowserWindow. */
export interface GridWindowPort {
  readonly windowId: number;
  focus(): void;
  close(): void;
  focusTile(sessionId: string): void;
}

export interface GridControllerDeps {
  registry: GridRegistry;
  windowManager: Pick<WindowManager, 'assignSessionToWindow' | 'unassignSession' | 'unregisterWindow'>;
  sessions: {
    getSession(id: string): Pick<SessionInfo, 'id' | 'remote'> | null | undefined;
    updateSession(id: string, patch: Partial<SessionInfo>): void;
  };
  /**
   * Create and show the OS window for `gridId`. The caller wires the window's
   * `closed` event to `onWindowClosed(gridId)`.
   */
  openWindow(gridId: number): GridWindowPort;
  broadcast(snapshot: GridSnapshot): void;
}

export type GridResult<T = object> = ({ success: true } & T) | { success: false; error: string };

export class GridController {
  private windows = new Map<number, GridWindowPort>();

  constructor(private readonly deps: GridControllerDeps) {}

  /** Open a NEW grid with these sessions. Sessions already in a grid move out of it. */
  open(sessionIds: readonly string[]): GridResult<{ gridId: number }> {
    const ids = [...new Set(sessionIds)];
    if (ids.length === 0) return { success: false, error: 'Select at least one session' };
    for (const id of ids) {
      const session = this.deps.sessions.getSession(id);
      if (!session) return { success: false, error: `Session not found: ${id}` };
      // A fleet peer's session has no local PTY to hand to a window.
      if (session.remote) return { success: false, error: 'A remote session cannot be shown in a grid' };
    }

    const undo = this.deps.registry.checkpoint();
    const { gridId, closedGrids } = this.deps.registry.open(ids);
    let port: GridWindowPort;
    try {
      port = this.deps.openWindow(gridId);
    } catch (error) {
      logger.error(`[Grid] Failed to open grid window: ${error}`);
      // Nothing has moved yet: ownership and every window are as they were, so only the
      // bookkeeping is undone. Sessions stay with the grids that held them.
      undo();
      this.broadcast();
      return { success: false, error: String(error) };
    }
    this.windows.set(gridId, port);

    for (const id of ids) this.place(id, port.windowId);
    this.closeWindows(closedGrids);
    this.broadcast();
    logger.info(`[Grid] Opened Grid ${gridId} with ${ids.length} session(s)`);
    return { success: true, gridId };
  }

  /** The session goes back to the main window; its tile stays as a placeholder. */
  pullToMain(sessionId: string): GridResult {
    if (!this.deps.registry.pullToMain(sessionId)) return { success: false, error: 'Session is not in a grid' };
    this.release(sessionId);
    this.broadcast();
    return { success: true };
  }

  /** A placeholder tile's session comes back from the main window into the grid. */
  takeBack(sessionId: string): GridResult {
    const gridId = this.deps.registry.gridOf(sessionId);
    const port = gridId === undefined ? undefined : this.windows.get(gridId);
    if (!port || !this.deps.registry.returnToGrid(sessionId)) return { success: false, error: 'Session has no placeholder tile' };
    this.place(sessionId, port.windowId);
    this.broadcast();
    return { success: true };
  }

  /** Drop a tile. A session still placed in the grid goes back to main; an empty grid closes. */
  removeTile(sessionId: string): GridResult {
    const removed = this.deps.registry.removeSession(sessionId);
    if (!removed) return { success: false, error: 'Session is not in a grid' };
    if (removed.wasPlaced) this.release(sessionId);
    if (removed.gridClosed) this.closeWindows([removed.gridId]);
    this.broadcast();
    return { success: true };
  }

  /** The session itself is gone (closed, or its process exited): its tile leaves at once. */
  sessionGone(sessionId: string): void {
    this.deps.windowManager.unassignSession(sessionId);
    const removed = this.deps.registry.removeSession(sessionId);
    if (!removed) return;
    if (removed.gridClosed) this.closeWindows([removed.gridId]);
    this.broadcast();
  }

  /** The OS window closed (the user, a renderer crash or a profile switch): everything in it returns to main. */
  onWindowClosed(gridId: string | number): void {
    const id = Number(gridId);
    const port = this.windows.get(id);
    this.windows.delete(id);
    for (const sessionId of this.deps.registry.closeGrid(id)) this.release(sessionId);
    if (port) this.deps.windowManager.unregisterWindow(port.windowId);
    this.broadcast();
  }

  /** Bring a session's grid forward and focus its tile. */
  focusSession(sessionId: string): GridResult {
    const gridId = this.deps.registry.gridOf(sessionId);
    const port = gridId === undefined ? undefined : this.windows.get(gridId);
    if (!port) return { success: false, error: 'Session is not in a grid' };
    port.focus();
    if (this.deps.registry.placementOf(sessionId).kind === 'grid') port.focusTile(sessionId);
    return { success: true };
  }

  getSnapshot(): GridSnapshot {
    return this.deps.registry.snapshot();
  }

  /** Hand the PTY to a grid window: output, input and resize now belong to it. */
  private place(sessionId: string, windowId: number): void {
    this.deps.windowManager.assignSessionToWindow(sessionId, windowId);
    this.setWindowId(sessionId, windowId);
  }

  /** Hand the PTY back to the main window. */
  private release(sessionId: string): void {
    this.deps.windowManager.unassignSession(sessionId);
    this.setWindowId(sessionId, undefined);
  }

  private setWindowId(sessionId: string, windowId: number | undefined): void {
    try {
      this.deps.sessions.updateSession(sessionId, { windowId });
    } catch {
      // The session may already be gone (PTY exit raced this move).
    }
  }

  private closeWindows(gridIds: readonly number[]): void {
    for (const id of gridIds) this.windows.get(id)?.close();
  }

  private broadcast(): void {
    this.deps.broadcast(this.deps.registry.snapshot());
  }
}
