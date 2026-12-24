import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliverPromptSequenceToSession } from '../src/session/sequence-delivery.js';
import { promptSubmitSignal } from '../src/session/prompt-submit-signal.js';
import { TerminalOutputBuffer } from '../src/session/terminal-output-buffer.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function makeMocks(overrides?: { submitSuffix?: string; cliType?: string; provider?: string; activityLevel?: string }) {
  const submitSuffix = overrides?.submitSuffix ?? '\\r';
  const cliType = overrides?.cliType ?? 'claude-code';
  const ptyManager = {
    write: vi.fn(() => true),
    deliverText: vi.fn(() => Promise.resolve()),
    nudgeResize: vi.fn(() => Promise.resolve()),
    has: vi.fn(() => true),
    getTerminalTail: undefined as any,
  };
  const session = { id: 's1', name: 'Test', cliType, activityLevel: overrides?.activityLevel ?? 'idle' };
  const sessionManager = {
    getSession: vi.fn(() => session),
  };
  const configLoader = {
    getCliTypeEntry: vi.fn(() => ({ submitSuffix, provider: overrides?.provider })),
  };
  return { ptyManager, sessionManager, configLoader, session };
}

function startDelivery(input: string, mocks: ReturnType<typeof makeMocks>, opts?: { literal?: boolean; origin?: 'user' | 'system'; impliedSubmit?: boolean; deliveryContext?: 'background' | 'interactive'; verifyDelivery?: { label?: string; delayMs?: number; retrySubmit?: boolean; requirePromptSubmit?: boolean } }) {
  return deliverPromptSequenceToSession({
    sessionId: 's1',
    text: input,
    ptyManager: mocks.ptyManager as any,
    sessionManager: mocks.sessionManager as any,
    configLoader: mocks.configLoader as any,
    ...opts,
  });
}

