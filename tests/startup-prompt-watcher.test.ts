import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as YAML from 'yaml';
import type { CliTypeConfig } from '../src/config/loader.js';
import { serializeSession } from '../src/session/session-persistence.js';
import { StartupPromptWatcher } from '../src/session/startup-prompt-watcher.js';
import { TerminalScreenBuffer } from '../src/session/terminal-screen-buffer.js';
import { CLAUDE_FOLDER_TRUST, CODEX_FOLDER_TRUST, COPILOT_FOLDER_TRUST } from '../src/config/startup-prompt-rules.js';
import { ansiEscapeSplitInsideText, ansiSplit, claude2FolderTrust, cliMainScreen, codex178FolderTrust, codexResumedQuotingTrust, knownStartupPromptText, unknownChoice } from './fixtures/startup-prompts.js';
import { CLAUDE_TRUST_CAPTURE_SIZE, claudeTrustCapture } from './fixtures/claude-folder-trust-capture.js';

const shipped = Object.values(YAML.parse(readFileSync(new URL('../src/config/cli-types.yaml', import.meta.url), 'utf8')) as Record<string, CliTypeConfig>);
const rules = {
  claude: shipped.find(entry => entry.displayName === 'Claude Code')?.startupPrompts ?? [],
  codex: shipped.find(entry => entry.displayName === 'Codex')?.startupPrompts ?? [],
  copilot: shipped.find(entry => entry.displayName === 'GitHub Copilot CLI')?.startupPrompts ?? [],
};

/** A real watcher judging a real headless-xterm screen, fed the way PtyManager feeds both. */
function makeWatcher(options: { size?: { cols: number; rows: number }; awaitsReady?: boolean } = {}) {
  const updateSession = vi.fn();
  const screens = new TerminalScreenBuffer();
  const watcher = new StartupPromptWatcher({
    getPrompts: (cliType) => cliType === 'switched-off' ? null : rules[cliType as keyof typeof rules] ?? [],
    updateSession,
    readScreen: sessionId => screens.viewport(sessionId),
    awaitsReady: () => options.awaitsReady ?? false,
    startupWindowMs: 60_000,
    reminderDelayMs: 30_000,
  });
  const watch = (sessionId: string, cliType: string, creatorSessionId?: string) => {
    screens.attach(sessionId, options.size ?? { cols: 120, rows: 30 });
    watcher.watch({ sessionId, cliType, ...(creatorSessionId ? { creatorSessionId } : {}) });
  };
  const output = async (sessionId: string, ...chunks: string[]) => {
    for (const chunk of chunks) {
      screens.append(sessionId, chunk);
      watcher.processOutput(sessionId, chunk);
    }
    await vi.advanceTimersByTimeAsync(5);
  };
  return { watcher, updateSession, watch, output };
}

