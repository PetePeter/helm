/**
 * A message that waits at the permission prompt of a real process in a real PTY: Helm asks the operating system
 * whether that process is still there before it types. The mock CLI stands in for Copilot.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isWaitingAtChoicePrompt } from '../../src/session/choice-prompt-hold.js';
import { findOpenPrompt } from '../../src/session/open-prompt.js';
import { listProcessParents, ParentProbe } from '../../src/session/process-parents.js';
import { PtyManager } from '../../src/session/pty-manager.js';
import { deliverPromptSequenceToSession } from '../../src/session/sequence-delivery.js';
import { CliExitedError } from '../../src/session/startup-prompt-gate.js';
// @ts-expect-error plain ESM script, no types
import { MOCK_CLI_SCRIPT } from '../../tools/mock-cli/cli-types.mjs';

const WAIT = { timeout: 20_000, interval: 100 };
// Real processes on a busy machine: a test must outlast its own waits.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

const ID = 'killed-cli';
let root: string;
let ptyManager: PtyManager;
let killed: boolean;

const log = (): Array<Record<string, unknown>> => {
  const file = join(root, 'home', 'logs', `${ID}.jsonl`);
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
};
const screen = () => ptyManager.getTerminalViewport(ID);
const logged = (kind: string) => log().some(line => line.kind === kind);
/** Once only, and only while the mock is known to run: Windows gives the pid of a dead process to a new one. */
const killMock = () => {
  killed = true;
  process.kill(log().find(line => line.kind === 'start')!.pid as number);
};

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-killed-cli-')));
  mkdirSync(join(root, 'home'));
  mkdirSync(join(root, 'work'));
  killed = false;
  // A snapshot can take over the usual 5 s on a busy machine, which is not what these tests are about.
  ptyManager = new PtyManager(undefined, new ParentProbe(() => listProcessParents(30_000)));
});

afterEach(async () => {
  // Nothing is ended by its pid here, nor by kill() of node-pty, which can do that 5 s later (see mock-cli.test.ts):
  // the mock and then the shell are told to leave.
  if (logged('start') && !killed) {
    ptyManager.write(ID, '\x1b');
    await vi.waitFor(async () => expect(findOpenPrompt(await screen())).toBeNull(), WAIT);
    ptyManager.write(ID, '/exit\r');
    await vi.waitFor(() => expect(logged('exit')).toBe(true), WAIT);
  }
  const exited = new Promise(done => { ptyManager.once('exit', done); });
  ptyManager.write(ID, '\x1b\r');
  ptyManager.write(ID, 'exit\r');
  await exited;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A session at the mock's permission prompt, with a message waiting there. */
async function waitingMessage() {
  ptyManager.spawn({
    sessionId: ID, command: '', cwd: join(root, 'work'), cols: 200, rows: 30,
    rawCommand: `"${process.execPath}" "${MOCK_CLI_SCRIPT}" --as=copilot --trust-screen=none --no-hooks`,
    env: { MOCK_CLI_HOME: join(root, 'home'), HELM_SESSION_ID: ID, HELM_HOOK_URL: '', HELM_MCP_TOKEN: '' },
  });
  await vi.waitFor(() => expect(logged('ready')).toBe(true), WAIT);
  ptyManager.write(ID, 'mock:permission\r');
  await vi.waitFor(async () => expect(findOpenPrompt(await screen())).not.toBeNull(), WAIT);
  const session = { id: ID, name: 'One', cliType: 'copilot', processId: 1 };
  const sent = deliverPromptSequenceToSession({
    sessionId: ID, text: 'hello', ptyManager,
    sessionManager: { getSession: () => session, updateSession: () => {} } as any,
    configLoader: { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r' }) } as any,
  }).catch((error: unknown) => error);
  await vi.waitFor(() => expect(isWaitingAtChoicePrompt(ID)).toBe(true), WAIT);
  return sent;
}

it('types nothing into the shell when the CLI is killed', async () => {
  const sent = waitingMessage();
  await vi.waitFor(() => expect(isWaitingAtChoicePrompt(ID)).toBe(true), { ...WAIT, timeout: 60_000 });
  const write = vi.spyOn(ptyManager, 'write');
  killMock();
  expect(await sent).toBeInstanceOf(CliExitedError);
  expect(ptyManager.hasCliLeftShell(ID)).toBe(false); // paste mode alone would have let the message through
  expect(write).not.toHaveBeenCalled();
  expect((await screen()).join('\n')).not.toContain('hello');
  write.mockRestore();
});

it('delivers the message once when the prompt is answered', async () => {
  const sent = waitingMessage();
  await vi.waitFor(() => expect(isWaitingAtChoicePrompt(ID)).toBe(true), { ...WAIT, timeout: 60_000 });
  ptyManager.write(ID, '\r');
  expect(await sent).toBeUndefined();
  await vi.waitFor(() => expect(log().filter(line => line.kind === 'submit' && line.text === 'hello')).toHaveLength(1), WAIT);
});