/** Runs a delivery to its end on the fake clock, so settle delays and verification polls take no real time. */
async function deliver(...args: Parameters<typeof startDelivery>) {
  const pending = startDelivery(...args);
  await Promise.all([pending.catch(() => {}), vi.runAllTimersAsync()]);
  return pending;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('deliverPromptSequenceToSession', () => {

  it('uses only the post-hook submit recovery for a verified busy Codex delivery', async () => {
    promptSubmitSignal.forget('s1');
    try {
      const mocks = makeMocks({ cliType: 'codex', provider: 'codex', activityLevel: 'active' });
      const buffer = new TerminalOutputBuffer();
      buffer.append('s1', 'initial prompt\n');
      mocks.ptyManager.getTerminalTail = (sid: string, lines: number, mode: 'raw' | 'stripped' | 'both', stripBlankLines?: boolean) =>
        buffer.tail(sid, lines, mode, stripBlankLines);
      promptSubmitSignal.observe('s1');

      const pending = startDelivery('hello', mocks, { verifyDelivery: { delayMs: 0 } });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.ptyManager.write).not.toHaveBeenCalledWith('s1', '\r', 'system');
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;

      expect(result?.status).toBe('retry_failed');
      expect(result?.retryCount).toBe(1);
      expect(result?.codexBusySubmitRecoverySent).toBe(false);
      expect(mocks.ptyManager.write).not.toHaveBeenCalledWith('s1', '\r', 'system');
      expect(mocks.ptyManager.deliverText.mock.calls.filter(call => call[1] === '' && call[2]?.submitSuffix === '\r')).toHaveLength(2);
    } finally {
      promptSubmitSignal.forget('s1');
    }
  });

  it('does not confirm a busy hooked Codex delivery from composer redraws and retries Enter once', async () => {
    promptSubmitSignal.forget('s1');
    try {
      const mocks = makeMocks({ cliType: 'codex', provider: 'codex', activityLevel: 'active' });
      const buffer = new TerminalOutputBuffer();
      buffer.append('s1', 'baseline\n');
      mocks.ptyManager.getTerminalTail = (sid: string, lines: number, mode: 'raw' | 'stripped' | 'both', stripBlankLines?: boolean) =>
        buffer.tail(sid, lines, mode, stripBlankLines);
      let redrawScheduled = false;
      mocks.ptyManager.deliverText.mockImplementation(async (sid: string, text: string, options?: { submitSuffix?: string }) => {
        if (text) {
          buffer.append(sid, 'pasted into composer\n');
        }
        if (!text && options?.submitSuffix && !redrawScheduled) {
          redrawScheduled = true;
          setTimeout(() => buffer.append(sid, 'composer redraw one\n'), 500);
          setTimeout(() => buffer.append(sid, 'composer redraw two\n'), 800);
        }
      });
      promptSubmitSignal.observe('s1');

      const pending = startDelivery('hello', mocks, { verifyDelivery: { delayMs: 0 } });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(800);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1800);
      const result = await pending;

      expect(result?.status).toBe('retry_failed');
      expect(result?.retryCount).toBe(1);
      expect(mocks.ptyManager.write).not.toHaveBeenCalledWith('s1', '\r', 'system');
      expect(mocks.ptyManager.deliverText.mock.calls.filter(call => call[1] === '' && call[2]?.submitSuffix === '\r')).toHaveLength(2);
      expect(mocks.ptyManager.deliverText.mock.calls.filter(call => call[1] === 'hello')).toHaveLength(1);
    } finally {
      promptSubmitSignal.forget('s1');
    }
  });

  it('does not confirm redraw-only output for a busy fresh Codex session with no prior hook', async () => {
    promptSubmitSignal.forget('s1');
    try {
      const mocks = makeMocks({ cliType: 'codex', provider: 'codex', activityLevel: 'active' });
      const buffer = new TerminalOutputBuffer();
      buffer.append('s1', 'fresh session prompt\n');
      mocks.ptyManager.getTerminalTail = (sid: string, lines: number, mode: 'raw' | 'stripped' | 'both', stripBlankLines?: boolean) =>
        buffer.tail(sid, lines, mode, stripBlankLines);
      let redrawScheduled = false;
      mocks.ptyManager.deliverText.mockImplementation(async (sid: string, text: string, options?: { submitSuffix?: string }) => {
        if (text) {
          buffer.append(sid, 'pasted into fresh composer\n');
        }
        if (!text && options?.submitSuffix && !redrawScheduled) {
          redrawScheduled = true;
          setTimeout(() => buffer.append(sid, 'fresh composer redraw one\n'), 500);
          setTimeout(() => buffer.append(sid, 'fresh composer redraw two\n'), 800);
        }
      });

      const pending = startDelivery('hello', mocks, { verifyDelivery: { delayMs: 0 } });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(800);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1800);
      const result = await pending;

      expect(result?.status).toBe('retry_failed');
      expect(result?.retryCount).toBe(1);
      expect(mocks.ptyManager.write).not.toHaveBeenCalledWith('s1', '\r', 'system');
      expect(mocks.ptyManager.deliverText.mock.calls.filter(call => call[1] === '' && call[2]?.submitSuffix === '\r')).toHaveLength(2);
      expect(mocks.ptyManager.deliverText.mock.calls.filter(call => call[1] === 'hello')).toHaveLength(1);
    } finally {
      promptSubmitSignal.forget('s1');
    }
  });

  it('rechecks busy state before an explicit Enter submit to Codex', async () => {
    promptSubmitSignal.forget('s1');
    try {
      const mocks = makeMocks({ cliType: 'codex', provider: 'codex', activityLevel: 'idle' });
      const buffer = new TerminalOutputBuffer();
      buffer.append('s1', 'baseline\n');
      mocks.ptyManager.getTerminalTail = (sid: string, lines: number, mode: 'raw' | 'stripped' | 'both', stripBlankLines?: boolean) =>
        buffer.tail(sid, lines, mode, stripBlankLines);
      promptSubmitSignal.observe('s1');
      setTimeout(() => { mocks.session.activityLevel = 'active'; }, 50);

      const pending = startDelivery('{Wait 100}hello{Enter}', mocks, { verifyDelivery: { delayMs: 0 } });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(4000);
      const result = await pending;

      expect(result?.codexBusySubmitRecoverySent).toBe(false);
      expect(result?.status).toBe('retry_failed');
      expect(result?.retryCount).toBe(1);
    } finally {
      promptSubmitSignal.forget('s1');
    }
  });

  it('does not send the Codex fallback Enter when Codex is idle', async () => {
    const mocks = makeMocks({ cliType: 'codex', provider: 'codex', activityLevel: 'idle' });
    (mocks.ptyManager.deliverText as any).mockImplementation((_sessionId: string, text: string) => {
      if (text) mocks.session.activityLevel = 'active';
      return Promise.resolve();
    });

    const result = await deliver('hello{Wait 10}world', mocks, {
      origin: 'user',
      verifyDelivery: { delayMs: 0 },
    });

    expect(result?.codexBusySubmitRecoverySent).toBe(false);
    expect(result?.status).toBe('unverifiable');
    expect(mocks.ptyManager.write).not.toHaveBeenCalled();
  });

  it('{NoSend} suppresses implied submit', async () => {
    const mocks = makeMocks();

    // {NoSend} is a recognized token — smart escaping preserves it
    await deliver('hello{NoSend}', mocks);

    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'hello', expect.anything());
    expect(mocks.ptyManager.deliverText).not.toHaveBeenCalledWith('s1', '', expect.objectContaining({ submitSuffix: '\r' }));
  });

  it('{Send} submits at token position with no extra final submit', async () => {
    const mocks = makeMocks();

    // {Send} is a recognized token — smart escaping preserves it
    await deliver('part1{Send}part2', mocks);

    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'part1', expect.anything());
    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'part2', expect.anything());
    // Only one submit for the explicit {Send}, no final implied submit
    const submitCalls = mocks.ptyManager.deliverText.mock.calls.filter(
      (c: any[]) => c[0] === 's1' && c[2]?.submitSuffix === '\r',
    );
    expect(submitCalls).toHaveLength(1);
  });

  it('respects recipient CLI submit suffix (bash \\n)', async () => {
    const mocks = makeMocks({ submitSuffix: '\\n' });

    await deliver('hello', mocks);

    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', '', expect.objectContaining({ submitSuffix: '\n' }));
  });

  it('combo tokens like {Ctrl+C} are preserved and executed', async () => {
    const mocks = makeMocks();

    await deliver('{Ctrl+C}', mocks);

    // Ctrl+C maps to \x03 via comboToPtySequence
    expect(mocks.ptyManager.write).toHaveBeenCalledWith('s1', '\x03', 'system');
  });

  it('literal delivery types every brace group as text, so untrusted data cannot fire keys', async () => {
    const mocks = makeMocks();

    await deliver('say "{Ctrl+C}{Enter}" {"a":1}', mocks, { literal: true });

    expect(mocks.ptyManager.write).not.toHaveBeenCalled();
    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'say "{Ctrl+C}{Enter}" {"a":1}', expect.anything());
  });

  it('unrecognized brace groups like {variable} are escaped to literal text', async () => {
    const mocks = makeMocks();

    await deliver('value: {variable} end', mocks);

    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'value: {variable} end', expect.anything());
  });

  describe('nested literal braces', () => {

    it('preserves nested JSON and still honors trailing {Send}', async () => {
      const mocks = makeMocks();
      await deliver('{"a":{"b":1}}{Send}more text', mocks);
      expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', '{"a":{"b":1}}', expect.anything());
      expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'more text', expect.anything());
      const submitCalls = mocks.ptyManager.deliverText.mock.calls.filter(
        (c: any[]) => c[0] === 's1' && c[2]?.submitSuffix === '\r',
      );
      expect(submitCalls).toHaveLength(1);
    });
  });

  describe('submit delay', () => {

    it('explicit {Enter} token submits exactly once even with the delay', async () => {
      // Regression: the 200ms delay must not cause double-submit when sequence
      // contains an explicit {Enter} token (which itself triggers submit).
      const mocks = makeMocks({ cliType: 'cmd' });

      await deliver('hello{Enter}', mocks);

      const submitCalls = mocks.ptyManager.deliverText.mock.calls.filter(
        (c: any[]) => c[0] === 's1' && c[2]?.submitSuffix !== undefined,
      );
      expect(submitCalls).toHaveLength(1);
    });
  });

  describe('delivery verification (activity-timestamp polling)', () => {

    it('re-submits and reports retry_failed when the CLI stalls on the prompt', async () => {
      const { TerminalOutputBuffer } = await import('../src/session/terminal-output-buffer.js');
      const text = 'hello please execute this prompt now';
      const mocks = makeMocks();
      const buffer = new TerminalOutputBuffer();
      buffer.append('s1', 'baseline\n');
      mocks.ptyManager.getTerminalTail = ((sid: string, lines: number, mode: any, strip?: boolean) =>
        buffer.tail(sid, lines, mode, strip)) as any;

      // The text echoes into the prompt; Enter then changes nothing.
      mocks.ptyManager.deliverText.mockImplementation(async (sid: string, chunk: string) => {
        if (chunk) setTimeout(() => buffer.append(sid, 'echo of input\n'), 5);
      });

      const result = await deliver(text, mocks, {
        verifyDelivery: { label: 'test delivery', delayMs: 0 },
      });

      expect(result?.status).toBe('retry_failed');
      // Initial submit plus two recovery re-submits, none of which carried the text again.
      const submitCalls = mocks.ptyManager.deliverText.mock.calls.filter((c: any[]) => c[2]?.submitSuffix === '\r');
      expect(submitCalls).toHaveLength(3);
      expect(submitCalls.every((c: any[]) => c[1] === '')).toBe(true);
    });

    it('confirms a shell that answers its submit in one burst, with no stray Enters (E12d)', async () => {
      const { TerminalOutputBuffer } = await import('../src/session/terminal-output-buffer.js');
      const mocks = makeMocks();
      const buffer = new TerminalOutputBuffer();
      mocks.ptyManager.getTerminalTail = ((sid: string, lines: number, mode: any, strip?: boolean) =>
        buffer.tail(sid, lines, mode, strip)) as any;
      // Echo on the text, the whole `dir` listing at once on Enter, then quiet.
      mocks.ptyManager.deliverText.mockImplementation(async (sid: string, chunk: string) => {
        if (chunk) buffer.append(sid, 'dir\n');
        else setTimeout(() => buffer.append(sid, ' Directory of X:\\coding\n'), 5);
      });

      const result = await deliver('dir', mocks, { verifyDelivery: { label: 'test delivery', delayMs: 0 } });

      expect(result?.status).toBe('confirmed');
      const submitCalls = mocks.ptyManager.deliverText.mock.calls.filter((c: any[]) => c[2]?.submitSuffix === '\r');
      expect(submitCalls).toHaveLength(1);
    });

    it('re-sends the whole payload when the CLI never showed any activity', async () => {
      const { TerminalOutputBuffer } = await import('../src/session/terminal-output-buffer.js');
      const mocks = makeMocks();
      const buffer = new TerminalOutputBuffer();
      buffer.append('s1', 'baseline only\n');
      mocks.ptyManager.getTerminalTail = ((sid: string, lines: number, mode: any, strip?: boolean) =>
        buffer.tail(sid, lines, mode, strip)) as any;

      const text = 'hello please execute this prompt now';
      const result = await deliver(text, mocks, {
        verifyDelivery: { label: 'test delivery', delayMs: 0 },
      });

      expect(result?.status).toBe('retry_failed');
      expect(result?.retryCount).toBe(1);
      // The whole payload is replayed through the sequence executor: text chunk then submit.
      const textCalls = mocks.ptyManager.deliverText.mock.calls.filter((c: any[]) => c[1] === text);
      expect(textCalls).toHaveLength(2);
    });
  });
});

describe('deliverPromptSequenceToSession — API tools', () => {
  it('skips terminal-activity verification: an API session takes the line synchronously', async () => {
    const mocks = makeMocks();
    mocks.configLoader.getCliTypeEntry.mockReturnValue({ submitSuffix: '\r', api: { baseUrl: 'x', model: 'm', allowedTools: [] } } as any);
    // Verification would read the terminal tail; an API session must never reach it.
    mocks.ptyManager.getTerminalTail = vi.fn(() => { throw new Error('verification must not run'); });

    const result = await deliver('hi', mocks, { verifyDelivery: { label: 'test', delayMs: 0 } });

    expect(result).toBeUndefined();
    expect(mocks.ptyManager.deliverText).toHaveBeenCalledWith('s1', 'hi');
  });
});
