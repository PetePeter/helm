/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GridTerminalHost, type GridTerminalViewLike, type GridViewOptions,
} from '../../renderer/grid/grid-terminal-host';

/** xterm is the DOM/canvas edge, so the view is the one fake; the host, its output queue and its ownership rules are real. */
class FakeView implements GridTerminalViewLike {
  written: string[] = [];
  replayed: string[] = [];
  disposed = false;
  interactive = false;
  focused = 0;
  scrolled: Array<[string, number]> = [];
  fontSize = 14;
  constructor(readonly options: GridViewOptions) {}
  write(data: string): void { this.written.push(data); }
  writeReplay(data: string): void { this.replayed.push(data); }
  fit(): void {}
  focus(): void { this.focused++; }
  dispose(): void { this.disposed = true; }
  getDimensions() { return { cols: 80, rows: 24 }; }
  setFontSize(px: number): void { this.fontSize = px; }
  setInteractive(enabled: boolean): void { this.interactive = enabled; }
  reveal(): void {}
  getSelection(): string { return ''; }
  hasSelection(): boolean { return false; }
  scroll(direction: 'up' | 'down', lines: number): void { this.scrolled.push([direction, lines]); }
}

function setup(attachReply: (id: string) => Promise<any> = async () => ({ success: true, replay: '' })) {
  const views = new Map<string, FakeView>();
  const attach = vi.fn(attachReply);
  const ptyWrite = vi.fn();
  const ptyResize = vi.fn();
  const fitAndSync = vi.fn((_id: string, _view: GridTerminalViewLike) => () => {});
  const parking = document.createElement('div');
  document.body.appendChild(parking);
  const host = new GridTerminalHost({
    attach,
    createView: (options) => { const v = new FakeView(options); views.set(options.sessionId, v); return v; },
    mouseTrackingFor: () => false,
    ptyWrite, ptyScrollInput: vi.fn(), ptyResize,
    onTitleChange: vi.fn(),
    fitAndSync,
    fontSize: () => 14,
    parking,
  });
  return { host, views, attach, ptyWrite, ptyResize, fitAndSync, parking };
}

describe('GridTerminalHost adoption', () => {
  it('builds the xterm from the main-process replay', async () => {
    const t = setup(async () => ({ success: true, replay: 'scrollback' }));
    expect(await t.host.adopt('a')).toBe(true);
    expect(t.views.get('a')!.replayed).toEqual(['scrollback']);
    // As a replay, never as live output: the xterm's answers to queries inside it are dropped.
    expect(t.views.get('a')!.written).toEqual([]);
  });

  it('refuses a session main did not hand to this window, and builds nothing', async () => {
    const t = setup(async () => ({ success: false, error: 'Renderer does not own session' }));
    expect(await t.host.adopt('a')).toBe(false);
    expect(t.views.size).toBe(0);
    expect(t.host.has('a')).toBe(false);
  });

  it('never attaches the same session twice, even for overlapping requests', async () => {
    const t = setup();
    await Promise.all([t.host.adopt('a'), t.host.adopt('a')]);
    await t.host.adopt('a');
    expect(t.attach).toHaveBeenCalledTimes(1);
  });

  it('forwards typed input and resizes to the session it belongs to', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.views.get('a')!.options.onData('ls\r');
    t.views.get('a')!.options.onResize(120, 30);
    expect(t.ptyWrite).toHaveBeenCalledWith('a', 'ls\r');
    expect(t.ptyResize).toHaveBeenCalledWith('a', 120, 30);
  });
});

