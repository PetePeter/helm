// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Polyfill ResizeObserver
// ---------------------------------------------------------------------------

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = MockResizeObserver;

// ---------------------------------------------------------------------------
// Mocks — xterm.js DOM surface
// ---------------------------------------------------------------------------

const terminalInstances: any[] = [];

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

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: any) {
    Object.assign(this, makeMockTerminal());
    return this;
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function (this: any) {
    this.fit = vi.fn();
    return this;
  }),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn(function (this: any) { return this; }),
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn(function (this: any) {
    this.findNext = vi.fn().mockReturnValue(true);
    this.findPrevious = vi.fn().mockReturnValue(false);
    return this;
  }),
}));

vi.mock('../renderer/session-store.js', () => ({
  loadStoredSessions: vi.fn().mockResolvedValue([]),
}));

vi.mock('../renderer/modals/context-menu.js', () => ({
  showContextMenu: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { TerminalManager } from '../renderer/terminal/terminal-manager';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createContainer(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

function makeGamepadCli() {
  return {
    ptySpawn: vi.fn().mockResolvedValue({ success: true }),
    ptyWrite: vi.fn(),
    ptyResize: vi.fn(),
    ptyKill: vi.fn(),
    ptyMarkSwitching: vi.fn(),
    onPtyData: vi.fn().mockImplementation((cb: any) => () => {}),
    onPtyExit: vi.fn().mockImplementation((cb: any) => () => {}),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TerminalManager.ensureTerminal', () => {
  let container: HTMLElement;
  let mgr: TerminalManager;

  beforeEach(() => {
    vi.clearAllMocks();
    terminalInstances.length = 0;
    document.body.innerHTML = '';
    container = createContainer();
    (window as any).gamepadCli = makeGamepadCli();
    mgr = new TerminalManager(container);
  });

  afterEach(() => {
    mgr.dispose();
    delete (window as any).gamepadCli;
    document.body.innerHTML = '';
  });

  it('replays PtyOutputBuffer scrollback into the new view', () => {
    mgr.hydrateSessions([{ id: 'sess-3', name: 'claude', cliType: 'claude-code', processId: 0 }]);

    // Simulate PTY output that arrived before the view existed
    const buf = mgr.getOutputBuffer();
    buf.append('sess-3', 'line one\nline two\nline three\n');

    mgr.ensureTerminal('sess-3');

    const t = terminalInstances[terminalInstances.length - 1];
    expect(t.write).toHaveBeenCalledWith('line one\nline two\nline three', expect.any(Function));
  });

  it('is a no-op for a session already adopted via adoptTerminal', () => {
    mgr.hydrateSessions([{ id: 'sess-5', name: 'claude', cliType: 'claude-code', processId: 0 }]);
    mgr.adoptTerminal('sess-5', 'claude-code');
    const countAfterAdopt = terminalInstances.length;

    mgr.ensureTerminal('sess-5');

    expect(terminalInstances.length).toBe(countAfterAdopt);
    expect(mgr.getCount()).toBe(1);
  });
});
