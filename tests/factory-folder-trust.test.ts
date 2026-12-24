/**
 * Folder trust for factory members and ordinary sessions (factory UAT blocker).
 * Real FactoryManager for the event log, real directories for the worktree check, and the real
 * TerminalScreenBuffer rendering a fake TUI (seeded with real captures) that repaints its selection
 * when it reads the arrow key: the answer is judged on the rendered screen, as in the app.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerFactoryFolderTrust, launchStaysIn } from '../src/session/factory-folder-trust.js';
import { FactoryManager } from '../src/session/factory-manager.js';
import { worktreePathFor } from '../src/session/factory-git.js';
import { CLAUDE_FOLDER_TRUST, CODEX_FOLDER_TRUST, COPILOT_FOLDER_TRUST, LEGACY_TRUST_FOLDER_PROMPT } from '../src/config/startup-prompt-rules.js';
import { TerminalScreenBuffer } from '../src/session/terminal-screen-buffer.js';
import { CLAUDE_TRUST_CAPTURE_SIZE, claudeTrustCapture } from './fixtures/claude-folder-trust-capture.js';
import { claude2FolderTrust, codex178FolderTrust, knownStartupPromptText } from './fixtures/startup-prompts.js';
import type { HookProvider } from '../src/session/hooks/hook-normaliser.js';
import type { SessionInfo } from '../src/types/session.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const root = mkdtempSync(join(tmpdir(), 'helm-folder-trust-'));
const projectDir = join(root, 'repo');
const worktree = worktreePathFor(projectDir, 'w1');
const elsewhere = join(root, 'other');
for (const dir of [projectDir, worktree, elsewhere]) mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ARROW_DOWN = '\x1b[B';
const ENTER = '\r';
const SIZE = CLAUDE_TRUST_CAPTURE_SIZE;

/**
 * A TUI dialog on a real screen buffer. It paints `bytes`, then owns the option rows: the cursor
 * glyph sits on `selected`, and each arrow it reads moves it one row (unless the arrow is lost).
 */
async function fakeTui(bytes: string, marker: string, selected: number, size: { cols: number; rows: number } = SIZE) {
  const screens = new TerminalScreenBuffer();
  screens.attach('s1', size);
  screens.append('s1', bytes);
  const painted = await screens.viewport('s1');
  // The live dialog is the lowest one: an inline terminal may keep a dead dialog above it.
  const markerRow = painted.findLastIndex(line => line.includes(marker));
  const column = painted[markerRow].indexOf(marker);
  // The option rows: the marked one and its neighbours that start their label at the same column.
  const rows: number[] = [];
  for (let row = 0; row < painted.length; row++) {
    const line = painted[row];
    const label = line.slice(column + 1).trim();
    if (row === markerRow || (label && line.slice(0, column + 1).replace(/[\s\u2502]/g, '') === '' && Math.abs(row - markerRow) <= 3 && line.length > column + 2)) rows.push(row);
  }
  const lines = rows.map(row => painted[row].slice(0, column) + ' ' + painted[row].slice(column + 1));
  const writes: string[] = [];
  const state = { selected, lostArrows: 0, extraPaints: 0 };
  const repaint = () => {
    screens.append('s1', rows.map((row, index) => {
      const line = index === state.selected ? lines[index].slice(0, column) + marker + lines[index].slice(column + 1) : lines[index];
      return `\x1b[${row + 1};1H\x1b[2K${line}`;
    }).join(''));
  };
  repaint();
  let paintCount = 0;
  return {
    writes,
    state,
    labels: lines.map(line => line.trim().replace(/^\u2502\s*/, '')),
    write: (data: string) => {
      writes.push(data);
      if (data !== ARROW_DOWN) return;
      if (state.lostArrows > 0) { state.lostArrows--; return; }
      state.selected = Math.min(state.selected + 1, rows.length - 1);
      repaint();
    },
    readScreen: async () => {
      // A dialog still painting in: each read sees a new frame until the extra paints run out.
      if (state.extraPaints > 0) { state.extraPaints--; screens.append('s1', `\x1b[${size.rows};1H\x1b[2Kframe ${++paintCount}`); }
      return screens.viewport('s1');
    },
  };
}

type Tui = Awaited<ReturnType<typeof fakeTui>>;

