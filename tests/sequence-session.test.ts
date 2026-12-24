// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks — must be declared before vi.mock calls
// ---------------------------------------------------------------------------

const { mockDeliverBulkText, mockGetTerminalManager } = vi.hoisted(() => ({
  mockDeliverBulkText: vi.fn().mockResolvedValue(undefined),
  mockGetTerminalManager: vi.fn().mockReturnValue(null),
}));

vi.mock('../renderer/paste-handler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../renderer/paste-handler.js')>()),
  deliverBulkText: mockDeliverBulkText,
}));

vi.mock('../renderer/runtime/terminal-provider.js', () => ({
  getTerminalManager: mockGetTerminalManager,
}));

vi.mock('../renderer/state.js', () => ({
  state: {
    sessions: [],
    cliToolsCache: {},
    cliBindingsCache: {},
    cliTypes: [],
    activeSessionId: null,
  },
}));

vi.mock('../renderer/utils.js', () => ({
  logEvent: vi.fn(),
}));

import { executeSequenceForSession } from '../renderer/bindings';

// ============================================================================
// Helpers
// ============================================================================

let mockPtyWrite: ReturnType<typeof vi.fn>;

/** Tracks global call ordering across both mockDeliverBulkText and mockPtyWrite. */
let callOrder: Array<{ fn: string; args: unknown[] }>;

beforeEach(() => {
  callOrder = [];

  mockPtyWrite = vi.fn().mockImplementation((...args: unknown[]) => {
    callOrder.push({ fn: 'ptyWrite', args });
    return Promise.resolve({ success: true });
  });

  (window as any).gamepadCli = { ptyWrite: mockPtyWrite };

  mockDeliverBulkText.mockImplementation((...args: unknown[]) => {
    callOrder.push({ fn: 'deliverBulkText', args });
    return Promise.resolve(undefined);
  });
  mockDeliverBulkText.mockClear();

  mockGetTerminalManager.mockReturnValue({
    getActiveSessionId: () => 'active-sess',
  });
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as any).gamepadCli;
});

// ============================================================================
// executeSequenceForSession — text routing
// ============================================================================

// ============================================================================
// executeSequenceForSession — {Send} routing
// ============================================================================

// ============================================================================
// executeSequenceForSession — key routing
// ============================================================================

describe('executeSequenceForSession — key routing', () => {
  it('routes {Tab} through ptyWrite with escape code', async () => {
    await executeSequenceForSession('sess-1', '{Tab}');

    expect(mockPtyWrite).toHaveBeenCalledWith('sess-1', '\t');
    expect(mockDeliverBulkText).not.toHaveBeenCalled();
  });
});

// ============================================================================
// executeSequenceForSession — combo routing
// ============================================================================

// ============================================================================
// executeSequenceForSession — mixed sequences
// ============================================================================

describe('executeSequenceForSession — mixed sequences', () => {

  it('handles complex mixed sequence', async () => {
    await executeSequenceForSession('sess-1', 'text{Ctrl+C}{Wait 100}more{Enter}');

    expect(callOrder[0]).toEqual({ fn: 'deliverBulkText', args: ['sess-1', 'text'] });
    expect(callOrder[1]).toEqual({ fn: 'ptyWrite', args: ['sess-1', '\x03'] });
    // after the wait: Enter flushes text then sends \r separately
    expect(callOrder[2]).toEqual({ fn: 'deliverBulkText', args: ['sess-1', 'more'] });
    expect(callOrder[3]).toEqual({ fn: 'ptyWrite', args: ['sess-1', '\r'] });
  });
});

// ============================================================================
// executeSequenceForSession — wait handling
// ============================================================================

describe('executeSequenceForSession — wait handling', () => {
  it('{Wait N} pauses execution', async () => {
    vi.useFakeTimers();

    const promise = executeSequenceForSession('sess-1', 'before{Wait 200}after');

    // Let microtasks settle so 'before' is flushed
    await vi.advanceTimersByTimeAsync(0);
    expect(mockDeliverBulkText).toHaveBeenCalledTimes(1);
    expect(mockDeliverBulkText).toHaveBeenCalledWith('sess-1', 'before');

    // Advance past the wait
    await vi.advanceTimersByTimeAsync(200);
    await promise;

    expect(mockDeliverBulkText).toHaveBeenCalledTimes(2);
    expect(mockDeliverBulkText).toHaveBeenCalledWith('sess-1', 'after');
  });
});

// ============================================================================
// executeSequenceForSession — guards
// ============================================================================

// ============================================================================
// executeSequenceForSession — session pinning
// ============================================================================

describe('executeSequenceForSession — session pinning', () => {
  it('all actions target the specified session, not the active terminal', async () => {
    mockGetTerminalManager.mockReturnValue({
      getActiveSessionId: () => 'other-sess',
    });

    await executeSequenceForSession('sess-1', 'hello{Tab}world');

    // Every call must use 'sess-1'
    for (const call of callOrder) {
      expect(call.args[0]).toBe('sess-1');
    }
    // Confirm 'other-sess' never appears
    for (const call of callOrder) {
      expect(call.args[0]).not.toBe('other-sess');
    }
  });
});

// ============================================================================
// executeSequence — thin wrapper
// ============================================================================
