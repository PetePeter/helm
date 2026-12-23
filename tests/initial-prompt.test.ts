import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scheduleInitialPrompt } from '../src/session/initial-prompt';
import { actionToPtyData } from '../src/input/sequence-executor';
import type { SequenceAction } from '../src/input/sequence-parser';
import type { SequenceListItem } from '../src/config/loader';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('actionToPtyData', () => {

  it('maps Ctrl+L combo to \\x0c (case-insensitive ctrl)', () => {
    const action: SequenceAction = { type: 'combo', keys: ['ctrl', 'L'] };
    expect(actionToPtyData(action)).toBe('\x0c');
  });

  it('maps F1-F12 to escape sequences', () => {
    expect(actionToPtyData({ type: 'key', key: 'F1' })).toBe('\x1bOP');
    expect(actionToPtyData({ type: 'key', key: 'F2' })).toBe('\x1bOQ');
    expect(actionToPtyData({ type: 'key', key: 'F3' })).toBe('\x1bOR');
    expect(actionToPtyData({ type: 'key', key: 'F4' })).toBe('\x1bOS');
    expect(actionToPtyData({ type: 'key', key: 'F5' })).toBe('\x1b[15~');
    expect(actionToPtyData({ type: 'key', key: 'F6' })).toBe('\x1b[17~');
    expect(actionToPtyData({ type: 'key', key: 'F7' })).toBe('\x1b[18~');
    expect(actionToPtyData({ type: 'key', key: 'F8' })).toBe('\x1b[19~');
    expect(actionToPtyData({ type: 'key', key: 'F9' })).toBe('\x1b[20~');
    expect(actionToPtyData({ type: 'key', key: 'F10' })).toBe('\x1b[21~');
    expect(actionToPtyData({ type: 'key', key: 'F11' })).toBe('\x1b[23~');
    expect(actionToPtyData({ type: 'key', key: 'F12' })).toBe('\x1b[24~');
  });
});

