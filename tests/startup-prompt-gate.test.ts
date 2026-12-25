/**
 * A first prompt must never be submitted into Claude Code's folder-trust prompt: its Enter answers
 * "No, exit" and the CLI quits (factory UAT blocker). Real PtyManager (and its screen model), real
 * StartupPromptWatcher marking the session, real StateDetector taking Helm's writes as activity,
 * real gate — only the PTY is a recording fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtyManager, type PtyProcess } from '../src/session/pty-manager.js';
import { StartupPromptWatcher } from '../src/session/startup-prompt-watcher.js';
import { CliExitedError, launchesPlainShell, waitWhileStartupPrompt } from '../src/session/startup-prompt-gate.js';
import { pendingStartup, scheduleSessionReloadPrompt } from '../src/session/session-reload-prompt.js';
import { deliverPromptSequenceToSession } from '../src/session/sequence-delivery.js';
import { promptSubmitSignal } from '../src/session/prompt-submit-signal.js';
import { awaitsHookReady, awaitsIdleSign } from '../src/session/hooks/hooked-sessions.js';
import { logger } from '../src/utils/logger.js';
import { StateDetector } from '../src/session/state-detector.js';
import { CLAUDE_TRUST_CAPTURE_SIZE, claudeTrustCapture } from './fixtures/claude-folder-trust-capture.js';
import { BUILT_IN_STARTUP_PROMPTS } from '../src/config/startup-prompt-rules.js';
import { cliMainScreen, codex178FolderTrust, codexIdleScreen, knownStartupPromptText, unknownChoice } from './fixtures/startup-prompts.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ENABLE_PASTE = '\x1b[?2004h';
/** What Codex 0.178.0 sends once its conversation exists (recorded). */
const CODEX_IDLE = '\x1b]7501;state=idle:app=codex\x1b\\';
const WELCOME = cliMainScreen;
/** Codex left: paste mode off, and the shell's own prompt on a cleared screen. */
const CODEX_QUIT = '\x1b[?2004l\x1b[2J\x1b[HC:\\work>';

