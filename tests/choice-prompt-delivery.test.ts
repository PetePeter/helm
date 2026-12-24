/**
 * A message and a session standing at a choice prompt in the middle of work: the real delivery,
 * verification, PtyManager and screen check over a scripted PTY. No write may reach an open prompt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ChoicePromptOpenError, SESSION_CHOICE_WAIT_MS, USER_CHOICE_WAIT_MS } from '../src/session/choice-prompt-hold.js';
import { promptSubmitSignal } from '../src/session/prompt-submit-signal.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { deliverPromptSequenceToSession } from '../src/session/sequence-delivery.js';
import { CliExitedError } from '../src/session/startup-prompt-gate.js';
import type { SessionInfo } from '../src/types/session.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jworking on it\r\n> ';
/** The CLI left: paste mode off, and the shell's own prompt on a cleared screen. */
const QUIT = '\x1b[?2004l\x1b[2J\x1b[HC:\\work>';

let nextId = 0;

function build(onWrite: (data: string, print: (data: string) => void) => void = () => {}) {
  // The delivery lock is process-wide: its own session per test keeps them apart.
  const session: SessionInfo = { id: `s${nextId++}`, name: 'One', cliType: 'copilot', processId: 1 };
  const writes: string[] = [];
  let print: (data: string) => void = () => {};
  const ptyManager = new PtyManager({ spawn: () => ({
    pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = cb; },
    write: (data: string) => { writes.push(data); onWrite(data, print); },
  }) as any });
  ptyManager.spawn({ sessionId: session.id, command: '' });
  print('\x1b[?2004h');
  print(COMPOSER);
  const shared = {
    sessionId: session.id,
    ptyManager,
    sessionManager: { getSession: () => session, updateSession: () => {} } as any,
    configLoader: { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r' }) } as any,
  };
  const outcome = (sent: Promise<unknown>) => sent.catch((error: unknown) => error);
  return {
    session, ptyManager, writes, print: (data: string) => print(data),
    send: (text: string, limitMs = USER_CHOICE_WAIT_MS) => outcome(deliverPromptSequenceToSession({
      ...shared, text, choicePrompt: { limitMs }, verifyDelivery: { delayMs: 0 },
    })),
    /** What session_send_input and a stop action do. */
    press: (text: string, kind: 'explicitKeys' | 'rawSequence') => outcome(deliverPromptSequenceToSession({
      ...shared, text, [kind]: true, impliedSubmit: false,
    })),
  };
}

