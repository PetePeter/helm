/**
 * Who waits how long at a choice prompt opened in the middle of work, and what each sender hears: the
 * real delivery service, delivery, PtyManager and screen check over a scripted PTY.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { EventEmitter } from 'node:events';
import { ScheduledTaskManager } from '../src/session/scheduled-task-manager.js';
import { HelmSessionDeliveryService } from '../src/mcp/services/helm-session-delivery-service.js';
import { SESSION_CHOICE_WAIT_MS, USER_CHOICE_WAIT_MS } from '../src/session/choice-prompt-hold.js';
import { PtyManager } from '../src/session/pty-manager.js';
import type { SessionInfo } from '../src/types/session.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jworking on it\r\n> ';
const QUIT = '\x1b[?2004l\x1b[2J\x1b[HC:\\work>';
const PHONE = { senderSessionId: 'mobile:device', senderSessionName: 'Phone' };
const WORKER = { senderSessionId: 'worker', senderSessionName: 'Worker' };

let nextId = 0;

function build(entry: Record<string, unknown> = {}) {
  const session: SessionInfo = { id: `m${nextId++}`, name: 'One', cliType: 'copilot', processId: 1 };
  const writes: string[] = [];
  let print: (data: string) => void = () => {};
  const ptyManager = new PtyManager({ spawn: () => ({
    pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = cb; },
    write: (data: string) => { writes.push(data); if (data === '\r') setTimeout(() => print('ok'), 50); },
  }) as any });
  ptyManager.spawn({ sessionId: session.id, command: '' });
  print('\x1b[?2004h');
  print(COMPOSER);
  const service = new HelmSessionDeliveryService(
    { getAllSessions: () => [session], getSession: (id: string) => id === session.id ? session : null, updateSession: () => {} } as any,
    ptyManager,
    { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r', ...entry }) } as any,
  );
  const chat: string[] = [];
  const scheduled: Array<{ outcome: string; error?: string }> = [];
  /** A timer that types into the session, due now. */
  const schedule = () => {
    const sessions = Object.assign(new EventEmitter(), { getSession: () => session, updateSession: () => {} });
    const scheduler = new ScheduledTaskManager(sessions as any, ptyManager, Object.assign(new EventEmitter(), { getItem: () => null }) as any, {
      getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r' }), resolveCliType: (id: string) => ({ id, config: {} }),
    } as any, { append: (run: any) => { scheduled.push(run); } } as any, {}, join(tmpdir(), `helm-no-such-tasks-${session.id}.json`));
    const task = scheduler.createTask({
      title: 'Check', planIds: [], initialPrompt: 'timer text', cliType: 'copilot', dirPath: 'C:/work',
      scheduledTime: new Date(Date.now() + 1_000), scheduleKind: 'interval', intervalMs: 3_600_000, mode: 'direct', targetSessionId: session.id,
    });
    return { scheduler, task };
  };
  service.setChatLine(async (_id, text) => { chat.push(text); });
  /** The outcome so far: undefined while the sender still waits. */
  const track = (sent: Promise<unknown>) => {
    const seen: { outcome?: any } = {};
    sent.then(value => { seen.outcome = value; }, error => { seen.outcome = error; });
    return seen;
  };
  return {
    service, writes, chat, scheduled, schedule, track, sessionId: session.id, print: (data: string) => print(data),
    desktop: (text: string) => track(service.sendDesktopChatTextToSession(session.id, text)),
    from: (sender: object, text: string) => track(service.sendTextToSession(session.id, text, sender)),
    press: (keys: string) => track(service.sendInputToSession(session.id, keys, { ...WORKER, verify: false })),
    /** A handover is pending until `release`. */
    holdForHandover: () => {
      let settle = () => {};
      let pending = true;
      const settled = new Promise<void>(resolve => { settle = resolve; });
      service.setHandoverDelivery({ arm: () => {}, isPending: () => pending, whenSettled: () => settled, runWhenIdle: () => {} });
      return () => { pending = false; settle(); };
    },
    typed: (text: string) => writes.filter(data => data.includes(text)).length,
  };
}

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('messages to a session at a choice prompt, by sender', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('desktop chat stays open until the prompt is answered, then is delivered once', async () => {
    const { desktop, writes, typed, print, chat } = build();
    print(PROMPT);
    const sent = desktop('hello');
    await later(5 * 60_000);
    expect(sent.outcome).toBeUndefined();
    expect(writes).toEqual([]);
    print(COMPOSER);
    await later(5_000);
    expect(sent.outcome).toMatchObject({ ok: true, deliveryStatus: 'confirmed' });
    expect(typed('hello')).toBe(1);
    expect(chat).toEqual([]);
  });

  it('desktop chat given up at the limit leaves its full text in the chat', async () => {
    const { desktop, writes, print, chat } = build();
    print(PROMPT);
    const sent = desktop('hello\nsecond line');
    await later(USER_CHOICE_WAIT_MS + 1_000);
    expect(sent.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    expect(writes).toEqual([]);
    expect(chat).toHaveLength(1);
    expect(chat[0]).toContain('hello\nsecond line');
  });

  it('a phone is answered after 10 s while its message waits on, and hears in the chat when the CLI quits', async () => {
    const { from, writes, print, chat } = build();
    print(PROMPT);
    const sent = from(PHONE, 'hello');
    await later(9_000);
    expect(sent.outcome).toBeUndefined();
    await later(2_000);
    expect(sent.outcome).toMatchObject({ ok: true, verified: false, deliveryStatus: 'held-for-prompt' });
    print(QUIT);
    await later(5_000);
    expect(writes).toEqual([]);
    expect(chat).toHaveLength(1);
    expect(chat[0]).toContain('hello');
  });

  it('a session is refused after 10 s, also behind a user message that waits on', async () => {
    const { desktop, from, typed, print, chat } = build();
    print(PROMPT);
    const user = desktop('from the user');
    await later(1_000);
    const session = from(WORKER, 'from a session');
    await later(SESSION_CHOICE_WAIT_MS + 1_000);
    expect(session.outcome).toMatchObject({ name: 'ChoicePromptOpenError', textWritten: false });
    expect(user.outcome).toBeUndefined();
    print(COMPOSER);
    await later(10_000);
    expect(user.outcome).toMatchObject({ deliveryStatus: 'confirmed' });
    expect(typed('from a session')).toBe(0);
    expect(chat).toEqual([]);
  });

  it("Helm's own notice answers its caller at once and is delivered later", async () => {
    const { from, typed, print } = build();
    print(PROMPT);
    const sent = from({ ...WORKER, notice: true }, 'a notice');
    await later(1_000);
    expect(sent.outcome).toMatchObject({ deliveryStatus: 'held-for-prompt' });
    await later(5 * 60_000);
    print(COMPOSER);
    await later(5_000);
    expect(typed('a notice')).toBe(1);
  });

  it('a session message released from a handover queue waits long, and the key that answers the prompt passes it', async () => {
    const { from, press, writes, typed, print, holdForHandover } = build();
    const release = holdForHandover();
    const sent = from(WORKER, 'hello');
    await later(500);
    expect(sent.outcome).toMatchObject({ deliveryStatus: 'held-for-handover' });
    print(PROMPT);
    release();
    await later(5 * 60_000);
    expect(writes).toEqual([]);
    const key = press('{Down}');
    await later(1_000);
    expect(key.outcome).toMatchObject({ ok: true, deliveryStatus: 'unverified' });
    expect(writes).toHaveLength(1);
    expect(typed('hello')).toBe(0);
    print(COMPOSER);
    await later(5_000);
    expect(typed('hello')).toBe(1);
  });

  it('keeps every phone message in the chat, once, when the CLI quits while the first of a handover queue waits', async () => {
    const { from, writes, print, chat, holdForHandover } = build();
    const release = holdForHandover();
    const sent = [from(PHONE, 'first words'), from(PHONE, 'second words')];
    await later(500);
    for (const { outcome } of sent) expect(outcome).toMatchObject({ deliveryStatus: 'held-for-handover' });
    print(PROMPT);
    release();
    await later(3_000);
    print(QUIT);
    await later(10_000);
    expect(writes).toEqual([]);
    expect(chat.map(line => /(first|second) words/.exec(line)?.[1])).toEqual(['first', 'second']);
  });

  it('does not take a list in the answer of an API tool for a prompt', async () => {
    const { desktop, typed, print } = build({ api: { baseUrl: 'http://x', model: 'm' } });
    print(PROMPT);
    desktop('hello');
    await later(3_000);
    expect(typed('hello')).toBe(1);
  });
});

describe('what Helm types by itself at a choice prompt', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('a repeating timer is recorded as failed with the reason, and stays scheduled', async () => {
    const { schedule, scheduled, writes, print } = build();
    print(PROMPT);
    const { scheduler, task } = schedule();
    await later(USER_CHOICE_WAIT_MS);
    expect(scheduled).toEqual([]);
    await later(3_000);
    expect(writes).toEqual([]);
    expect(scheduled).toMatchObject([{ outcome: 'failed', error: expect.stringContaining('waiting for a choice') }]);
    expect(scheduler.getTask(task.id)).toMatchObject({ status: 'pending' });
    scheduler.stop();
  });

  it.each(['clear', 'reminder'] as const)('a %s is refused after 10 s, as its caller waits for it', async (kind) => {
    const { service, sessionId, track, writes, print } = build();
    print(PROMPT);
    const sent = track(kind === 'clear' ? service.clearSession(sessionId, {}) : service.sendSystemReminder(sessionId, 'one line'));
    await later(SESSION_CHOICE_WAIT_MS - 1_000);
    expect(sent.outcome).toBeUndefined();
    await later(2_000);
    expect(sent.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    expect(writes).toEqual([]);
  });
});