/** Claude 2.1.354's dialog asking about `folder`, on a terminal the longest path here fits on unless told otherwise. */
const claudeDialog = (folder: string) => claude2FolderTrust.replace('X:\\repo', () => folder);
const claudeTui = (folder = worktree, size = { cols: 400, rows: SIZE.rows }) => fakeTui(claudeDialog(folder), '\u276f', 0, size);
const codexTui = () => fakeTui(knownStartupPromptText.codexFolderTrust, '\u203a', 0);
const copilotTui = (selected = 0) => fakeTui(knownStartupPromptText.copilotFolderTrust.replace('X:\\repo.helm-worktrees\\w1', () => worktree), '\u276f', selected, { cols: 400, rows: SIZE.rows });

function setup(session: Partial<SessionInfo>, tui: Tui | null, provider: HookProvider | null = 'claude', launchCommand: string | null = 'cli --flag') {
  const factories = new FactoryManager({ persist: () => {}, projectExists: () => true, liveSessionCount: () => 0 });
  const factory = factories.create({ projectId: 'p1', name: 'F', targetBranch: 'main' });
  const member: SessionInfo = { id: 's1', name: 'worker-1', cliType: 'claude', processId: 1, factoryId: factory.id, workingDir: worktree, ...session };
  const writes: string[] = tui?.writes ?? [];
  const answer = (rule = CLAUDE_FOLDER_TRUST.rule.regex, repeat = false) => answerFactoryFolderTrust(
    { sessionId: 's1', cliType: 'claude', excerpt: 'Yes, I trust this folder', rule, repeat },
    {
      getSession: () => member,
      providerOf: () => provider,
      getFactory: id => factories.get(id),
      repoDir: factory => (factory.projectId === 'p1' ? projectDir : undefined),
      write: (_id, data) => { if (tui) tui.write(data); else writes.push(data); },
      readScreen: () => (tui ? tui.readScreen() : Promise.resolve([])),
      launchCommand: () => launchCommand ?? undefined,
      recordEvent: (id, event) => { factories.recordEvent(id, event); },
      pollMs: 1,
    },
  );
  return { answer, writes, events: () => factories.get(factory.id)?.events ?? [] };
}

afterEach(() => { vi.useRealTimers(); });

