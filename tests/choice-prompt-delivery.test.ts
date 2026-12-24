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
import { ParentProbe } from '../src/session/process-parents.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { deliverPromptSequenceToSession } from '../src/session/sequence-delivery.js';
import { CliExitedError } from '../src/session/startup-prompt-gate.js';
import type { SessionInfo } from '../src/types/session.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jworking on it\r\n> ';
/** The CLI left: paste mode off, and the shell's own prompt on a cleared screen. */
const QUIT = '\x1b[?2004l\x1b[2J\x1b[HC:\\work>';
/** The CLI was killed: it said nothing, so paste mode still looks on, and the shell's prompt follows the dead dialog. */
const KILLED = '\r\n\r\nC:\\work>';
const SHELL_PID = 7;

let nextId = 0;

function build(onWrite: (data: string, print: (data: string) => void) => void = () => {}, os?: { command: string; parents: () => Promise<Set<number>> }) {
  // The delivery lock is process-wide: its own session per test keeps them apart.
  const session: SessionInfo = { id: `s${nextId++}`, name: 'One', cliType: 'copilot', processId: 1 };
  const writes: string[] = [];
  let print: (data: string) => void = () => {};
  const ptyManager = new PtyManager({ spawn: () => ({
    pid: SHELL_PID, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = cb; },
    write: (data: string) => { writes.push(data); onWrite(data, print); },
  }) as any }, os && new ParentProbe(os.parents, 0));
  ptyManager.spawn({ sessionId: session.id, command: os?.command ?? '' });
  writes.length = 0;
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
    /** What a caller gets that says nothing about prompts. */
    auto: (text: string, extra: object = {}) => outcome(deliverPromptSequenceToSession({ ...shared, text, ...extra })),
    /** What session_send_input and a stop action do. */
    press: (text: string, kind: 'explicitKeys' | 'stopAction') => outcome(deliverPromptSequenceToSession({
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

  it.each([['1', 'explicitKeys'], ['{Down}', 'explicitKeys'], ['{Esc}', 'stopAction']] as const)('lets %s (%s) reach the prompt past the waiting message', async (keys, kind) => {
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

describe('a CLI that is killed, which sends no paste-off code, while a message waits', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A process snapshot takes a while, as the real one does. */
  const snapshot = (pids: () => number[], ms = 1_500) => vi.fn(() =>
    new Promise<Set<number>>(resolve => { setTimeout(() => resolve(new Set(pids())), ms); }));
  const OTHER_PID = 99;

  it.each([['before the text', 0], ['before the Enter', 1]])('nothing more is typed when it waits %s', async (_when, written) => {
    const { send, writes, print } = build((data, show) => { if (data.includes('hello')) show(PROMPT); },
      { command: 'copilot', parents: snapshot(() => [OTHER_PID]) });
    if (!written) print(PROMPT);
    const sent = send('hello');
    await later(3_000);
    print(KILLED);
    await later(10_000);
    expect(await sent).toBeInstanceOf(CliExitedError);
    expect(textWrites(writes)).toHaveLength(written);
    expect(enters(writes)).toEqual([]);
  });

  it('nothing is typed when the first snapshot fails and the second shows the bare shell', async () => {
    const answersOfSystem = [[], [OTHER_PID]];
    const parents = snapshot(() => answersOfSystem.shift()!);
    const { send, writes, print } = build(answers, { command: 'copilot', parents });
    print(PROMPT);
    const sent = send('hello');
    await later(1_000);
    print(KILLED);
    await later(10_000);
    expect(await sent).toBeInstanceOf(CliExitedError);
    expect(parents).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([]);
  });

  it('drops what is queued behind it too, until a CLI is up again', async () => {
    let running = [OTHER_PID];
    const { send, writes, print } = build(answers, { command: 'copilot', parents: snapshot(() => running) });
    print(PROMPT);
    const sent = [send('hello one'), send('hello two')];
    await later(3_000);
    print(KILLED);
    await later(10_000);
    for (const outcome of await Promise.all(sent)) expect(outcome).toBeInstanceOf(CliExitedError);
    const afterwards = send('hello three');
    await later(10_000);
    expect(await afterwards).toBeInstanceOf(CliExitedError);
    expect(writes).toEqual([]);

    running = [OTHER_PID, SHELL_PID];
    print(COMPOSER);
    const next = send('hello again');
    await later(5_000);
    expect(await next).toMatchObject({ status: 'confirmed' });
    expect(textWrites(writes)).toHaveLength(1);
  });

  it.each([
    ['the CLI still runs', 'copilot', [OTHER_PID, SHELL_PID]],
    ['both snapshots failed', 'copilot', []],
    ['the session is a plain shell', 'cmd', [OTHER_PID]],
  ])('the message is delivered once when %s', async (_case, command, pids) => {
    // Slower than the time left: the snapshot must not use up the wait of a prompt that was answered in time.
    const { send, writes, print } = build(answers, { command, parents: snapshot(() => pids, 4_000) });
    print(PROMPT);
    const sent = send('hello', SESSION_CHOICE_WAIT_MS);
    await later(SESSION_CHOICE_WAIT_MS - 1_500);
    expect(writes).toEqual([]);
    print(COMPOSER);
    await later(10_000);
    expect(await sent).toMatchObject({ status: 'confirmed' });
    expect(writes).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
  });

  it('keeps holding when the next prompt opens during the snapshot', async () => {
    const { send, writes, print } = build(answers, { command: 'copilot', parents: snapshot(() => [SHELL_PID]) });
    print(PROMPT);
    const sent = send('hello');
    await later(1_000);
    print(COMPOSER);
    await later(1_000);
    print(PROMPT);
    await later(60_000);
    expect(writes).toEqual([]);
    print(COMPOSER);
    await later(10_000);
    expect(await sent).toMatchObject({ status: 'confirmed' });
    expect(textWrites(writes)).toHaveLength(1);
  });

  it('holds the Enter when the next prompt opens during a quick snapshot', async () => {
    let onAsked = () => {};
    const parents = vi.fn(() => { onAsked(); return new Promise<Set<number>>(resolve => { setTimeout(() => resolve(new Set([SHELL_PID])), 100); }); });
    const { send, writes, print } = build((data, show) => { if (data.includes('hello')) show(PROMPT); else answers(data, show); },
      { command: 'copilot', parents });
    const sent = send('hello');
    await later(1_000);
    onAsked = () => { onAsked = () => {}; setTimeout(() => print(PROMPT), 50); };
    print(COMPOSER);
    await later(60_000);
    expect(parents).toHaveBeenCalledTimes(1);
    expect(enters(writes)).toEqual([]);
    print(COMPOSER);
    await later(10_000);
    expect(await sent).toMatchObject({ status: 'confirmed' });
    expect(enters(writes)).toHaveLength(1);
  });

  it('asks the system nothing for a message that did not wait', async () => {
    const parents = snapshot(() => [SHELL_PID]);
    const { send } = build(answers, { command: 'copilot', parents });
    const sent = send('hello');
    await later(1_000);
    expect(await sent).toMatchObject({ status: 'confirmed' });
    expect(parents).not.toHaveBeenCalled();
  });
});

describe('automatic text whose caller says nothing about prompts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the answer, then is delivered once', async () => {
    const { auto, writes, print } = build();
    print(PROMPT);
    const sent = auto('hello');
    await later(9 * 60_000);
    expect(writes).toEqual([]);
    print(COMPOSER);
    await later(3_000);
    await sent;
    expect(writes).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
  });

  it('is given up after 10 minutes, with the reason', async () => {
    const { auto, writes, print } = build();
    print(PROMPT);
    const sent = auto('hello');
    await later(USER_CHOICE_WAIT_MS + 1_000);
    expect(await sent).toBeInstanceOf(ChoicePromptOpenError);
    expect(writes).toEqual([]);
  });

  it('holds the rest of a sequence when a prompt opens between two items', async () => {
    const { auto, writes, print } = build((data, show) => { if (data.includes('hello')) show(PROMPT); });
    const sent = auto('hello{Enter}{Wait 1000}{Down}second');
    await later(60_000);
    expect(writes).toEqual(['\x1b[200~hello\x1b[201~']);
    print(COMPOSER);
    await later(1_100);
    print(PROMPT);
    await later(60_000);
    expect(writes).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
    print(COMPOSER);
    await later(5_000);
    await sent;
    expect(writes.slice(2)).toEqual(['\x1b[B', '\x1b[200~second\x1b[201~']);
  });

  it('holds a stop action that types text, which would not stop but answer', async () => {
    const { auto, writes, print } = build();
    print(PROMPT);
    const sent = auto('/stop', { stopAction: true, choicePrompt: { limitMs: SESSION_CHOICE_WAIT_MS } });
    await later(SESSION_CHOICE_WAIT_MS + 1_000);
    expect(await sent).toBeInstanceOf(ChoicePromptOpenError);
    expect(writes).toEqual([]);
  });

  it('adds no Enter to a stop action of keys only, which a prompt left open would take as its answer', async () => {
    const { auto, writes, print } = build();
    print(PROMPT);
    const sent = auto('{Esc}', { stopAction: true, impliedSubmit: true });
    await later(1_000);
    await sent;
    expect(writes).toEqual(['\x1b']);
  });

  it('adds no Enter to explicit keys at a prompt, nor at one that opens in the pause before that Enter', async () => {
    const pressed = async (screen: string, during = screen) => {
      const { auto, writes, print } = build();
      print(screen);
      const sent = auto('{Down}', { explicitKeys: true, impliedSubmit: true });
      await later(200);
      print(during);
      await later(1_000);
      await sent;
      return writes;
    };
    expect(await pressed(PROMPT)).toEqual(['\x1b[B']);
    expect(await pressed(COMPOSER, PROMPT)).toEqual(['\x1b[B']);
    expect(await pressed(COMPOSER)).toEqual(['\x1b[B', '\r']);
  });

  it.each(['explicitKeys', 'directTerminal'])('a busy Codex gets no second Enter from Helm around a prompt (%s)', async (kind) => {
    /** `afterEnter`: what the screen shows from 100 ms after the written Enter on. */
    const pressed = async (sequence: string, screen: string, afterEnter: string) => {
      const { auto, session, writes, print } = build((data, show) => {
        if (data !== '\r') return;
        show(COMPOSER);
        setTimeout(() => show(afterEnter), 100);
      });
      session.activityLevel = 'active';
      print(screen);
      const sent = auto(sequence, {
        [kind]: true, impliedSubmit: false, origin: kind === 'directTerminal' ? 'user' : 'system',
        configLoader: { getCliTypeEntry: () => ({ provider: 'codex', submitSuffix: '\\r' }) },
      });
      await later(2_000);
      await sent;
      return enters(writes).length;
    };
    expect(await pressed('{Down}{Enter}', PROMPT, PROMPT)).toBe(1);
    expect(await pressed('{Down}{Enter}', PROMPT, COMPOSER)).toBe(1);
    expect(await pressed('hello{Enter}', COMPOSER, PROMPT)).toBe(1);
    // Nothing asked: the Enter a busy Codex may have swallowed is still pressed again.
    expect(await pressed('{Down}{Enter}', COMPOSER, COMPOSER)).toBe(2);
  });

  it("is refused at once by its caller's own check, and that check runs again after a wait", async () => {
    const { auto, writes, print } = build();
    print(PROMPT);
    let reason: string | null = 'at a prompt';
    const guard = { check: async () => { if (reason) throw new Error(reason); }, onTextWritten: () => {} };
    const refused = auto('hello', { guard });
    await later(1_000);
    expect(await refused).toMatchObject({ message: 'at a prompt' });

    reason = null;
    const sent = auto('hello', { guard });
    await later(1_000);
    reason = 'no longer wanted';
    print(COMPOSER);
    await later(1_000);
    expect(await sent).toMatchObject({ message: 'no longer wanted' });
    expect(writes).toEqual([]);
  });

  it('with no time to wait gives up at once, also behind a message that waits', async () => {
    const { auto, send, writes, print } = build(answers);
    const ping = () => auto('ping', { choicePrompt: { limitMs: 0 } });
    print(PROMPT);
    const alone = ping();
    await later(1_000);
    expect(await alone).toBeInstanceOf(ChoicePromptOpenError);
    const message = send('hello');
    await later(1_000);
    const queued = ping();
    await later(1_000);
    expect(await queued).toBeInstanceOf(ChoicePromptOpenError);
    print(COMPOSER);
    await later(10_000);
    await message;
    expect(writes).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
  });
});
