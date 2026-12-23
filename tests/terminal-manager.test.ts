// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Polyfill ResizeObserver for jsdom
// ---------------------------------------------------------------------------

class MockResizeObserver {
  static lastInstance: MockResizeObserver | null = null;
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.lastInstance = this;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = MockResizeObserver;

// ---------------------------------------------------------------------------
// Mocks — xterm.js needs canvas/WebGL which jsdom doesn't support
// ---------------------------------------------------------------------------

/** Track created mock instances so tests can inspect them */
const terminalInstances: any[] = [];
const fitAddonInstances: any[] = [];
const searchAddonInstances: any[] = [];

function makeMockTerminal() {
  const t = {
    loadAddon: vi.fn(),
    open: vi.fn(),
    write: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
    clear: vi.fn(),
    dispose: vi.fn(),
    scrollToBottom: vi.fn(),
    scrollLines: vi.fn(),
    refresh: vi.fn(),
    _core: { _viewport: { queueSync: vi.fn() } },
    hasSelection: vi.fn().mockReturnValue(false),
    getSelection: vi.fn().mockReturnValue(''),
    clearSelection: vi.fn(),
    attachCustomKeyEventHandler: vi.fn(),
    attachCustomWheelEventHandler: vi.fn(),
    onData: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    onResize: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    onTitleChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    buffer: { active: { type: 'normal', baseY: 0, cursorY: 0, length: 30, getLine: vi.fn() } },
    cols: 120,
    rows: 30,
    options: {},
    parser: { registerCsiHandler: vi.fn().mockReturnValue({ dispose: vi.fn() }) },
  };
  terminalInstances.push(t);
  return t;
}

function makeMockFitAddon() {
  const f = { fit: vi.fn() };
  fitAddonInstances.push(f);
  return f;
}

function makeMockSearchAddon() {
  const s = {
    findNext: vi.fn().mockReturnValue(true),
    findPrevious: vi.fn().mockReturnValue(false),
  };
  searchAddonInstances.push(s);
  return s;
}

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: any) {
    const mock = makeMockTerminal();
    Object.assign(this, mock);
    return this;
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function (this: any) {
    const mock = makeMockFitAddon();
    Object.assign(this, mock);
    return this;
  }),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn(function (this: any) {
    return this;
  }),
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn(function (this: any) {
    const mock = makeMockSearchAddon();
    Object.assign(this, mock);
    return this;
  }),
}));

// ---------------------------------------------------------------------------
// Now import the modules under test (after mocks are registered)
// ---------------------------------------------------------------------------

import { TerminalView } from '../renderer/terminal/terminal-view';
import { TerminalManager } from '../renderer/terminal/terminal-manager';