describe('answerFactoryFolderTrust', () => {
  it.each([['its own worktree', worktree], ['the project dir', projectDir]])('accepts for a factory member in %s, and logs it once', async (_label, dir) => {
    const tui = await claudeTui(dir);
    const t = setup({ workingDir: dir }, tui);
    await expect(t.answer()).resolves.toBe(true);
    // The cursor starts on "No, exit": one step down, seen on screen, then Enter.
    expect(t.writes).toEqual([ARROW_DOWN, ENTER]);
    expect(tui.labels[tui.state.selected]).toBe('Yes, I trust this folder');
    expect(t.events()).toEqual([expect.objectContaining({ kind: 'trust', text: `trusted folder ${dir} for worker-1`, sessionId: 's1' })]);
  });

  it('never presses Enter when the arrow is lost and the cursor stays on "No, exit" (UAT U14b)', async () => {
    const tui = await claudeTui();
    tui.state.lostArrows = Infinity;
    const t = setup({}, tui);
    await expect(t.answer()).resolves.toBe(false);
    expect(t.writes).not.toContain(ENTER);
    expect(t.writes.length).toBeGreaterThan(0);
    expect(t.writes.length).toBeLessThanOrEqual(3);
    expect(t.events()).toEqual([]);
  });

  it('moves again after a lost arrow, and presses Enter once the accept option shows selected', async () => {
    const tui = await claudeTui();
    tui.state.lostArrows = 1;
    const t = setup({}, tui);
    await expect(t.answer()).resolves.toBe(true);
    expect(t.writes).toEqual([ARROW_DOWN, ARROW_DOWN, ENTER]);
  });

  it('waits for the dialog to stop repainting before the first key', async () => {
    const tui = await claudeTui();
    tui.state.extraPaints = 5;
    const t = setup({}, tui);
    const before: number[] = [];
    const read = tui.readScreen;
    tui.readScreen = async () => { if (tui.state.extraPaints > 0) before.push(tui.writes.length); return read(); };
    await expect(t.answer()).resolves.toBe(true);
    expect(before.length).toBe(5);
    expect(before.every(count => count === 0)).toBe(true);
    expect(t.writes).toEqual([ARROW_DOWN, ENTER]);
  });

  it('presses nothing, and raises no alert, when the prompt has left the screen', async () => {
    const tui = await claudeTui();
    const t = setup({}, tui);
    tui.readScreen = async () => ['> ready'];
    await expect(t.answer()).resolves.toBe(true);
    expect(t.writes).toEqual([]);
  });

  it('steers by the live dialog, never by a dead one left above it (inline relaunch, UAT U14d)', async () => {
    // The capture's dead dialog, about another folder, ends on "❯ Yes, I trust this folder"; the live one starts on "No, exit".
    const relaunched = [
      '\x1b[30;1H',
      "Claude Code didn't start because this folder isn't trusted.",
      `${worktree}>claude`,
      claudeDialog(worktree),
    ].join('\r\n');
    const tui = await fakeTui(claudeTrustCapture.dialog + relaunched, '\u276f', 0, { cols: 400, rows: 60 });
    const t = setup({}, tui);
    await expect(t.answer()).resolves.toBe(true);
    expect(t.writes).toEqual([ARROW_DOWN, ENTER]);
    expect(tui.labels[tui.state.selected]).toBe('Yes, I trust this folder');
  });

  it('codex: selects Trust and continue', async () => {
    const tui = await codexTui();
    const t = setup({}, tui, 'codex');
    await expect(t.answer(CODEX_FOLDER_TRUST.rule.regex)).resolves.toBe(true);
    expect(t.writes).toEqual([ENTER]);
    expect(tui.labels[tui.state.selected]).toBe('1. Trust and continue');
  });

  it.each(['\u203a', '>'])('codex 0.178, which names no folder: accepts for member and ordinary session with cursor %s', async cursor => {
    const screen = codex178FolderTrust.replace('\u203a', cursor);
    for (const session of [{}, { factoryId: undefined }]) {
      const t = setup(session, await fakeTui(screen, cursor, 0), 'codex');
      await expect(t.answer(CODEX_FOLDER_TRUST.rule.regex)).resolves.toBe(true);
      expect(t.writes).toEqual([ENTER]);
    }
  });

  it.each([['its command line works elsewhere', `codex -C "${elsewhere}"`], ['the CLI Helm started has quit', null]])(
    'codex: leaves the dialog to the user when %s', async (_why, command) => {
      const t = setup({ factoryId: undefined }, await codexTui(), 'codex', command);
      await expect(t.answer(CODEX_FOLDER_TRUST.rule.regex)).resolves.toBe(false);
      expect(t.writes).toEqual([]);
    });

  it('answers no choice screen that no rule names', async () => {
    const t = setup({}, await codexTui(), 'codex');
    await expect(t.answer('')).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it('copilot: presses Enter only after seeing "Yes" (this session only) selected', async () => {
    const tui = await copilotTui();
    const t = setup({}, tui, 'copilot');
    await expect(t.answer(COPILOT_FOLDER_TRUST.rule.regex)).resolves.toBe(true);
    expect(t.writes).toEqual([ENTER]);
  });

  it('copilot: with the cursor anywhere else it presses nothing', async () => {
    const tui = await copilotTui(1);
    const t = setup({}, tui, 'copilot');
    await expect(t.answer(COPILOT_FOLDER_TRUST.rule.regex)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it("goes by the CLI type's stored provider, not by which rule matched", async () => {
    const t = setup({}, null, 'codex');
    await expect(t.answer(CLAUDE_FOLDER_TRUST.rule.regex)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it.each([true, false])('ordinary session trusts only the displayed working directory (match %s)', async matches => {
    const t = setup({ factoryId: undefined, workingDir: matches ? projectDir : elsewhere }, await claudeTui(projectDir));
    await expect(t.answer()).resolves.toBe(matches);
    expect(t.writes).toEqual(matches ? [ARROW_DOWN, ENTER] : []);
    expect(t.events()).toEqual([]);
  });

  it.each([['another folder', () => claudeTui(elsewhere)], ['no folder', () => fakeTui(knownStartupPromptText.claudeFolderTrust, '\u276f', 0)]])(
    'leaves a factory member whose dialog shows %s to its user', async (_what, dialog) => {
      const t = setup({}, await dialog());
      await expect(t.answer()).resolves.toBe(false);
      expect(t.writes).toEqual([]);
      expect(t.events()).toEqual([]);
    });

  it("accepts a member's dialog that shows its main repository instead of the worktree", async () => {
    await expect(setup({}, await claudeTui(projectDir)).answer()).resolves.toBe(true);
  });

  it('without a provider: answers a dialog that shows the folder, never one that names none', async () => {
    const session = { factoryId: undefined };
    await expect(setup(session, await claudeTui(), null).answer()).resolves.toBe(true);
    const codex = setup(session, await codexTui(), null);
    await expect(codex.answer(CODEX_FOLDER_TRUST.rule.regex)).resolves.toBe(false);
    expect(codex.writes).toEqual([]);
  });

  describe('a folder path that wraps', () => {
    const long = join(root, 'a-long-folder-name-'.repeat(4), 'my repo here');
    mkdirSync(long, { recursive: true });
    const trusts = async (dir: string, shown: string, cols = 400) => {
      const t = setup({ factoryId: undefined, workingDir: dir }, await fakeTui(claudeDialog(shown), '\u276f', 0, { cols, rows: 40 }));
      const answered = await t.answer();
      expect(t.writes).toEqual(answered ? [ARROW_DOWN, ENTER] : []);
      return answered;
    };

    it('is the same folder when the terminal wraps it, at any width', async () => {
      for (let cols = 60; cols <= long.length + 2; cols += 7) expect(await trusts(long, long, cols), `${cols} columns`).toBe(true);
    });

    it.runIf(process.platform !== 'win32')('is the same folder when the wrap falls right before a slash', async () => {
      const slash = long.lastIndexOf('/');
      expect(await trusts(long, `${long.slice(0, slash)}\r\n ${long.slice(slash)}`)).toBe(true);
    });

    it.runIf(process.platform !== 'win32')('is not ours when a second path stands under ours', async () => {
      expect(await trusts(projectDir, `${projectDir}\r\n ${elsewhere}`)).toBe(false);
    });

    it('is the same folder when the CLI wraps it, inside a word or at a space', async () => {
      const cut = long.length - 20;
      expect(await trusts(long, `${long.slice(0, cut)}\r\n ${long.slice(cut)}`)).toBe(true);
      expect(await trusts(long, long.replace('my repo', 'my\r\n repo'))).toBe(true);
    });

    it.each([['at the edge', `${projectDir}\r\n -old`, '-old'], ['at a space', `${projectDir}\r\n old`, ' old']])(
      'is not ours when a longer path breaks right behind ours, %s', async (_how, shown, rest) => {
        const longer = `${projectDir}${rest}`;
        mkdirSync(longer);
        try {
          expect(await trusts(projectDir, shown)).toBe(false);
          expect(await trusts(longer, shown)).toBe(true);
        } finally { rmSync(longer, { recursive: true }); }
      });

    it('is not ours when the same rows also spell another folder', async () => {
      const [spaced, joined] = [join(root, 'a b'), join(root, 'ab')];
      for (const dir of [spaced, joined]) mkdirSync(dir);
      expect(await trusts(spaced, `${join(root, 'a')}\r\n b`)).toBe(false);
    });
  });

  it('ignores the launch line above the dialog', async () => {
    const tui = await fakeTui(`${worktree}>claude --session-id 1\r\n${claudeDialog(worktree)}`, '\u276f', 0, { cols: 400, rows: 40 });
    await expect(setup({ factoryId: undefined }, tui).answer()).resolves.toBe(true);
  });

  it('leaves an ordinary session with no visible folder path to its user', async () => {
    const tui = await fakeTui(knownStartupPromptText.claudeFolderTrust, '\u276f', 0);
    const t = setup({ factoryId: undefined }, tui);
    await expect(t.answer()).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it('leaves a factory member in an unrelated folder to its user', async () => {
    const t = setup({ workingDir: elsewhere }, null);
    await expect(t.answer()).resolves.toBe(false);
    expect(t.writes).toEqual([]);
    expect(t.events()).toEqual([]);
  });

  it('does not press again when the prompt outlives an answer', async () => {
    const t = setup({}, null);
    await expect(t.answer(CLAUDE_FOLDER_TRUST.rule.regex, true)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it.each([
    ['codex --model m', true], [`codex -C "${worktree}"`, true], ['codex --cd=.', true], ['codex -c model=x --add-dir Y:\\', true],
    [`codex -C ${elsewhere}`, false], ['codex --cd=..', false], ['codex -C..', false], ['codex -C', false],
    [`cmd /c "codex --cd ${elsewhere}"`, false], ['cmd /c "cd.. && codex"', false], ['cmd /c "codex --model m"', true],
    [`cd /d "${elsewhere}" && codex`, false], ['cd.. & codex', false],
  ])('judges whether "%s" stays in the folder', (command, stays) => {
    expect(launchStaysIn(command, worktree)).toBe(stays);
  });

  it('only answers a prompt whose keys it knows', async () => {
    const t = setup({}, null);
    await expect(t.answer(LEGACY_TRUST_FOLDER_PROMPT.regex)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });
});