describe('StartupPromptWatcher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it.each([
    ['claude', knownStartupPromptText.claudeCode],
    ['codex', knownStartupPromptText.codexTrust],
    ['codex', knownStartupPromptText.codexAllow],
    ['copilot', knownStartupPromptText.copilotConfirm],
    ['copilot', knownStartupPromptText.copilotTrust],
  ])('detects split ANSI-wrapped known text for %s', async (cliType, prompt) => {
    const t = makeWatcher();
    const blocked = vi.fn();
    t.watcher.on('blocked', blocked);
    t.watch('s1', cliType, 'creator-1');
    await t.output('s1', ...ansiSplit(prompt));

    expect(t.updateSession).toHaveBeenCalledWith('s1', { blockedOn: 'startup-prompt' });
    expect(blocked).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1', cliType, creatorSessionId: 'creator-1', repeat: false,
      excerpt: prompt,
    }));
    t.watcher.dispose();
  });

  it('matches when an ANSI sequence is split inside prompt text', async () => {
    const t = makeWatcher();
    t.watch('split-escape', 'claude');
    await t.output('split-escape', ...ansiEscapeSplitInsideText(knownStartupPromptText.claudeCode));
    expect(t.updateSession).toHaveBeenCalledWith('split-escape', { blockedOn: 'startup-prompt' });
    t.watcher.dispose();
  });

  describe("Claude Code's real folder-trust capture (UAT U14)", () => {
    it('is detected although the CLI repaints it in place and draws after it', async () => {
      const t = makeWatcher({ size: CLAUDE_TRUST_CAPTURE_SIZE });
      const blocked = vi.fn();
      t.watcher.on('blocked', blocked);
      t.watch('cc', 'claude');
      await t.output('cc', claudeTrustCapture.dialog);

      expect(t.updateSession).toHaveBeenCalledWith('cc', { blockedOn: 'startup-prompt' });
      expect(blocked).toHaveBeenCalledTimes(1);
      expect(blocked).toHaveBeenCalledWith(expect.objectContaining({ rule: CLAUDE_FOLDER_TRUST.rule.regex }));
      t.watcher.dispose();
    });

    it('clears when a dead dialog is left above exit text and a relaunched CLI (inline TUI, UAT U14d)', async () => {
      const t = makeWatcher({ size: { cols: CLAUDE_TRUST_CAPTURE_SIZE.cols, rows: 91 } });
      t.watch('cc', 'claude');
      await t.output('cc', claudeTrustCapture.dialog);
      expect(t.updateSession).toHaveBeenLastCalledWith('cc', { blockedOn: 'startup-prompt' });

      await t.output('cc', [
        '\x1b[30;1H',
        "Claude Code didn't start because this folder isn't trusted.",
        '',
        'X:\\repo.helm-worktrees\\w1>claude',
        '\u256d\u2500\u2500\u2500 Claude Code \u2500\u2500\u2500\u256e',
        '\u2502 Welcome back!          \u2502',
        '\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f',
        '',
        '> ',
      ].join('\r\n'));
      expect(t.updateSession).toHaveBeenLastCalledWith('cc', { blockedOn: undefined });
      t.watcher.dispose();
    });

    it('clears once answered and never re-triggers on the answered dialog', async () => {
      const t = makeWatcher({ size: CLAUDE_TRUST_CAPTURE_SIZE });
      const blocked = vi.fn();
      t.watcher.on('blocked', blocked);
      t.watch('cc', 'claude');
      await t.output('cc', claudeTrustCapture.dialog);
      await t.output('cc', claudeTrustCapture.answered);
      expect(t.updateSession).toHaveBeenLastCalledWith('cc', { blockedOn: undefined });

      await t.output('cc', '\r\n> working on it\r\n'.repeat(40));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(blocked).toHaveBeenCalledTimes(1);
      expect(t.updateSession).toHaveBeenLastCalledWith('cc', { blockedOn: undefined });
      t.watcher.dispose();
    });
  });

  it('sends one reminder at 30 seconds only while the same prompt remains', async () => {
    const t = makeWatcher();
    const blocked = vi.fn();
    t.watcher.on('blocked', blocked);
    t.watch('s1', 'claude');
    await t.output('s1', ...ansiSplit(knownStartupPromptText.claudeCode));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(blocked).toHaveBeenCalledTimes(2);
    expect(blocked.mock.calls[1][0]).toMatchObject({ repeat: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(blocked).toHaveBeenCalledTimes(2);
    t.watcher.dispose();
  });

  it('clears when the prompt scrolls off the screen', async () => {
    const t = makeWatcher();
    const blocked = vi.fn();
    t.watcher.on('blocked', blocked);
    t.watch('s1', 'claude');
    await t.output('s1', knownStartupPromptText.claudeCode);
    await t.output('s1', 'line\r\n'.repeat(40));
    expect(t.updateSession).toHaveBeenLastCalledWith('s1', { blockedOn: undefined });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(blocked).toHaveBeenCalledTimes(1);
    t.watcher.dispose();
  });

  it.each(['\x1b[2J', '\x1bc'])('drops the prompt when the screen is cleared by %s', async (reset) => {
    const t = makeWatcher();
    t.watch('reset', 'claude');
    await t.output('reset', knownStartupPromptText.claudeCode);
    await t.output('reset', `${reset}Starting a new workspace`);
    expect(t.updateSession).toHaveBeenLastCalledWith('reset', { blockedOn: undefined });
    t.watcher.dispose();
  });

  it('readiness under a live prompt keeps the block until the prompt is answered', async () => {
    const t = makeWatcher();
    t.watch('early-ready', 'claude');
    await t.output('early-ready', knownStartupPromptText.claudeFolderTrust);
    t.watcher.markReady('early-ready');
    expect(await t.watcher.isHoldingDelivery('early-ready')).toBe(true);
    expect(t.updateSession).toHaveBeenLastCalledWith('early-ready', { blockedOn: 'startup-prompt' });

    await t.output('early-ready', cliMainScreen);
    expect(t.updateSession).toHaveBeenLastCalledWith('early-ready', { blockedOn: undefined });
    expect(await t.watcher.isHoldingDelivery('early-ready')).toBe(false);
    t.watcher.dispose();
  });

  it('holds delivery for a CLI that reports readiness until it does, and reads the screen fresh', async () => {
    const t = makeWatcher({ awaitsReady: true });
    t.watch('hooked', 'claude');
    await t.output('hooked', '\x1b[?2004h');
    expect(await t.watcher.isHoldingDelivery('hooked')).toBe(true);
    t.watcher.markReady('hooked');
    expect(await t.watcher.isHoldingDelivery('hooked')).toBe(false);
    t.watcher.dispose();
  });

  it('stops watching after readiness or the startup window', async () => {
    const t = makeWatcher();
    const blocked = vi.fn();
    t.watcher.on('blocked', blocked);
    t.watch('ready', 'claude');
    t.watcher.markReady('ready');
    await t.output('ready', knownStartupPromptText.claudeCode);
    t.watch('expired', 'claude');
    await vi.advanceTimersByTimeAsync(60_000);
    await t.output('expired', knownStartupPromptText.claudeCode);
    expect(blocked).not.toHaveBeenCalled();
    expect(t.updateSession).not.toHaveBeenCalled();
    t.watcher.dispose();
  });

  it.each([['claude', codex178FolderTrust], ['codex', claude2FolderTrust], ['custom-cli', unknownChoice]])(
    'a choice screen %s has no rule for blocks it, unnamed, until it is gone', async (cliType, screen) => {
      const t = makeWatcher();
      const blocked = vi.fn();
      t.watcher.on('blocked', blocked);
      t.watch('u', cliType);
      await t.output('u', screen);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(t.updateSession).toHaveBeenLastCalledWith('u', { blockedOn: 'startup-prompt' });
      expect(blocked.mock.calls.map(([event]) => [event.rule, event.repeat])).toEqual([['', false], ['', true]]);

      await t.output('u', cliMainScreen);
      expect(t.updateSession).toHaveBeenLastCalledWith('u', { blockedOn: undefined });
      t.watcher.dispose();
    });

  it("does not take a trust option quoted above a resumed Codex's idle composer for an open dialog", async () => {
    const t = makeWatcher();
    t.watch('resumed', 'codex');
    await t.output('resumed', codexResumedQuotingTrust);
    expect(await t.watcher.isHoldingDelivery('resumed')).toBe(false);
    expect(t.updateSession).not.toHaveBeenCalled();
    t.watcher.dispose();
  });

  it("keeps holding Copilot's trust dialog with the cursor moved below the matched option", async () => {
    const t = makeWatcher();
    t.watch('moved', 'copilot');
    await t.output('moved', knownStartupPromptText.copilotFolderTrust
      .replace('\u276f Yes', '  Yes').replace('  No (Esc)', '\u276f No (Esc)'));
    expect(await t.watcher.isHoldingDelivery('moved')).toBe(true);
    t.watcher.dispose();
  });

  it('watches nothing for a CLI type whose prompts were switched off', async () => {
    const t = makeWatcher({ awaitsReady: true });
    t.watch('off', 'switched-off');
    await t.output('off', unknownChoice);
    expect(t.updateSession).not.toHaveBeenCalled();
    expect(await t.watcher.isHoldingDelivery('off')).toBe(false);
    t.watcher.dispose();
  });

  it('leaves unknown CLI types inert and removes session timers', async () => {
    const t = makeWatcher();
    const blocked = vi.fn();
    t.watcher.on('blocked', blocked);
    t.watch('unknown', 'custom-cli');
    await t.output('unknown', knownStartupPromptText.claudeCode);
    t.watch('removed', 'claude');
    t.watcher.removeSession('removed');
    await vi.runAllTimersAsync();
    expect(blocked).not.toHaveBeenCalled();
    t.watcher.dispose();
  });

  describe.each([
    ['claude', knownStartupPromptText.claudeFolderTrust, CLAUDE_FOLDER_TRUST],
    ['codex', knownStartupPromptText.codexFolderTrust, CODEX_FOLDER_TRUST],
    ['codex', codex178FolderTrust, CODEX_FOLDER_TRUST],
    ['claude', claude2FolderTrust, CLAUDE_FOLDER_TRUST],
    ['copilot', knownStartupPromptText.copilotFolderTrust, COPILOT_FOLDER_TRUST],
  ] as const)("%s's current folder-trust prompt", (cliType, screen, prompt) => {
    it('is detected with its options below the question, naming its rule', async () => {
      const t = makeWatcher();
      const blocked = vi.fn();
      t.watcher.on('blocked', blocked);
      t.watch('trust', cliType);
      await t.output('trust', ...ansiSplit(screen));

      expect(t.updateSession).toHaveBeenCalledWith('trust', { blockedOn: 'startup-prompt' });
      expect(blocked).toHaveBeenCalledWith(expect.objectContaining({ rule: prompt.rule.regex, repeat: false }));
      t.watcher.dispose();
    });

    it('clears once the CLI moves past it to its own screen', async () => {
      const t = makeWatcher();
      t.watch('trusted', cliType);
      await t.output('trusted', screen);
      await t.output('trusted', cliMainScreen);
      expect(t.updateSession).toHaveBeenLastCalledWith('trusted', { blockedOn: undefined });
      t.watcher.dispose();
    });

    it('stays blocked past the startup window while nobody has answered it', async () => {
      const t = makeWatcher();
      t.watch('slow', cliType);
      await t.output('slow', screen);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(t.updateSession).toHaveBeenLastCalledWith('slow', { blockedOn: 'startup-prompt' });

      await t.output('slow', cliMainScreen);
      expect(t.updateSession).toHaveBeenLastCalledWith('slow', { blockedOn: undefined });
      t.watcher.dispose();
    });
  });

  it('keeps blockedOn out of serialized session data', () => {
    const serialized = serializeSession({
      id: 's1', name: 'Claude', cliType: 'claude', processId: 1, blockedOn: 'startup-prompt',
    });
    expect(serialized).not.toHaveProperty('blockedOn');
  });
});
