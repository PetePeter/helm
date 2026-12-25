/** The waiting mark over a real process in a real PTY: the mock CLI asks for permission and is answered by key. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChoicePromptWatcher } from '../../src/session/choice-prompt-watcher.js';
import { SessionManager } from '../../src/session/manager.js';
import { PtyManager } from '../../src/session/pty-manager.js';
// @ts-expect-error plain ESM script, no types
import { MOCK_CLI_SCRIPT } from '../../tools/mock-cli/cli-types.mjs';

const WAIT = { timeout: 20_000, interval: 50 };
vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

const ID = 'choice-mark';
let root: string;
let ptyManager: PtyManager;
let sessions: SessionManager;
let watcher: ChoicePromptWatcher;
let marks: Array<string | undefined>;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-choice-mark-')));
  mkdirSync(join(root, 'home'));
  mkdirSync(join(root, 'work'));
  ptyManager = new PtyManager();
  sessions = new SessionManager();
  sessions.addSession({ id: ID, name: 'One', cliType: 'copilot', processId: 1 });
  marks = [];
  sessions.on('session:updated', event => { if (event.blockedOn !== marks.at(-1)) marks.push(event.blockedOn); });
  watcher = new ChoicePromptWatcher({
    sessions,
    readScreen: id => ptyManager.getTerminalViewport(id),
    hasCliExited: id => ptyManager.hasCliLeftShell(id),
  });
  ptyManager.on('data', (id: string) => watcher.processOutput(id));
});

afterEach(async () => {
  // The mock and then the shell are told to leave, never ended by pid (see killed-cli-delivery.test.ts).
  const exited = new Promise(done => { ptyManager.once('exit', done); });
  ptyManager.write(ID, '/exit\r');
  await vi.waitFor(() => expect(ptyManager.hasCliLeftShell(ID)).toBe(true), WAIT);
  ptyManager.write(ID, 'exit\r');
  await exited;
  watcher.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const shows = (text: string) => vi.waitFor(async () => {
  expect((await ptyManager.getTerminalViewport(ID)).join('\n')).toContain(text);
}, WAIT);

it('marks the session while the permission prompt is open, and not after the answer', async () => {
  ptyManager.spawn({
    sessionId: ID, command: '', cwd: join(root, 'work'), cols: 200, rows: 30,
    rawCommand: `"${process.execPath}" "${MOCK_CLI_SCRIPT}" --as=copilot --trust-screen=none --no-hooks`,
    env: { MOCK_CLI_HOME: join(root, 'home'), HELM_SESSION_ID: ID, HELM_HOOK_URL: '', HELM_MCP_TOKEN: '' },
  });
  await shows('copilot main screen');
  ptyManager.write(ID, 'mock:permission\r');
  await vi.waitFor(() => expect(marks).toEqual(['choice-prompt']), WAIT);
  ptyManager.write(ID, '\r');
  await vi.waitFor(() => expect(marks).toEqual(['choice-prompt', undefined]), WAIT);
});
