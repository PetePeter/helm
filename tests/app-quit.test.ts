/**
 * How Helm quits. The fake app follows Electron's order: quit() asks before-quit, then closes every
 * window, and exits once the last is gone; one refusing window cancels the quit. Closing the last
 * window without a quit running raises window-all-closed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { AppQuit, CLEANUP_TIMEOUT_MS } from '../src/electron/app-quit';

class FakeWindow {
  destroyed = false;
  hidden = false;
  /** A page that blocks its own close: beforeunload, or a hung renderer. */
  refuses = false;
  constructor(private app: FakeApp, readonly name: string) { app.open.push(this); }
  isDestroyed() { return this.destroyed; }
  hide() { this.hidden = true; }
  close() {
    if (this.destroyed) return;
    let prevented = this.refuses;
    if (this.name === 'main') this.app.flow.onMainWindowClose({ preventDefault: () => { prevented = true; } });
    if (prevented) { this.app.quitting = false; return; }
    this.app.log.push(`${this.name} saved`);
    this.destroy();
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.app.open = this.app.open.filter(win => win !== this);
    if (this.app.open.length > 0) return;
    if (this.app.quitting) this.app.exit();
    else this.app.flow.onAllWindowsClosed();
  }
}

class FakeApp {
  open: FakeWindow[] = [];
  log: string[] = [];
  asked = 0;
  quitting = false;
  finishCleanup!: () => void;
  failCleanup!: (error: Error) => void;
  readonly flow: AppQuit;
  readonly main: FakeWindow;

  constructor(grids = 0) {
    this.flow = new AppQuit({
      quit: () => this.quit(),
      windows: () => this.open,
      askToClose: () => { this.asked++; },
      cleanup: () => () => {
        this.log.push('cleanup');
        return new Promise<void>((resolve, reject) => { this.finishCleanup = resolve; this.failCleanup = reject; });
      },
      staysOpenWithoutWindows: false,
    });
    this.main = new FakeWindow(this, 'main');
    for (let n = 1; n <= grids; n++) new FakeWindow(this, `grid ${n}`);
  }
  window(name: string) { return this.open.find(win => win.name === name)!; }
  quit() {
    let prevented = false;
    this.flow.onBeforeQuit({ preventDefault: () => { prevented = true; } });
    if (prevented) return;
    this.quitting = true;
    if (this.open.length === 0) this.exit();
    for (const win of [...this.open]) win.close();
  }
  exit() { this.log.push('exit'); }
  closeHelm() { this.main.close(); this.flow.onCloseAnswer(true); }
  count(entry: string) { return this.log.filter(line => line === entry).length; }
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('quitting Helm', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([0, 1, 2])('Close Helm with %i grid window(s) open: windows save, one cleanup, one exit', async (grids) => {
    const app = new FakeApp(grids);
    app.closeHelm();
    await settle();
    const saves = ['main saved', ...Array.from({ length: grids }, (_, i) => `grid ${i + 1} saved`)];
    // What a window saves as it closes, and grid sessions going home, must land before the cleanup's last save.
    expect(app.log).toEqual([...saves, 'cleanup']);

    app.finishCleanup();
    await vi.runAllTimersAsync();
    expect(app.log).toEqual([...saves, 'cleanup', 'exit']);
    expect(app.asked).toBe(1);
  });

  it('asks once, and a cancelled question leaves everything open', async () => {
    const app = new FakeApp(1);
    app.main.close();
    app.flow.onCloseAnswer(false);
    await vi.runAllTimersAsync();
    expect(app.open).toHaveLength(2);
    expect(app.open.some(win => win.hidden)).toBe(false);
    expect(app.log).toEqual([]);

    app.main.close();
    expect(app.asked).toBe(2);
  });

  it('closing only a grid window leaves Helm open', async () => {
    const app = new FakeApp(1);
    app.window('grid 1').close();
    await vi.runAllTimersAsync();
    expect(app.log).toEqual(['grid 1 saved']);
    expect(app.open).toEqual([app.main]);
  });

  it('a window that refuses to close cannot keep a hidden Helm running', async () => {
    const app = new FakeApp(2);
    app.window('grid 1').refuses = true;
    app.closeHelm();
    expect(app.open.every(win => win.hidden)).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(app.count('cleanup')).toBe(1);

    app.finishCleanup();
    await vi.runAllTimersAsync();
    expect(app.log.at(-1)).toBe('exit');
    expect(app.count('exit')).toBe(1);
  });

  it('a restart or update quit is not cut short by a second quit or by closing the last window', async () => {
    const app = new FakeApp(1);
    app.quit();
    app.quit();
    app.window('grid 1').close();
    app.main.close();
    await settle();
    expect(app.asked).toBe(0);
    expect(app.count('cleanup')).toBe(1);
    expect(app.count('exit')).toBe(0);

    app.finishCleanup();
    await vi.runAllTimersAsync();
    expect(app.count('exit')).toBe(1);
  });

  it.each(['fails', 'hangs'])('a cleanup that %s still ends in one exit', async (how) => {
    const app = new FakeApp(1);
    app.quit();
    if (how === 'fails') app.failCleanup(new Error('disk'));
    else {
      await vi.advanceTimersByTimeAsync(CLEANUP_TIMEOUT_MS - 1);
      expect(app.count('exit')).toBe(0);
    }
    await vi.runAllTimersAsync();
    expect(app.count('exit')).toBe(1);
    expect(app.asked).toBe(0);
  });
});
