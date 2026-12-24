/**
 * How a running Helm quits, whatever windows are open. The rules, apart from main-app.ts's Electron
 * wiring so they can be tested:
 *
 * - "Close Helm" hides and closes every window, then quits. The windows go first because some save as
 *   they close (walkthrough bounds, typing counts) and a grid hands its sessions back to main: all of
 *   that must land before the cleanup saves for the last time.
 * - Restart and update call app.quit() themselves; their windows close after the cleanup.
 * - Either way the cleanup runs once, and nothing quits past it while it runs.
 * - No window can hold up the quit: the user would be left with a running Helm and nothing to see.
 */
import { logger } from '../utils/logger.js';

export interface QuitWindow {
  isDestroyed(): boolean;
  hide(): void;
  close(): void;
  destroy(): void;
}

export interface AppQuitDeps {
  quit(): void;
  /** Every open window of the app, the main one included. */
  windows(): QuitWindow[];
  /** Show the main window's "Close Helm?" question. */
  askToClose(): void;
  /** The shutdown work, or null while there is nothing to clean up yet. */
  cleanup(): (() => Promise<void>) | null;
  /** macOS: closing the last window does not quit. */
  staysOpenWithoutWindows: boolean;
}

/** Upper bound on the cleanup; past this Helm quits regardless, so a wedged resource can never block a restart. */
export const CLEANUP_TIMEOUT_MS = 5000;
/** How long a window may take to close before the quit goes on without it. */
export const WINDOW_CLOSE_TIMEOUT_MS = 1000;

export class AppQuit {
  private phase: 'running' | 'closing-windows' | 'cleaning' | 'cleaned' = 'running';
  private closeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: AppQuitDeps) {}

  /** The main window is asked to close: by the user while Helm runs, by the quit itself later. */
  onMainWindowClose(event: { preventDefault(): void }): void {
    if (this.phase !== 'running') return;
    event.preventDefault();
    this.deps.askToClose();
  }

  onCloseAnswer(confirmed: boolean): void {
    if (!confirmed || this.phase !== 'running') return;
    this.phase = 'closing-windows';
    const windows = this.openWindows();
    for (const win of windows) win.hide();
    // Normally the last window to close quits, see onAllWindowsClosed().
    this.closeTimer = setTimeout(() => {
      logger.warn('[Main] A window did not close in time — quitting anyway');
      this.deps.quit();
    }, WINDOW_CLOSE_TIMEOUT_MS);
    for (const win of windows) if (!win.isDestroyed()) win.close();
  }

  onAllWindowsClosed(): void {
    if (this.phase === 'running' && this.deps.staysOpenWithoutWindows) return;
    this.deps.quit();
  }

  onBeforeQuit(event: { preventDefault(): void }): void {
    if (this.phase === 'cleaned') return;
    if (this.phase === 'cleaning') {
      // Quitting now would skip the rest of the cleanup; it quits by itself when done.
      event.preventDefault();
      return;
    }
    const cleanup = this.deps.cleanup();
    if (!cleanup) return;
    event.preventDefault();
    this.phase = 'cleaning';
    if (this.closeTimer) clearTimeout(this.closeTimer);
    void this.cleanUpAndQuit(cleanup);
  }

  private async cleanUpAndQuit(cleanup: () => Promise<void>): Promise<void> {
    logger.info('[Main] App quitting — running cleanup before exit');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cleanup(),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            logger.warn('[Main] Cleanup timed out — quitting anyway');
            resolve();
          }, CLEANUP_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      logger.error(`[Main] Cleanup failed during quit: ${error}`);
    }
    clearTimeout(timer);

    this.phase = 'cleaned';
    logger.info('[Main] Cleanup complete — quitting');
    // A window that still refuses (a page's beforeunload, a hung renderer) cancels Electron's quit.
    setTimeout(() => {
      for (const win of this.openWindows()) win.destroy();
    }, WINDOW_CLOSE_TIMEOUT_MS);
    // A real quit, so will-quit/quit fire and a pending app.relaunch() is honoured.
    this.deps.quit();
  }

  private openWindows(): QuitWindow[] {
    return this.deps.windows().filter(win => !win.isDestroyed());
  }
}