// Helper to get the last created mock instance
function lastTerminal() { return terminalInstances[terminalInstances.length - 1]; }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createContainer(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

// ---------------------------------------------------------------------------
// TerminalView
// ---------------------------------------------------------------------------

describe('TerminalView', () => {
  let container: HTMLElement;

  beforeEach(() => {
    vi.clearAllMocks();
    terminalInstances.length = 0;
    fitAddonInstances.length = 0;
    searchAddonInstances.length = 0;
    container = createContainer();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('writeReplay drops xterm\'s answers to replayed queries until the replay has drained', () => {
    const onData = vi.fn();
    const view = new TerminalView({ sessionId: 'tv-replay', container, onData });
    const terminal = lastTerminal();
    const emit = terminal.onData.mock.calls[0][0] as (data: string) => void;

    view.writeReplay('old output\x1b[6n');
    emit('\x1b[1;1R'); // xterm answering the replayed cursor-position query
    expect(onData).not.toHaveBeenCalled();

    (terminal.write.mock.calls[0][1] as () => void)(); // xterm has parsed the replay
    emit('typed');
    expect(onData).toHaveBeenCalledWith('typed');
  });

  it('write() output is never gated: live queries are answered', () => {
    const onData = vi.fn();
    const view = new TerminalView({ sessionId: 'tv-live', container, onData });
    const emit = lastTerminal().onData.mock.calls[0][0] as (data: string) => void;
    view.write('live\x1b[6n');
    emit('\x1b[1;1R');
    expect(onData).toHaveBeenCalledWith('\x1b[1;1R');
  });
});

// ---------------------------------------------------------------------------
// TerminalManager
// ---------------------------------------------------------------------------

describe('TerminalManager', () => {
  let container: HTMLElement;
  let mockGamepadCli: Record<string, ReturnType<typeof vi.fn>>;
  let capturedPtyDataCb: ((sessionId: string, data: string) => void) | null;
  let capturedPtyExitCb: ((sessionId: string, exitCode: number) => void) | null;
  let capturedSessionUpdatedCb: ((session: { id: string; name?: string }) => void) | null;

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
    container = createContainer();

    capturedPtyDataCb = null;
    capturedPtyExitCb = null;
    capturedSessionUpdatedCb = null;

    mockGamepadCli = {
      ptySpawn: vi.fn().mockResolvedValue({ success: true }),
      ptyWrite: vi.fn(),
      ptyResize: vi.fn(),
      ptyKill: vi.fn(),
      onPtyData: vi.fn().mockImplementation((cb) => {
        capturedPtyDataCb = cb;
        return () => { capturedPtyDataCb = null; };
      }),
      onPtyExit: vi.fn().mockImplementation((cb) => {
        capturedPtyExitCb = cb;
        return () => { capturedPtyExitCb = null; };
      }),
      onSessionUpdated: vi.fn().mockImplementation((cb) => {
        capturedSessionUpdatedCb = cb;
        return () => { capturedSessionUpdatedCb = null; };
      }),
    };

    (window as any).gamepadCli = mockGamepadCli;
  });

  afterEach(() => {
    delete (window as any).gamepadCli;
    document.body.innerHTML = '';
  });

  it('returns false and cleans up if ptySpawn fails', async () => {
    mockGamepadCli.ptySpawn.mockResolvedValue({ success: false, error: 'nope' });

    const mgr = new TerminalManager(container);
    const ok = await mgr.createTerminal('s1', 'aider', 'aider');

    expect(ok).toBe(false);
    expect(mgr.has('s1')).toBe(false);
    expect(mgr.getCount()).toBe(0);

    mgr.dispose();
  });

  it('remembers PTY output that arrived before the readiness wait began', async () => {
    const mgr = new TerminalManager(container);
    await mgr.createTerminal('shell-early-output', 'shell', '');
    capturedPtyDataCb?.('shell-early-output', 'C:\\>');

    await expect(mgr.waitForFirstOutput('shell-early-output', 100)).resolves.toBeUndefined();
    mgr.dispose();
  });

  it('fails readiness if the shell exits before producing output', async () => {
    const mgr = new TerminalManager(container);
    await mgr.createTerminal('shell-exit', 'shell', '');
    const ready = mgr.waitForFirstOutput('shell-exit', 100);

    capturedPtyExitCb?.('shell-exit', 1);

    await expect(ready).rejects.toThrow('Shell exited before producing output');
    mgr.dispose();
  });

  it('fails readiness immediately when a terminal is detached before producing output', async () => {
    vi.useFakeTimers();
    const mgr = new TerminalManager(container);
    try {
      await mgr.createTerminal('shell-detach', 'shell', '');
      const ready = mgr.waitForFirstOutput('shell-detach', 10_000);

      mgr.detachTerminal('shell-detach');
      const result = expect(ready).rejects.toThrow('Terminal shell-detach was detached before producing output');
      await vi.advanceTimersByTimeAsync(10_000);
      await result;
    } finally {
      mgr.dispose();
      vi.useRealTimers();
    }
  });

  describe('hidden terminal output', () => {
    const writesOf = (mgr: TerminalManager, id: string) =>
      (mgr.getSession(id)!.view as any).terminal.write.mock.calls.map((c: unknown[]) => c[0]);

    it('defers output for a hidden terminal and writes it in order on switch', async () => {
      const mgr = new TerminalManager(container);
      await mgr.createTerminal('s1', 'aider', 'aider');
      await mgr.createTerminal('s2', 'claude', 'claude');
      mgr.switchTo('s1');

      capturedPtyDataCb!('s2', 'one ');
      capturedPtyDataCb!('s2', 'two');
      expect(writesOf(mgr, 's2')).not.toContain('one ');

      mgr.switchTo('s2');
      expect(writesOf(mgr, 's2').join('')).toContain('one two');
      mgr.dispose();
    });

    it('delivers terminal queries to a hidden terminal immediately so the CLI gets its reply', async () => {
      const mgr = new TerminalManager(container);
      await mgr.createTerminal('s1', 'aider', 'aider');
      await mgr.createTerminal('s2', 'claude', 'claude');
      mgr.switchTo('s1');

      capturedPtyDataCb!('s2', 'before ');
      capturedPtyDataCb!('s2', '\x1b[6n');
      expect(writesOf(mgr, 's2').join('')).toBe('before \x1b[6n');
      mgr.dispose();
    });
  });

  it('adopts a new host without recreating terminals, losing scrollback, or changing PTY target', async () => {
    const nextContainer = createContainer();
    const mgr = new TerminalManager(container);
    await mgr.createTerminal('adopt-1', 'claude', 'claude');

    const session = mgr.getSession('adopt-1')!;
    const terminalElement = session.element;
    const xtermDom = document.createElement('div');
    xtermDom.className = 'xterm';
    terminalElement.appendChild(xtermDom);
    mgr.writeToTerminal('adopt-1', 'scrollback line');
    const terminalCount = terminalInstances.length;

    expect(mgr.adoptHost(nextContainer)).toBe(true);

    expect(mgr.getSession('adopt-1')?.element).toBe(terminalElement);
    expect(nextContainer.firstChild).toBe(terminalElement);
    expect(terminalElement.firstChild).toBe(xtermDom);
    expect(mgr.getActiveSessionId()).toBe('adopt-1');
    expect(terminalInstances).toHaveLength(terminalCount);
    expect(terminalInstances[terminalInstances.length - 1].write).toHaveBeenCalledWith('scrollback line');

    const onData = terminalInstances[terminalInstances.length - 1].onData.mock.calls[0][0];
    onData('typed after adoption');
    expect(mockGamepadCli.ptyWrite).toHaveBeenCalledWith('adopt-1', 'typed after adoption');

    mgr.dispose();
  });

  // Regression: after a hidden dock tab (Chat) or a host move, xterm's viewport
  // kept a stale scroll height and lost focus, so PageUp/PageDown misbehaved.
  describe('reveal after hide / move / rebuild', () => {
    const resize = (width: number, height: number) =>
      MockResizeObserver.lastInstance!.callback(
        [{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);

    function expectRevealed(t: any) {
      expect(t._core._viewport.queueSync).toHaveBeenCalled();
      expect(t.refresh).toHaveBeenCalledWith(0, t.rows - 1);
      expect(t.focus).toHaveBeenCalled();
    }

    afterEach(() => vi.useRealTimers());

    it('reveals when the host comes back from a hidden tab, but not on a plain resize', async () => {
      vi.useFakeTimers();
      const mgr = new TerminalManager(container);
      await mgr.createTerminal('s1', 'codex', 'codex');
      const t = lastTerminal();

      t.focus.mockClear();
      resize(800, 600);
      vi.advanceTimersByTime(60);
      expect(t.focus).not.toHaveBeenCalled();

      resize(0, 0);
      vi.advanceTimersByTime(60);
      resize(800, 600);
      resize(820, 600); // a second event inside the debounce must not drop the reveal
      vi.advanceTimersByTime(60);
      expectRevealed(t);
      mgr.dispose();
    });

    it('snap-back adoption writes the main-process replay instead of the gap buffer', () => {
      const mgr = new TerminalManager(container);
      mgr.adoptTerminal('s1', 'codex');
      mgr.detachTerminal('s1', true);
      mgr.writeToTerminal('s1', 'gap chunk');
      mgr.adoptTerminal('s1', 'codex', undefined, undefined, '[?1049hfull replay');
      const t = lastTerminal();
      expect(t.write).toHaveBeenCalledWith('[?1049hfull replay', expect.any(Function));
      expect(t.write).not.toHaveBeenCalledWith('gap chunk');
      mgr.dispose();
    });
  });

  it('destroyTerminal switches to next if active was destroyed', async () => {
    const mgr = new TerminalManager(container);
    await mgr.createTerminal('s1', 'aider', 'aider');
    await mgr.createTerminal('s2', 'claude', 'claude');

    mgr.switchTo('s1');
    mgr.destroyTerminal('s1');

    expect(mgr.getActiveSessionId()).toBe('s2');

    mgr.dispose();
  });

  // -------------------------------------------------------------------------
  // onSwitch callback
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // renameSession
  // -------------------------------------------------------------------------

  describe('renameSession', () => {

    it('mirrors session updates into the live terminal used during refresh', async () => {
      const mgr = new TerminalManager(container);
      await mgr.createTerminal('s1', 'codex', 'codex');

      capturedSessionUpdatedCb!({ id: 's1', name: 'Renamed by tool' });

      expect(mgr.getSession('s1')?.name).toBe('Renamed by tool');
      expect(mgr.getManagedSessions().find(session => session.id === 's1')?.name).toBe('Renamed by tool');

      capturedSessionUpdatedCb!({ id: 's1', name: '' });
      expect(mgr.getSession('s1')?.name).toBe('Renamed by tool');
      expect(mgr.getManagedSessions().find(session => session.id === 's1')?.name).toBe('Renamed by tool');

      capturedSessionUpdatedCb!({ id: 's1' });
      expect(mgr.getSession('s1')?.name).toBe('Renamed by tool');
      expect(mgr.getManagedSessions().find(session => session.id === 's1')?.name).toBe('Renamed by tool');

      mgr.dispose();
    });
  });

  // -------------------------------------------------------------------------
  // OSC title tracking
  // -------------------------------------------------------------------------
});

// ---------------------------------------------------------------------------
// TerminalView — attachCustomKeyEventHandler
// ---------------------------------------------------------------------------

describe('TerminalView — custom key handler', () => {
  let container: HTMLElement;

  beforeEach(() => {
    vi.clearAllMocks();
    terminalInstances.length = 0;
    fitAddonInstances.length = 0;
    searchAddonInstances.length = 0;
    container = createContainer();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('blocks frozen ordinary key input and routes wheel to scroll-only input', () => {
    const scrollInput = vi.fn();
    new TerminalView({ sessionId: 'ckh-frozen-input', container, isFrozen: () => true, onScrollInput: scrollInput, onData: vi.fn() });
    const term = lastTerminal();
    term.buffer.active.type = 'alternate';
    const keyHandler = term.attachCustomKeyEventHandler.mock.calls[0][0] as (event: Partial<KeyboardEvent>) => boolean;
    const wheelHandler = term.attachCustomWheelEventHandler.mock.calls[0][0] as (event: Partial<WheelEvent>) => boolean;

    expect(keyHandler({ key: 'Enter', type: 'keydown' } as KeyboardEvent)).toBe(false);
    expect(wheelHandler({ deltaY: 80, deltaX: 0 } as WheelEvent)).toBe(false);
    expect(scrollInput).toHaveBeenCalledTimes(2);
    expect(scrollInput).toHaveBeenNthCalledWith(1, '\x1b[6~');
    expect(scrollInput).toHaveBeenNthCalledWith(2, '\x1b[6~');
  });

  it('Ctrl+C with selection copies to clipboard and returns false', async () => {
    new TerminalView({ sessionId: 'ckh-copy', container });
    const term = lastTerminal();
    term.hasSelection.mockReturnValue(true);
    term.getSelection.mockReturnValue('selected text');
    const mockWriteText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: mockWriteText },
      writable: true, configurable: true,
    });
    const handler = term.attachCustomKeyEventHandler.mock.calls[0][0] as (event: Partial<KeyboardEvent>) => boolean;

    const result = handler({ key: 'c', ctrlKey: true, shiftKey: false, altKey: false, type: 'keydown' } as KeyboardEvent);
    expect(result).toBe(false);
    expect(mockWriteText).toHaveBeenCalledWith('selected text');
    // clearSelection called after async clipboard write
    await vi.waitFor(() => expect(term.clearSelection).toHaveBeenCalled());
  });

  it('Ctrl+C without selection lets SIGINT through', () => {
    new TerminalView({ sessionId: 'ckh-sigint', container });
    const term = lastTerminal();
    term.hasSelection.mockReturnValue(false);
    const handler = term.attachCustomKeyEventHandler.mock.calls[0][0] as (event: Partial<KeyboardEvent>) => boolean;

    const result = handler({ key: 'c', ctrlKey: true, shiftKey: false, altKey: false, type: 'keydown' } as KeyboardEvent);
    expect(result).toBe(true);
  });

  it('Ctrl+C preserves selection if clipboard write fails', async () => {
    new TerminalView({ sessionId: 'ckh-copy-fail', container });
    const term = lastTerminal();
    term.hasSelection.mockReturnValue(true);
    term.getSelection.mockReturnValue('text');
    const mockWriteText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: mockWriteText },
      writable: true, configurable: true,
    });
    const handler = term.attachCustomKeyEventHandler.mock.calls[0][0] as (event: Partial<KeyboardEvent>) => boolean;

    const result = handler({ key: 'c', ctrlKey: true, shiftKey: false, altKey: false, type: 'keydown' } as KeyboardEvent);
    expect(result).toBe(false);
    // Wait for the rejected promise to settle
    await vi.waitFor(() => expect(mockWriteText).toHaveBeenCalled());
    expect(term.clearSelection).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// TerminalView — mouse wheel handling (xterm.js v6 native)
// ---------------------------------------------------------------------------
// After removing the capture-phase wheel listener, xterm.js v6 handles wheel
// events natively via SmoothScrollableElement. No custom listener needed.
// The gamepad scroll() method remains for programmatic scroll.
// ---------------------------------------------------------------------------

describe('TerminalView — native wheel handling (v6)', () => {
  let container: HTMLElement;

  beforeEach(() => {
    vi.clearAllMocks();
    terminalInstances.length = 0;
    fitAddonInstances.length = 0;
    searchAddonInstances.length = 0;
    container = createContainer();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('a terminal made non-interactive (a grid tile) stops hover and wheel reaching a mouse-tracking CLI; focusing it restores them', () => {
    const view = new TerminalView({ sessionId: 'nwl-guard', container });
    // The mock copies its members onto the real instance, so set the mode where the view reads it.
    (view as unknown as { terminal: { modes: unknown } }).terminal.modes = { mouseTrackingMode: 'any' };
    const screen = document.createElement('div');
    container.appendChild(screen);
    const wheel = vi.fn();
    screen.addEventListener('wheel', wheel);

    view.setInteractive(false);
    screen.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    expect(wheel).not.toHaveBeenCalled();

    view.setInteractive(true);
    screen.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    expect(wheel).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// TerminalView — scroll handling (native xterm.js + gamepad)
// ---------------------------------------------------------------------------
// After removing virtual alt screen tracking, scroll behavior is simpler:
// - Normal buffer: scrollLines() for viewport scrollback
// - Alternate buffer: xterm.js handles natively (PageUp/PageDown → escape to PTY)
// - Gamepad scroll: routes through scroll() method
// ---------------------------------------------------------------------------