describe('scheduleInitialPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('complex prompt with text + special keys + waits', async () => {
    const writeFn = vi.fn();
    scheduleInitialPrompt('s1', {
      initialPrompt: [{ label: 'Test', sequence: '/clear{Tab}{Wait 200}yes{Ctrl+S}' }],
      initialPromptDelay: 0,
    }, writeFn);

    await vi.advanceTimersByTimeAsync(0);
    expect(writeFn).toHaveBeenCalledTimes(2);
    expect(writeFn.mock.calls[0]).toEqual(['s1', '/clear']);
    expect(writeFn.mock.calls[1]).toEqual(['s1', '\t']);

    await vi.advanceTimersByTimeAsync(200);
    expect(writeFn).toHaveBeenCalledTimes(5);
    expect(writeFn.mock.calls[2]).toEqual(['s1', 'yes']);
    expect(writeFn.mock.calls[3]).toEqual(['s1', '\x13']);
    expect(writeFn.mock.calls[4]).toEqual(['s1', '\r']);
  });

  it('cancellation during wait prevents subsequent writes', async () => {
    const writeFn = vi.fn();
    const cancel = scheduleInitialPrompt('s1', {
      initialPrompt: [{ label: 'Test', sequence: 'a{Wait 500}b' }],
      initialPromptDelay: 0,
    }, writeFn);

    await vi.advanceTimersByTimeAsync(0);
    expect(writeFn).toHaveBeenCalledTimes(1);

    cancel!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(writeFn).toHaveBeenCalledTimes(1);
  });

  // ---- {Send} tests ----

  it('mixed {Enter} and {Send} — both trigger doSubmit', async () => {
    const writeFn = vi.fn();
    const deliverFn = vi.fn().mockResolvedValue(undefined);
    const onComplete = vi.fn();
    scheduleInitialPrompt('s1', {
      initialPrompt: [{ label: 'Test', sequence: 'hello{Enter}world{Send}' }],
      initialPromptDelay: 0,
    }, writeFn, deliverFn, onComplete);

    await vi.advanceTimersByTimeAsync(0);

    expect(deliverFn).toHaveBeenCalledTimes(2);
    expect(deliverFn).toHaveBeenNthCalledWith(1, 's1', 'hello');
    expect(deliverFn).toHaveBeenNthCalledWith(2, 's1', 'world');
    expect(writeFn).toHaveBeenCalledTimes(2);
    expect(writeFn).toHaveBeenNthCalledWith(1, 's1', '\r');
    expect(writeFn).toHaveBeenNthCalledWith(2, 's1', '\r');
  });

  it('treats {tokens} case-insensitively across enter, wait, combo, and send', async () => {
    const writeFn = vi.fn();
    const deliverFn = vi.fn().mockResolvedValue(undefined);
    const onComplete = vi.fn();
    scheduleInitialPrompt('s1', {
      initialPrompt: [{ label: 'Test', sequence: 'hello{enter}{wait 50}{ctrl+c}{send}' }],
      initialPromptDelay: 0,
    }, writeFn, deliverFn, onComplete);

    await vi.advanceTimersByTimeAsync(0);
    expect(deliverFn).toHaveBeenCalledTimes(1);
    expect(deliverFn).toHaveBeenCalledWith('s1', 'hello');
    expect(writeFn).toHaveBeenCalledTimes(1);
    expect(writeFn).toHaveBeenCalledWith('s1', '\r');

    await vi.advanceTimersByTimeAsync(50);
    expect(writeFn).toHaveBeenCalledTimes(3);
    expect(writeFn).toHaveBeenNthCalledWith(2, 's1', '\x03');
    expect(writeFn).toHaveBeenNthCalledWith(3, 's1', '\r');
  });

  // ---- Multi-item tests ----

  // ---- onComplete callback tests ----

  it('calls onComplete after multi-item prompt with waits', async () => {
    const writeFn = vi.fn();
    const onComplete = vi.fn();
    scheduleInitialPrompt('s1', {
      initialPrompt: [
        { label: 'First', sequence: 'a{Wait 500}' },
        { label: 'Second', sequence: 'b' },
      ],
      initialPromptDelay: 0,
    }, writeFn, onComplete);

    await vi.advanceTimersByTimeAsync(0);
    expect(onComplete).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(writeFn).toHaveBeenCalledTimes(4);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('does not call onComplete when cancelled mid-execution', async () => {
    const writeFn = vi.fn();
    const onComplete = vi.fn();
    const cancel = scheduleInitialPrompt('s1', {
      initialPrompt: [
        { label: 'First', sequence: 'a{Wait 500}' },
        { label: 'Second', sequence: 'b' },
      ],
      initialPromptDelay: 0,
    }, writeFn, onComplete);

    await vi.advanceTimersByTimeAsync(0);
    cancel!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe('rename command in scheduleInitialPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends rename command before initial prompt items, with a wedge-proof second CR', async () => {
    const writeToPty = vi.fn();
    const items: SequenceListItem[] = [{ label: 'Init', sequence: 'hello' }];

    scheduleInitialPrompt('s1', {
      initialPrompt: items,
      initialPromptDelay: 100,
      renameCommand: '/rename hub-s1',
    }, writeToPty);

    // 100ms delay + 400ms settle beat before the second CR
    await vi.advanceTimersByTimeAsync(600);

    expect(writeToPty).toHaveBeenCalledTimes(4);
    // Rename first — onto an empty composer — then its bare-CR follow-up,
    // then the prompt item and its submit.
    const calls = writeToPty.mock.calls.map((c: any[]) => c[1]);
    expect(calls.indexOf('/rename hub-s1\r')).toBe(0);
    expect(calls.indexOf('\r')).toBe(1);
    expect(calls.indexOf('hello')).toBe(2);
    expect(writeToPty).toHaveBeenCalledWith('s1', '\r');
  });

  it('waits for the PTY quiet window before delivering the rename command', async () => {
    const writeToPty = vi.fn();
    const waitForQuiet = vi.fn(async () => {});
    const order: string[] = [];
    writeToPty.mockImplementation(() => { order.push('write'); });
    waitForQuiet.mockImplementation(async () => { order.push('quiet'); });

    scheduleInitialPrompt('s1', {
      initialPrompt: [],
      initialPromptDelay: 0,
      renameCommand: '/rename hub-s1',
    }, writeToPty, undefined, undefined, undefined, waitForQuiet);

    await vi.advanceTimersByTimeAsync(600);

    expect(waitForQuiet).toHaveBeenCalledWith('s1');
    // The rename must not reach the PTY until the quiet window has resolved:
    // a SessionStart hook reply re-renders the TUI mid-write and splits the paste.
    expect(order.indexOf('quiet')).toBeLessThan(order.indexOf('write'));
    expect(writeToPty.mock.calls[0]).toEqual(['s1', '/rename hub-s1\r']);
  });

  it('still releases the role prompt when the startup rename fails', async () => {
    const complete = vi.fn();
    scheduleInitialPrompt('s1', { initialPromptDelay: 0, renameCommand: '/rename hub-s1' },
      vi.fn(), async () => { throw new Error('rename refused'); }, complete);
    await vi.runAllTimersAsync();
    expect(complete).toHaveBeenCalledOnce();
  });

  it('skips the rename when cancelled during the quiet window', async () => {
    const writeToPty = vi.fn();
    let releaseQuiet!: () => void;
    const waitForQuiet = vi.fn(() => new Promise<void>((resolve) => { releaseQuiet = resolve; }));

    const cancel = scheduleInitialPrompt('s1', {
      initialPrompt: [],
      initialPromptDelay: 0,
      renameCommand: '/rename hub-s1',
    }, writeToPty, undefined, undefined, undefined, waitForQuiet);

    await vi.advanceTimersByTimeAsync(0);
    cancel!();
    releaseQuiet();
    await vi.advanceTimersByTimeAsync(1000);

    expect(writeToPty).not.toHaveBeenCalled();
  });
});