function setup(options: { hooked?: boolean; cli?: 'claude' | 'codex'; launch?: string; starting?: boolean } = {}) {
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
    getPrompts: () => BUILT_IN_STARTUP_PROMPTS[options.cli ?? 'claude'],
    updateSession: (_id, updates) => { session.blockedOn = updates.blockedOn; },
    readScreen: id => manager.getTerminalViewport(id),
    awaitsReady: () => awaitsHookReady({ hooked: options.hooked ?? false }, { provider: options.cli ?? 'claude' }),
    awaitsIdleSign: () => awaitsIdleSign({ provider: options.cli ?? 'claude' }),
    awaitsSettled: id => !launchesPlainShell(manager.getLaunchCommand(id)),
    isPasteEnabled: id => manager.isBracketedPasteEnabled(id),
    hasCliExited: id => manager.hasCliLeftShell(id),
  });
  manager.on('data', (id: string, data: string) => watcher.processOutput(id, data));
  manager.setDeliveryGate((id, isCancelled) => waitWhileStartupPrompt(id, {
    getSession: () => session,
    isAlive: sid => manager.has(sid),
    isHeld: sid => watcher.isHoldingDelivery(sid),
    hasCliExited: sid => manager.hasCliLeftShell(sid),
    wasPrompted: sid => watcher.wasPrompted(sid),
    onCliExited: sid => watcher.reportCliExited(sid),
    pollMs: 10,
  }, isCancelled));
  manager.spawn({ sessionId: 'w1', rawCommand: options.launch ?? 'my-cli', command: '', ...CLAUDE_TRUST_CAPTURE_SIZE });
  writes.length = 0; // the launch line itself
  watcher.watch({ sessionId: 'w1', cliType: 'claude' });
  if (options.cli === 'codex' && !options.starting) onData?.(CODEX_IDLE);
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

  describe('a CLI without hooks', () => {
    const lands = async (t: ReturnType<typeof setup>, withinMs: number) => {
      const from = Date.now();
      while (t.writes.length === 0 && Date.now() - from < 90_000) await vi.advanceTimersByTimeAsync(50);
      expect(t.writes.join('')).toContain('first prompt');
      expect(Date.now() - from).toBeLessThanOrEqual(withinMs);
    };

    it.each(['claude', 'cmd /c mycli', 'pwsh -NoLogo -Command mycli'])('gets nothing typed when its trust dialog paints after the prompt was due (UAT round 5): %s', async launch => {
      const t = setup({ launch });
      t.output('C:\\work>claude\r\n');
      const done = t.manager.deliverText('w1', 'first prompt', { withReturn: true });
      await vi.advanceTimersByTimeAsync(2_000);
      t.output(ENABLE_PASTE);
      await vi.advanceTimersByTimeAsync(140);
      t.output(knownStartupPromptText.claudeFolderTrust);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(t.writes).toEqual([]);

      // Answered: the CLI starts only now, so the wait for a settled screen begins again.
      t.output('\x1b[?2004l\x1b[H\x1b[2J');
      await vi.advanceTimersByTimeAsync(400);
      expect(t.writes).toEqual([]);
      t.output(ENABLE_PASTE + WELCOME);
      await lands(t, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(t.writes.at(-1)).toBe('\r');
      t.dispose();
    });

    it('in a trusted folder gets its prompt within a second of being up', async () => {
      const t = setup();
      t.output(ENABLE_PASTE + WELCOME);
      void t.manager.deliverText('w1', 'first prompt', { withReturn: true });
      await lands(t, 1_000);
      t.dispose();
    });

    it('that never turns bracketed paste on is released by its silence, not by the whole window', async () => {
      const t = setup();
      t.output('my-agent 1.0\r\n$ ');
      void t.manager.deliverText('w1', 'first prompt', { withReturn: true });
      await lands(t, 6_000);
      t.dispose();
    });

    it('that never stops painting is released by the startup window', async () => {
      const t = setup();
      t.output(ENABLE_PASTE);
      const spinner = setInterval(() => t.output('\r|'), 100);
      void t.manager.deliverText('w1', 'first prompt', { withReturn: true });
      await lands(t, 61_000);
      clearInterval(spinner);
      t.dispose();
    });

    it.each([
      [undefined, true], ['cmd.exe', true], ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo', true],
      ['cmd /q /d', true], ['pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass', true], ['bash --login -i', true], ['wsl -d Ubuntu', true],
      ['cmd /k mycli', false], ['powershell -File start.ps1', false], ['bash -lc "mycli"', false], ['bash start.sh', false], ['wsl mycli', false],
      ['cmd /q && mycli', false], ['claude --session-id x', false], ['node "mock.mjs"', false], ['"C:\\Tools\\my-agent.exe"', false],
    ])('%s is a plain shell: %s', (command, shell) => expect(launchesPlainShell(command)).toBe(shell));

    it('is not held when it is a plain shell', async () => {
      const t = setup({ launch: 'cmd.exe' });
      await t.manager.deliverText('w1', 'dir');
      expect(t.writes).toEqual(['dir']);
      t.dispose();
    });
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

  it.each([['Codex 0.178 trust', codex178FolderTrust], ['unknown', unknownChoice]])(
    'holds the first prompt on the %s choice past the startup window, although no hook ever reports', async (_name, screen) => {
      for (const hooked of [true, false]) {
        const t = setup({ hooked, cli: 'codex' });
        t.output(ENABLE_PASTE + screen);
        const done = t.manager.deliverText('w1', 'first prompt', { withReturn: true });
        await vi.advanceTimersByTimeAsync(150_000);
        expect(t.writes).toEqual([]);
        expect(t.session.blockedOn).toBe('startup-prompt');

        t.output(WELCOME);
        await vi.advanceTimersByTimeAsync(61_000);
        await done;
        expect(t.writes.join('')).toContain('first prompt');
        t.dispose();
      }
    });

  it('hooked Codex sends SessionStart only with its first turn: once it is idle the first prompt goes out at once', async () => {
    const t = setup({ hooked: true, cli: 'codex' });
    t.output(ENABLE_PASTE + codexIdleScreen);
    const done = t.manager.deliverText('w1', 'first prompt', { withReturn: true });
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(t.writes.join('')).toContain('first prompt');
    expect(t.writes.at(-1)).toBe('\r');
    t.dispose();
  });

  describe('Codex draws its input box before its conversation exists (P-3141)', () => {
    const deliver = (t: ReturnType<typeof setup>, text = 'first prompt') =>
      t.manager.deliverText('w1', text, { withReturn: true });

    it('holds the first prompt on the settled box until the idle sign, also when that is split over two chunks', async () => {
      const t = setup({ cli: 'codex', starting: true });
      t.output(ENABLE_PASTE + codexIdleScreen);
      const done = deliver(t);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(t.writes).toEqual([]);

      t.output(CODEX_IDLE.slice(0, 14));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.writes).toEqual([]);
      t.output(CODEX_IDLE.slice(14));
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(t.writes.join('')).toContain('first prompt');
      t.dispose();
    });

    it('is not released by another state, and never held again once it was idle', async () => {
      const t = setup({ cli: 'codex', starting: true });
      t.output(ENABLE_PASTE + codexIdleScreen + CODEX_IDLE.replace('idle', 'busy'));
      const done = deliver(t);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes).toEqual([]);
      t.output(CODEX_IDLE);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;

      t.writes.length = 0;
      t.output(CODEX_IDLE.replace('idle', 'busy'));
      const later = deliver(t, 'second');
      await vi.advanceTimersByTimeAsync(1_000);
      await later;
      expect(t.writes.join('')).toContain('second');
      t.dispose();
    });

    it('waits again after a respawn under the same id', async () => {
      const t = setup({ cli: 'codex', starting: true });
      t.output(ENABLE_PASTE + codexIdleScreen + CODEX_IDLE);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await t.watcher.isHoldingDelivery('w1')).toBe(false);

      t.watcher.watch({ sessionId: 'w1', cliType: 'codex' });
      t.output(ENABLE_PASTE + codexIdleScreen);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await t.watcher.isHoldingDelivery('w1')).toBe(true);
      t.dispose();
    });

    it('sends it after 20 s without the sign, and logs why once', async () => {
      vi.mocked(logger.warn).mockClear();
      const t = setup({ cli: 'codex', starting: true });
      t.output(ENABLE_PASTE + codexIdleScreen);
      const done = deliver(t);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(t.writes).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
      expect(t.writes.join('')).toContain('first prompt');
      expect(vi.mocked(logger.warn).mock.calls.filter(([line]) => String(line).includes('no idle sign'))).toHaveLength(1);
      t.dispose();
    });

    it.each([['the sign', 3_000, CODEX_IDLE], ['the 20 s release', 20_000, '']])(
      'sends it right after %s, although the screen never falls silent', async (_name, dueAt, sign) => {
        const t = setup({ cli: 'codex', starting: true });
        t.output(ENABLE_PASTE + codexIdleScreen);
        const repaint = setInterval(() => t.output('\x1b[2J\x1b[H' + codexIdleScreen), 200);
        const done = deliver(t);
        await vi.advanceTimersByTimeAsync(dueAt - 100);
        expect(t.writes).toEqual([]);
        t.output(sign);
        await vi.advanceTimersByTimeAsync(1_000);
        await done;
        expect(t.writes.join('')).toContain('first prompt');
        clearInterval(repaint);
        t.dispose();
      });

    it('counts those 20 s only once Codex reads input: a slow start is not a missing sign', async () => {
      const t = setup({ cli: 'codex', starting: true });
      t.output('X:\\repo>codex');
      const done = deliver(t);
      await vi.advanceTimersByTimeAsync(25_000);
      t.output(ENABLE_PASTE + codexIdleScreen);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes).toEqual([]);
      t.output(CODEX_IDLE);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(t.writes.join('')).toContain('first prompt');
      t.dispose();
    });

    it('counts those 20 s from the answer to a folder question, as the conversation starts only then', async () => {
      const t = setup({ cli: 'codex', starting: true });
      t.output(ENABLE_PASTE + codex178FolderTrust);
      const done = deliver(t);
      await vi.advanceTimersByTimeAsync(40_000);
      t.output('\x1b[2J\x1b[H' + codexIdleScreen);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes).toEqual([]);
      t.output(CODEX_IDLE);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(t.writes.join('')).toContain('first prompt');
      t.dispose();
    });

    it('never holds what the user types, nor another CLI', async () => {
      const codex = setup({ cli: 'codex', starting: true });
      codex.output(ENABLE_PASTE + codexIdleScreen);
      codex.manager.write('w1', 'typed by hand', 'input');
      expect(codex.writes).toEqual(['typed by hand']);
      codex.dispose();

      const claude = setup({ cli: 'claude' });
      claude.output(ENABLE_PASTE + WELCOME);
      const done = deliver(claude);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(claude.writes.join('')).toContain('first prompt');
      claude.dispose();
    });
  });

  describe.each([['fresh start', false], ['resume', true]])('start-up rename on %s', (_name, isResume) => {
    const start = (t: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) => scheduleSessionReloadPrompt({
      sessionId: 'w1', cliSessionName: 'n1', isResume,
      cfg: { renameCommand: '/rename {cliSessionName}', initialPromptDelay: 2000 } as never,
      ptyManager: t.manager, sessionManager: { getSession: () => null } as never,
      ...extra,
    });

    it('types nothing while the prompt shows, then renames', async () => {
      const t = setup({ cli: 'codex' });
      start(t);
      t.output(ENABLE_PASTE + codex178FolderTrust);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(t.writes).toEqual([]);

      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes.join('')).toContain('/rename n1');
      expect(t.writes.at(-1)).toBe('\r');
      t.dispose();
    });

    it('holds its second Enter when the prompt paints after the rename text', async () => {
      const t = setup({ cli: 'codex' });
      start(t);
      t.output(ENABLE_PASTE);
      while (t.writes.length === 0) await vi.advanceTimersByTimeAsync(50);
      t.output(`\r\n${codex178FolderTrust}`);
      await vi.advanceTimersByTimeAsync(150_000);
      expect(t.writes).not.toContain('\r');

      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes.at(-1)).toBe('\r');
      t.dispose();
    });

    it.each([true, false])('types nothing into the shell of a CLI that quit before it turned paste mode on (hooked: %s)', async (hooked) => {
      const t = setup({ cli: 'codex', hooked });
      start(t);
      t.output('No conversation found\r\n\r\nC:\\work>');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(t.writes).toEqual([]);
      t.dispose();
    });

    it('sends no second Enter when the CLI quits right after the rename text', async () => {
      const t = setup({ cli: 'codex' });
      start(t);
      t.output(ENABLE_PASTE + codexIdleScreen);
      while (t.writes.length === 0) await vi.advanceTimersByTimeAsync(50);
      t.output(CODEX_QUIT);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes).toHaveLength(1);
      expect(t.writes[0]).toContain('/rename n1');
      t.dispose();
    });

    it('judges paste mode when the hold ends, not when the rename was due', async () => {
      const t = setup({ cli: 'codex', hooked: true, starting: true });
      start(t);
      await vi.advanceTimersByTimeAsync(30_000);
      t.output(ENABLE_PASTE + codexIdleScreen + CODEX_IDLE);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(t.writes.join('')).toContain('/rename n1');
      expect(t.writes.at(-1)).toBe('\r');
      t.dispose();
    });

    it('still renames an unhooked CLI that turns paste mode on a little late', async () => {
      const t = setup({ cli: 'codex' });
      start(t);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(t.writes).toEqual([]);
      t.output(ENABLE_PASTE + codexIdleScreen);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes.join('')).toContain('/rename n1');
      t.dispose();
    });

    it.each([['before', 500], ['after', 4_000]])('keeps a message sent %s the held rename a message of its own', async (_when, sentAt) => {
      const t = setup({ hooked: true });
      start(t);
      t.output(ENABLE_PASTE + codexIdleScreen);
      await vi.advanceTimersByTimeAsync(sentAt);
      const sent = deliverPromptSequenceToSession({
        sessionId: 'w1', text: 'codex two', ptyManager: t.manager,
        sessionManager: { getSession: () => ({ id: 'w1', name: 'w1', cliType: 'codex' }) } as never,
        configLoader: { getCliTypeEntry: () => ({ submitSuffix: '\\r' }) } as never,
      });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(t.writes).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      await sent;
      // An Enter written on its own submits; what was typed between two of those is one message.
      const messages = t.writes.map(data => data === '\r' ? '\0' : data).join('').split('\0').filter(Boolean);
      expect(messages).toHaveLength(2);
      expect(messages.filter(message => message.includes('codex two') && message.includes('/rename'))).toEqual([]);
      t.dispose();
    });

    it('never writes a held rename that was cancelled, although a new process took the same session id', async () => {
      const t = setup({ cli: 'codex' });
      let cancel: (() => void) | undefined;
      start(t, { onPromptCancel: c => { cancel = c; } });
      t.output(ENABLE_PASTE + codex178FolderTrust);
      await vi.advanceTimersByTimeAsync(15_000);
      cancel!();
      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes).toEqual([]);
      t.dispose();
    });

    it('stops at a CLI that quit while the rename was held: nothing reaches the shell it leaves', async () => {
      const t = setup({ cli: 'codex' });
      const session = { id: 'w1', name: 'w1', cliType: 'codex' };
      const onPromptComplete = vi.fn();
      start(t, {
        cfg: { renameCommand: '/rename {cliSessionName}', initialPromptDelay: 2000, initialPrompt: [{ label: 'init', sequence: 'dir' }] },
        contextText: 'context', onPromptComplete, sessionManager: { getSession: () => session },
      });
      const outcome = pendingStartup(session as never)?.then(() => 'settled', (error: unknown) => error);
      t.output(ENABLE_PASTE + codex178FolderTrust);
      await vi.advanceTimersByTimeAsync(15_000);
      t.output(CODEX_QUIT);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.writes).toEqual([]);
      expect(onPromptComplete).not.toHaveBeenCalled();
      if (!isResume) expect(await outcome).toBeInstanceOf(CliExitedError);
      expect(pendingStartup(session as never)).toBeUndefined();
      t.dispose();
    });
  });

  describe('a CLI that quit at its prompt with nothing waiting yet', () => {
    it('gets no start-up text once the init delay is over', async () => {
      const t = setup({ cli: 'codex' });
      const session = { id: 'w1', name: 'w1', cliType: 'codex' };
      scheduleSessionReloadPrompt({
        sessionId: 'w1', cliSessionName: 'n1', isResume: false, contextText: 'context',
        cfg: { renameCommand: '/rename {cliSessionName}', initialPromptDelay: 5000 } as never,
        ptyManager: t.manager, sessionManager: { getSession: () => session } as never,
      });
      const outcome = pendingStartup(session as never)!.then(() => 'settled', (error: unknown) => error);
      t.output(ENABLE_PASTE + codex178FolderTrust);
      await vi.advanceTimersByTimeAsync(1_000);
      t.output(CODEX_QUIT);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.writes).toEqual([]);
      expect(await outcome).toBeInstanceOf(CliExitedError);
      t.dispose();
    });

    it('stays refused past the startup window, until a CLI runs there again', async () => {
      const t = setup({ cli: 'codex' });
      t.output(ENABLE_PASTE + codex178FolderTrust);
      await vi.advanceTimersByTimeAsync(1_000);
      t.output(CODEX_QUIT);
      await vi.advanceTimersByTimeAsync(120_000);
      const refused = t.manager.deliverText('w1', 'late').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await refused).toBeInstanceOf(CliExitedError);
      expect(t.writes).toEqual([]);

      t.output(ENABLE_PASTE + codexIdleScreen);
      await t.manager.deliverText('w1', 'hello');
      expect(t.writes.join('')).toContain('hello');
      t.dispose();
    });

    it('does not count a CLI that got past its prompt and was quit later', async () => {
      const t = setup({ cli: 'codex' });
      t.output(ENABLE_PASTE + codex178FolderTrust);
      await vi.advanceTimersByTimeAsync(1_000);
      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(61_000);
      t.output(CODEX_QUIT);
      await t.manager.deliverText('w1', 'dir');
      expect(t.writes).toEqual(['dir']);
      t.dispose();
    });
  });

  describe('a late submit-only retry while an init item is being typed', () => {
    afterEach(() => promptSubmitSignal.forget('w1'));

    const typed = (t: ReturnType<typeof setup>) => t.writes.map(data => data.replace(/\x1b\[20[01]~/g, ''));
    const undisturbed = ['message', '\r', 'first half', 'second half', '\r'];

    /** A verified message whose submit hook never came: its retry is due 14 s later, inside the item's pause. */
    const run = async (duringPause: (cancel: () => void) => void = () => {}) => {
      const t = setup({ cli: 'codex' });
      const session = { id: 'w1', name: 'w1', cliType: 'codex' };
      t.output(ENABLE_PASTE + WELCOME);
      await vi.advanceTimersByTimeAsync(61_000);
      let cancelled = false;
      const sent = deliverPromptSequenceToSession({
        sessionId: 'w1', text: 'message', ptyManager: t.manager, isCancelled: () => cancelled,
        sessionManager: { getSession: () => session } as never,
        configLoader: { getCliTypeEntry: () => ({ submitSuffix: '\\r' }) } as never,
        verifyDelivery: { requirePromptSubmit: true },
      });
      scheduleSessionReloadPrompt({
        sessionId: 'w1', cliSessionName: 'n1', isResume: false,
        cfg: { initialPromptDelay: 10_000, initialPrompt: [{ label: 'role', sequence: 'first half{Wait 10000}second half' }] } as never,
        ptyManager: t.manager, sessionManager: { getSession: () => null } as never,
      });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(typed(t)).toEqual(['message', '\r', 'first half']);
      await vi.advanceTimersByTimeAsync(5_000);
      duringPause(() => { cancelled = true; });
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await sent;
      t.dispose();
      return { writes: typed(t), result };
    };

    it('sends its Enter after the item, never between its halves', async () => {
      const { writes, result } = await run();
      expect(writes).toEqual([...undisturbed, '\r']);
      expect(result?.retryCount).toBe(1);
    });

    it.each([
      ['the submit hook arrived', () => promptSubmitSignal.record('w1', Date.now()), 'confirmed'],
      ['the delivery was cancelled', (cancel: () => void) => cancel(), 'suspected_stuck'],
    ])('sends nothing when %s while it waited', async (_why, duringPause, status) => {
      const { writes, result } = await run(duringPause);
      expect(writes).toEqual(undisturbed);
      expect(result).toMatchObject({ status, retryCount: 0 });
    });
  });

  describe('a first prompt that begins with a key', () => {
    const session = { id: 'w1', name: 'w1', cliType: 'codex' };
    const startWithKey = (t: ReturnType<typeof setup>, onPromptCancel?: (cancel: () => void) => void) => scheduleSessionReloadPrompt({
      sessionId: 'w1', cliSessionName: 'n1', isResume: false, cfg: { initialPromptDelay: 0 } as never,
      contextText: '{Down}hello', ptyManager: t.manager, sessionManager: { getSession: () => session } as never,
      configLoader: { getCliTypeEntry: () => ({ submitSuffix: '\\r' }) } as never,
      fallbackCompleteDelayMs: 0, onPromptCancel,
    });

    it('holds the key while a menu is open', async () => {
      const t = setup({ cli: 'codex' });
      t.output(ENABLE_PASTE + unknownChoice);
      startWithKey(t);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.writes).toEqual([]);

      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes[0]).toBe('\x1b[B');
      expect(t.writes.join('')).toContain('hello');
      t.dispose();
    });

    it('does not hold a bare key a caller picked for the open menu (session_send_input)', async () => {
      const t = setup({ cli: 'codex' });
      t.output(ENABLE_PASTE + unknownChoice);
      const done = deliverPromptSequenceToSession({
        sessionId: 'w1', text: '{Down}', explicitKeys: true, impliedSubmit: false, ptyManager: t.manager,
        sessionManager: { getSession: () => session } as never,
        configLoader: { getCliTypeEntry: () => ({ submitSuffix: '\\r' }) } as never,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes).toEqual(['\x1b[B']);
      await done;
      t.dispose();
    });

    it('lets such a key through while the first prompt is held behind that menu', async () => {
      const t = setup({ cli: 'codex' });
      t.output(ENABLE_PASTE + unknownChoice);
      startWithKey(t);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes).toEqual([]);

      void deliverPromptSequenceToSession({
        sessionId: 'w1', text: '{Up}', explicitKeys: true, impliedSubmit: false, ptyManager: t.manager,
        sessionManager: { getSession: () => ({ ...session, ...t.session }) } as never,
        configLoader: { getCliTypeEntry: () => ({ submitSuffix: '\\r' }) } as never,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.writes).toEqual(['\x1b[A']);

      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.writes.join('')).toContain('hello');
      t.dispose();
    });

    it("leaves out the Enter Helm adds for a busy Codex when a menu opened after the caller's own", async () => {
      const t = setup({ cli: 'codex' });
      t.output(ENABLE_PASTE + codexIdleScreen);
      const done = deliverPromptSequenceToSession({
        sessionId: 'w1', text: '{Enter}', explicitKeys: true, impliedSubmit: false, ptyManager: t.manager,
        sessionManager: { getSession: () => ({ ...session, activityLevel: 'active' }) } as never,
        configLoader: { getCliTypeEntry: () => ({ submitSuffix: '\\r', provider: 'codex' }) } as never,
      });
      while (t.writes.length === 0) await vi.advanceTimersByTimeAsync(50);
      t.output(`\x1b[H\x1b[2J${unknownChoice}`);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes).toEqual(['\r']);

      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      expect(t.writes).toEqual(['\r']);
      t.dispose();
    });

    it('drops it when the start-up is cancelled meanwhile', async () => {
      const t = setup({ cli: 'codex' });
      let cancel: (() => void) | undefined;
      t.output(ENABLE_PASTE + unknownChoice);
      startWithKey(t, c => { cancel = c; });
      await vi.advanceTimersByTimeAsync(5_000);
      cancel!();
      t.output(WELCOME);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.writes).toEqual([]);
      t.dispose();
    });
  });
});
