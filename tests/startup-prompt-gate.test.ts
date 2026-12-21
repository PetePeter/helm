/**
 * A first prompt must never be submitted into Claude Code's folder-trust prompt: its Enter answers
 * "No, exit" and the CLI quits (factory UAT blocker). Real PtyManager (and its screen model), real
 * StartupPromptWatcher marking the session, real StateDetector taking Helm's writes as activity,
 * real gate — only the PTY is a recording fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtyManager, type PtyProcess } from '../src/session/pty-manager.js';
import { StartupPromptWatcher } from '../src/session/startup-prompt-watcher.js';
import { CliExitedError, waitWhileStartupPrompt } from '../src/session/startup-prompt-gate.js';
import { StateDetector } from '../src/session/state-detector.js';
import { CLAUDE_TRUST_CAPTURE_SIZE, claudeTrustCapture } from './fixtures/claude-folder-trust-capture.js';
import { BUILT_IN_STARTUP_PROMPTS } from '../src/config/startup-prompt-rules.js';
import { cliMainScreen, knownStartupPromptText } from './fixtures/startup-prompts.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ENABLE_PASTE = '\x1b[?2004h';
const WELCOME = cliMainScreen;

function setup(options: { hooked?: boolean } = {}) {
  const writes: string[] = [];
  let onData: ((data: string) => void) | undefined;
  let onExit: ((exit: { exitCode: number }) => void) | undefined;
  const pty: PtyProcess = {
    pid: 1,
    write: data => { writes.push(data); },
    resize: () => {},
    kill: () => {},
    onData: cb => { onData = cb; },
    onExit: cb => { onExit = cb; },
  };
  const manager = new PtyManager({ spawn: () => pty });
  const stateDetector = new StateDetector();
  manager.setActivityMarker(id => stateDetector.markActive(id));
  const session: { blockedOn?: 'startup-prompt' } = {};
  const watcher = new StartupPromptWatcher({
    getPrompts: () => BUILT_IN_STARTUP_PROMPTS.claude,
    updateSession: (_id, updates) => { session.blockedOn = updates.blockedOn; },
    readScreen: id => manager.getTerminalViewport(id),
    awaitsReady: () => options.hooked ?? false,
  });
  manager.on('data', (id: string, data: string) => watcher.processOutput(id, data));
  manager.setDeliveryGate(id => waitWhileStartupPrompt(id, {
    getSession: () => session,
    isAlive: sid => manager.has(sid),
    isHeld: sid => watcher.isHoldingDelivery(sid),
    hasCliExited: sid => manager.hasCliLeftShell(sid),
    onCliExited: sid => watcher.reportCliExited(sid),
    pollMs: 10,
  }));
  manager.spawn({ sessionId: 'w1', command: '', ...CLAUDE_TRUST_CAPTURE_SIZE });
  watcher.watch({ sessionId: 'w1', cliType: 'claude' });
  return {
    manager, writes, watcher, session, stateDetector,
    output: (data: string) => onData?.(data),
    exit: () => onExit?.({ exitCode: 0 }),
    dispose: () => { watcher.dispose(); stateDetector.dispose(); },
  };
}

describe('delivery behind a startup prompt', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('holds a prompt and its submit while the folder-trust prompt shows, and delivers once it is answered', async () => {
    const t = setup();
    t.output(ENABLE_PASTE + knownStartupPromptText.claudeFolderTrust);

    const done = t.manager.deliverText('w1', 'Your task is plan P-1', { withReturn: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.writes).toEqual([]);

    await t.manager.deliverText('w1', '', { directTerminal: true, submitSuffix: '\r' });
    expect(t.writes).toEqual(['\r']);
    t.output(WELCOME);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(t.writes.join('')).toContain('Your task is plan P-1');
    expect(t.writes.at(-1)).toBe('\r');
    t.dispose();
  });

  it('holds a submit whose text went out before the prompt was painted', async () => {
    const t = setup();
    t.output(ENABLE_PASTE);
    const done = t.manager.deliverText('w1', 'first prompt', { withReturn: true });
    await vi.advanceTimersByTimeAsync(0);
    t.output(knownStartupPromptText.claudeFolderTrust);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.writes).not.toContain('\r');

    t.output(WELCOME);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(t.writes.at(-1)).toBe('\r');
    t.dispose();
  });

  it('lets go of a delivery whose CLI exits on the prompt, writing nothing', async () => {
    const t = setup();
    t.output(ENABLE_PASTE + knownStartupPromptText.claudeFolderTrust);
    const done = t.manager.deliverText('w1', 'never lands', { withReturn: true });
    await vi.advanceTimersByTimeAsync(100);
    t.exit();
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(t.writes).toEqual([]);
    t.dispose();
  });

  it("holds a hooked CLI's first prompt until it is ready, across Claude Code's real trust dialog (UAT U14)", async () => {
    const t = setup({ hooked: true });
    // Delivered a second after spawn, before the dialog has painted.
    const done = t.manager.deliverText('w1', 'Your context prompt', { withReturn: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.writes).toEqual([]);

    t.output(claudeTrustCapture.dialog);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.session.blockedOn).toBe('startup-prompt');
    expect(t.writes).toEqual([]);

    // The answer, then the CLI's own screen and its SessionStart hook.
    t.output(claudeTrustCapture.answered);
    t.watcher.markReady('w1');
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(t.session.blockedOn).toBeUndefined();
    expect(t.writes.join('')).toContain('Your context prompt');
    expect(t.writes.at(-1)).toBe('\r');
    t.dispose();
  });

  it('drops a held first prompt, once alerted, when the CLI quit at its trust dialog and cmd.exe owns the PTY (UAT U14c)', async () => {
    const t = setup({ hooked: true });
    const exits: unknown[] = [];
    t.watcher.on('cli-exited', event => exits.push(event));
    const done = t.manager.deliverText('w1', 'Your context prompt', { withReturn: true });
    const outcome = done.then(() => 'delivered', (error: unknown) => error);
    t.output(claudeTrustCapture.dialog);
    // "No, exit": the CLI is gone, the shell prints its exit text and a fresh prompt below the dead dialog.
    t.output('\r\nExiting.\r\n\r\nMicrosoft Windows [Version 10.0.26200]\r\n(c) Microsoft Corporation.\r\n\r\nC:\\work\\toycalc>echo done\r\ndone\r\n\r\nC:\\work\\toycalc>');
    await vi.advanceTimersByTimeAsync(70_000);

    const result = await outcome;
    expect(result).toBeInstanceOf(CliExitedError);
    expect(t.writes).toEqual([]);
    const second = t.manager.deliverText('w1', 'again', { withReturn: true }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await second;
    expect(exits).toEqual([{ sessionId: 'w1', cliType: 'claude' }]);
    t.dispose();
  });

  it("does not drop the prompt for Claude Code's brief bracketed-paste off while its trust dialog is answered", async () => {
    const t = setup({ hooked: true });
    const done = t.manager.deliverText('w1', 'Your context prompt', { withReturn: true });
    t.output(claudeTrustCapture.dialog);
    await vi.advanceTimersByTimeAsync(1_000);
    t.watcher.markReady('w1');
    await vi.advanceTimersByTimeAsync(1_000);
    // The dialog is erased (mode still off), and the mode comes back a moment later.
    const reEnable = claudeTrustCapture.answered.indexOf('\x1b[?2004h');
    t.output(claudeTrustCapture.answered.slice(0, reEnable));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.writes).toEqual([]);
    t.output(claudeTrustCapture.answered.slice(reEnable));
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    expect(t.writes.join('')).toContain('Your context prompt');
    expect(t.writes.at(-1)).toBe('\r');
    t.dispose();
  });

  it('a ready signal that comes before the trust dialog is answered does not release the prompt', async () => {
    const t = setup({ hooked: true });
    t.output(claudeTrustCapture.dialog);
    t.watcher.markReady('w1');
    const done = t.manager.deliverText('w1', 'too early', { withReturn: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.writes).toEqual([]);

    t.output(claudeTrustCapture.answered);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(t.writes.at(-1)).toBe('\r');
    t.dispose();
  });

  it("Helm's own keystrokes are activity, yet never end the watch before the dialog paints", async () => {
    const t = setup();
    const levels: string[] = [];
    t.stateDetector.on('activity-change', ({ level }: { level: string }) => levels.push(level));
    t.manager.write('w1', 'first prompt', 'input');
    expect(levels).toContain('active');

    t.output(claudeTrustCapture.dialog);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.session.blockedOn).toBe('startup-prompt');
    expect(await t.watcher.isHoldingDelivery('w1')).toBe(true);
    t.dispose();
  });
});