/** A CLI that takes a submitted message. */
const answers = (data: string, print: (data: string) => void) => { if (data === '\r') setTimeout(() => print('ok'), 50); };
const textWrites = (writes: string[]) => writes.filter(data => data.includes('hello'));
const enters = (writes: string[]) => writes.filter(data => data === '\r');
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('a message to a session at a choice prompt', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('goes straight in at an idle composer', async () => {
    const { send, writes } = build(answers);
    const sent = send('hello');
    await later(1_000);
    expect(await sent).toMatchObject({ status: 'confirmed' });
    expect(writes).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
  });

  it('waits for the answer, then is delivered once', async () => {
    const { send, writes, print } = build(answers);
    print(PROMPT);
    const sent = send('hello');
    await later(5 * 60_000);
    expect(writes).toEqual([]);

    print(COMPOSER);
    await later(3_000);
    expect(await sent).toMatchObject({ status: 'confirmed' });
    expect(textWrites(writes)).toHaveLength(1);
    expect(enters(writes)).toHaveLength(1);
  });

  it('is given up at the limit, and the next one is not stuck behind it', async () => {
    const { send, writes, print } = build(answers);
    print(PROMPT);
    const sent = send('hello', SESSION_CHOICE_WAIT_MS);
    await later(SESSION_CHOICE_WAIT_MS + 1_000);
    expect(await sent).toMatchObject({ name: 'ChoicePromptOpenError', textWritten: false });
    expect(writes).toEqual([]);

    print(COMPOSER);
    const next = send('hello again');
    await later(3_000);
    expect(await next).toMatchObject({ status: 'confirmed' });
  });

  it('holds its Enter when the prompt opens after the text, and says the text is there at the limit', async () => {
    const { send, writes } = build((data, print) => { if (data.includes('hello')) print(PROMPT); });
    const sent = send('hello', SESSION_CHOICE_WAIT_MS);
    await later(SESSION_CHOICE_WAIT_MS + 2_000);
    const error = await sent;
    expect(error).toBeInstanceOf(ChoicePromptOpenError);
    expect(error).toMatchObject({ textWritten: true });
    expect(enters(writes)).toEqual([]);
  });

  it('gets no retry Enter while a prompt is open', async () => {
    const { send, writes, session } = build((data, print) => { if (data === '\r') print(PROMPT); });
    // A session with submit hooks: output alone does not confirm, so recovery would press Enter.
    promptSubmitSignal.observe(session.id);
    await later(10);
    const sent = send('hello');
    await later(10_000);
    expect(await sent).toMatchObject({ status: 'suspected_stuck', retryCount: 0 });
    expect(enters(writes)).toHaveLength(1);
  });

  it.each([['before the text', 0], ['before the Enter', 1]])('is dropped, never typed into the shell, when the CLI quits while it waits %s', async (_when, written) => {
    const { send, writes, print } = build((data, show) => { if (data.includes('hello')) show(PROMPT); });
    if (!written) print(PROMPT);
    const sent = send('hello');
    await later(3_000);
    print(QUIT);
    await later(5_000);
    expect(await sent).toBeInstanceOf(CliExitedError);
    expect(textWrites(writes)).toHaveLength(written);
    expect(enters(writes)).toEqual([]);
  });

  it('drops a second message queued behind the first when the CLI quits, until a CLI is up again', async () => {
    const { send, writes, print } = build(answers);
    print(PROMPT);
    const sent = [send('hello one'), send('hello two')];
    await later(3_000);
    print(QUIT);
    await later(10_000);
    for (const outcome of await Promise.all(sent)) expect(outcome).toBeInstanceOf(CliExitedError);
    expect(writes).toEqual([]);

    print('\x1b[?2004h' + COMPOSER);
    const next = send('hello again');
    await later(3_000);
    expect(await next).toMatchObject({ status: 'confirmed' });
  });

  it('gets no retry once the CLI is gone, and is not reported as dropped', async () => {
    const { send, writes, session, print } = build((data, show) => { if (data === '\r') show(QUIT); });
    promptSubmitSignal.observe(session.id);
    await later(10);
    const sent = send('hello');
    await later(20_000);
    expect(await sent).toMatchObject({ status: 'suspected_stuck', retryCount: 0 });
    expect(enters(writes)).toHaveLength(1);
    print(COMPOSER);
  });

  it('holds its Enter when the next prompt opens while paste mode is briefly off', async () => {
    const { send, writes, print } = build((data, show) => { if (data.includes('hello')) show(PROMPT); else answers(data, show); });
    const sent = send('hello');
    await later(3_000);
    print('\x1b[?2004l' + COMPOSER);
    await later(1_000);
    print('\x1b[?2004h' + PROMPT);
    await later(60_000);
    expect(enters(writes)).toEqual([]);
    print(COMPOSER);
    await later(1_000);
    expect(enters(writes)).toHaveLength(1);
    await later(60_000);
    await sent;
  });

  it('keeps waiting when one prompt follows another', async () => {
    const { send, writes, print } = build();
    print(PROMPT);
    const sent = send('hello');
    await later(1_100);
    print('\x1b[H\x1b[2J');
    await later(200);
    print(PROMPT);
    await later(5_000);
    expect(writes).toEqual([]);
    print(COMPOSER);
    await later(5_000);
    await sent;
    expect(textWrites(writes).length).toBeGreaterThan(0);
  });

  it.each([['1', 'explicitKeys'], ['{Down}', 'explicitKeys'], ['{Esc}', 'rawSequence']] as const)('lets %s (%s) reach the prompt past the waiting message', async (keys, kind) => {
    const { send, press, writes, print } = build();
    print(PROMPT);
    const sent = send('hello', SESSION_CHOICE_WAIT_MS);
    await later(1_000);
    await Promise.all([press(keys, kind), later(1_000)]);
    expect(writes).toHaveLength(1);
    expect(textWrites(writes)).toEqual([]);
    await later(SESSION_CHOICE_WAIT_MS);
    await sent;
  });
});