describe('GridTerminalHost output routing', () => {
  it('queues output for a tile that is not on screen and replays it in order on mount', async () => {
    const t = setup();
    await t.host.adopt('a');
    const view = t.views.get('a')!;
    t.host.write('a', 'one');
    t.host.write('a', 'two');
    expect(view.written).toEqual([]);

    t.host.mount('a', document.createElement('div'));
    t.host.write('a', 'three');

    expect(view.written).toEqual(['onetwo', 'three']);
  });

  it('writes terminal queries at once so a CLI in a hidden tile never waits on a reply', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.host.write('a', '\x1b[6n');
    expect(t.views.get('a')!.written).toEqual(['\x1b[6n']);
  });

  it('ignores output for a session this window does not hold', () => {
    const t = setup();
    expect(() => t.host.write('ghost', 'x')).not.toThrow();
  });

  it('keeps the xterm and its scrollback when a tile leaves the screen', async () => {
    const t = setup();
    await t.host.adopt('a');
    const body = document.createElement('div');
    t.host.mount('a', body);
    t.host.unmount('a');
    expect(t.views.get('a')!.disposed).toBe(false);
    expect(body.childElementCount).toBe(0);
    expect(t.parking.childElementCount).toBe(1);
  });

  it('tells the PTY the tile size on mount', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.host.mount('a', document.createElement('div'));
    expect(t.fitAndSync).toHaveBeenCalledTimes(1);
  });
});

describe('GridTerminalHost scrolling', () => {
  it('scrolls one session\'s xterm and no other, and ignores a session it does not hold', async () => {
    const t = setup();
    await t.host.adopt('a');
    await t.host.adopt('b');

    t.host.scroll('b', 'up', 5);
    t.host.scroll('ghost', 'down', 1);

    expect(t.views.get('b')!.scrolled).toEqual([['up', 5]]);
    expect(t.views.get('a')!.scrolled).toEqual([]);
  });
});

describe('GridTerminalHost keyboard ownership', () => {
  it('lets only the owner take input and focuses it', async () => {
    const t = setup();
    await t.host.adopt('a');
    await t.host.adopt('b');

    t.host.setOwner('a');
    expect([t.views.get('a')!.interactive, t.views.get('b')!.interactive]).toEqual([true, false]);
    expect(t.views.get('a')!.focused).toBe(1);

    t.host.setOwner('b');
    expect([t.views.get('a')!.interactive, t.views.get('b')!.interactive]).toEqual([false, true]);
  });

  it('a tile adopted after the owner was chosen starts read-only unless it is the owner', async () => {
    const t = setup();
    t.host.setOwner('b');
    await t.host.adopt('a');
    await t.host.adopt('b');
    expect(t.views.get('a')!.interactive).toBe(false);
    expect(t.views.get('b')!.interactive).toBe(true);
  });

  it('nobody takes input when the owner is cleared', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.host.setOwner('a');
    t.host.setOwner(null);
    expect(t.views.get('a')!.interactive).toBe(false);
  });
});

describe('GridTerminalHost release and resize', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('release drops the xterm and its queued output and forgets ownership', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.host.setOwner('a');
    t.host.write('a', 'pending');
    t.host.release('a');

    expect(t.views.get('a')!.disposed).toBe(true);
    expect(t.host.has('a')).toBe(false);
    await t.host.adopt('a');
    expect(t.views.get('a')!.written).toEqual([]);
    expect(t.views.get('a')!.interactive).toBe(false);
  });

  it('debounces a burst of resizes into one PTY sync per tile', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.host.mount('a', document.createElement('div'));
    t.fitAndSync.mockClear();

    for (let i = 0; i < 10; i++) { t.host.scheduleFit('a'); vi.advanceTimersByTime(50); }
    expect(t.fitAndSync).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);

    expect(t.fitAndSync).toHaveBeenCalledTimes(1);
  });

  it('does not re-fit a tile that is not on screen', async () => {
    const t = setup();
    await t.host.adopt('a');
    t.host.scheduleFit('a');
    vi.advanceTimersByTime(500);
    expect(t.fitAndSync).not.toHaveBeenCalled();
  });

  it('zoom resizes every xterm then re-fits only what is mounted', async () => {
    const t = setup();
    await t.host.adopt('a');
    await t.host.adopt('b');
    t.host.mount('a', document.createElement('div'));
    t.fitAndSync.mockClear();

    t.host.setFontSize(18);
    vi.advanceTimersByTime(300);

    expect(t.views.get('a')!.fontSize).toBe(18);
    expect(t.views.get('b')!.fontSize).toBe(18);
    expect(t.fitAndSync).toHaveBeenCalledTimes(1);
  });
});
