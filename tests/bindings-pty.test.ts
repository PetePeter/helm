// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Polyfill ResizeObserver for jsdom
// ---------------------------------------------------------------------------

class MockResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = MockResizeObserver;

// ---------------------------------------------------------------------------
// Mock main.ts to prevent side effects (init, gamepad setup, etc.)
// ---------------------------------------------------------------------------

vi.mock('../renderer/runtime/terminal-provider', () => ({
  getTerminalManager: vi.fn().mockReturnValue(null),
}));

// ---------------------------------------------------------------------------
// Mock xterm.js (required by terminal-manager → terminal-view)
// ---------------------------------------------------------------------------

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: any) {
    Object.assign(this, {
      loadAddon: vi.fn(),
      open: vi.fn(),
      write: vi.fn(),
      focus: vi.fn(),
      blur: vi.fn(),
      clear: vi.fn(),
      dispose: vi.fn(),
      scrollToBottom: vi.fn(),
      scrollLines: vi.fn(),
      onData: vi.fn().mockReturnValue({ dispose: vi.fn() }),
      onResize: vi.fn().mockReturnValue({ dispose: vi.fn() }),
      cols: 120,
      rows: 30,
    });
    return this;
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function (this: any) {
    Object.assign(this, { fit: vi.fn() });
    return this;
  }),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn(function (this: any) { return this; }),
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn(function (this: any) {
    Object.assign(this, {
      findNext: vi.fn().mockReturnValue(true),
      findPrevious: vi.fn().mockReturnValue(false),
    });
    return this;
  }),
}));

// ---------------------------------------------------------------------------
// Import the helpers under test (exported from bindings.ts)
// ---------------------------------------------------------------------------

import { keyToPtyEscape, comboToPtyEscape } from '../renderer/bindings';

// ============================================================================
// keyToPtyEscape
// ============================================================================

describe('keyToPtyEscape', () => {
  it('maps arrow keys to CSI sequences', () => {
    expect(keyToPtyEscape('Up')).toBe('\x1b[A');
    expect(keyToPtyEscape('Down')).toBe('\x1b[B');
    expect(keyToPtyEscape('Right')).toBe('\x1b[C');
    expect(keyToPtyEscape('Left')).toBe('\x1b[D');
  });

  it('maps Arrow-prefixed keys (KeyboardEvent.key format) to CSI sequences', () => {
    expect(keyToPtyEscape('ArrowUp')).toBe('\x1b[A');
    expect(keyToPtyEscape('ArrowDown')).toBe('\x1b[B');
    expect(keyToPtyEscape('ArrowRight')).toBe('\x1b[C');
    expect(keyToPtyEscape('ArrowLeft')).toBe('\x1b[D');
  });

  it('maps F5-F12 to CSI sequences', () => {
    expect(keyToPtyEscape('F5')).toBe('\x1b[15~');
    expect(keyToPtyEscape('F6')).toBe('\x1b[17~');
    expect(keyToPtyEscape('F7')).toBe('\x1b[18~');
    expect(keyToPtyEscape('F8')).toBe('\x1b[19~');
    expect(keyToPtyEscape('F9')).toBe('\x1b[20~');
    expect(keyToPtyEscape('F10')).toBe('\x1b[21~');
    expect(keyToPtyEscape('F11')).toBe('\x1b[23~');
    expect(keyToPtyEscape('F12')).toBe('\x1b[24~');
  });
});

// ============================================================================
// comboToPtyEscape
// ============================================================================

describe('comboToPtyEscape', () => {
  it('maps Ctrl+C to ETX (0x03)', () => {
    expect(comboToPtyEscape(['Ctrl', 'c'])).toBe('\x03');
  });
});
