/**
 * Who waits how long at a choice prompt opened in the middle of work, and what each sender hears: the
 * real delivery service, delivery, PtyManager and screen check over a scripted PTY.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ipc = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: any[]) => any) => { ipc.set(channel, handler); } } }));

import { EventEmitter } from 'node:events';
import { ScheduledTaskManager } from '../src/session/scheduled-task-manager.js';
import { setupPtyHandlers } from '../src/electron/ipc/pty-handlers.js';
import { createAdminHandoverDelivery } from '../src/electron/ipc/profile-runtime-routing.js';
import { HelmSessionDeliveryService } from '../src/mcp/services/helm-session-delivery-service.js';
import { CHOICE_POLL_MS, SESSION_CHOICE_WAIT_MS, USER_CHOICE_WAIT_MS } from '../src/session/choice-prompt-hold.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { StateDetector } from '../src/session/state-detector.js';
import { routeStartupPrompt } from '../src/session/startup-prompt-routing.js';
import type { SessionInfo } from '../src/types/session.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jworking on it\r\n> ';
const QUIT = '\x1b[?2004l\x1b[2J\x1b[HC:\\work>';
const LOCKED = 'Session is compacting behind a handover';
const PHONE = { senderSessionId: 'mobile:device', senderSessionName: 'Phone' };
const WORKER = { senderSessionId: 'worker', senderSessionName: 'Worker' };

let nextId = 0;

function build(entry: Record<string, unknown> = {}) {
  const session: SessionInfo = { id: `m${nextId++}`, name: 'One', cliType: 'copilot', processId: 1 };
  const sessions = [session];
  const writes: string[] = [];
  let print: (data: string) => void = () => {};
  let onWrite: (data: string) => void = () => {};
  const ptyManager = new PtyManager({ spawn: () => { let own = print; return {
    pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = own = cb; },
    write: (data: string) => { writes.push(data); onWrite(data); if (data === '\r') setTimeout(() => own('ok'), 50); },
  } as any; } });
  ptyManager.spawn({ sessionId: session.id, command: '' });
  print('\x1b[?2004h');
  print(COMPOSER);
  const sessionManager = Object.assign(new EventEmitter(), {
    getAllSessions: () => sessions, hasSession: (id: string) => sessions.some(one => one.id === id), getSession: (id: string) => sessions.find(one => one.id === id) ?? null,
    updateSession: (_id: string, patch: object) => Object.assign(session, patch),
    setSessionFrozen: (_id: string, frozen: boolean) => { session.frozen = frozen; },
  });
  const configLoader = { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r', ...entry }), getCliTypeLabel: (id: string) => id };
  const service = new HelmSessionDeliveryService(sessionManager as any, ptyManager, configLoader as any);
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
    service, session, writes, chat, scheduled, schedule, track, sessionId: session.id, print: (data: string) => print(data),
    desktop: (text: string) => track(service.sendDesktopChatTextToSession(session.id, text)),
    from: (sender: object, text: string) => track(service.sendTextToSession(session.id, text, sender)),
    press: (keys: string) => track(service.sendInputToSession(session.id, keys, { ...WORKER, verify: false })),
    /** Give WORKER a terminal of its own; `print` stays with the session under test. */
    addWorker: () => {
      sessions.push({ id: WORKER.senderSessionId, name: WORKER.senderSessionName, cliType: 'copilot', processId: 2 });
      const receiver = print;
      ptyManager.spawn({ sessionId: WORKER.senderSessionId, command: '' });
      print(`\x1b[?2004h${COMPOSER}`);
      print = receiver;
    },
    /** A handover is pending until `release`. */
    holdForHandover: () => {
      let settle = () => {};
      let pending = true;
      const settled = new Promise<void>(resolve => { settle = resolve; });
      service.setHandoverDelivery({ arm: () => {}, isPending: () => pending, whenSettled: () => settled, runWhenIdle: () => {} });
      return () => { pending = false; settle(); };
    },
    /** The real handover, wired as in the app. */
    wireHandover: () => {
      const notices: string[] = [];
      const handover = createAdminHandoverDelivery({ userProfileId: '1', sessionManager, configLoader } as any, ptyManager,
        { notifyLlmDirected: (_id: string, title: string, body: string) => { notices.push(`${title}: ${body}`); } } as any,
        {}, 0, { requireAdmin: () => {} } as any);
      service.setHandoverDelivery(handover);
      return { handover, notices };
    },
    /** The user's keyboard: the real pty:write. Returns true, or why the key was refused. */
    wireKeyboard: (isLocked: (id: string) => boolean) => {
      setupPtyHandlers(ptyManager, new StateDetector(), sessionManager as any, new EventEmitter() as any,
        { getWindowForSession: () => null, getWindowIdForSession: () => undefined } as any,
        undefined, undefined, undefined, undefined, undefined, isLocked);
      return (data: string): true | string => { const answer = ipc.get('pty:write')!({}, session.id, data); return answer.success || answer.error; };
    },
    close: () => { sessionManager.emit('session:removed', { sessionId: session.id }); },
    onWrite: (listener: (data: string) => void) => { onWrite = listener; },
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

  it('tells the session whose held message was dropped, once, but not the one a dropped notice names', async () => {
    const { from, writes, print, holdForHandover, addWorker } = build();
    addWorker();
    const release = holdForHandover();
    const sent = [from({ ...WORKER, notice: true }, 'a notice'), from(WORKER, `run {Enter} this ${'x'.repeat(200)}`)];
    await later(500);
    for (const { outcome } of sent) expect(outcome).toMatchObject({ deliveryStatus: 'held-for-handover' });
    print(PROMPT);
    release();
    await later(3_000);
    print(QUIT);
    await later(15_000);
    const told = writes.filter(data => data.includes('did not go through'));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('quit at an open choice');
    expect(told[0]).toContain('run (Enter) this xxx');
    expect(told[0]).not.toContain('x'.repeat(80));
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
  it('the overrun stop sends no key and says so; without a prompt it stops', async () => {
    const { service, sessionId, writes, track, print } = build();
    print(PROMPT);
    const refused = track(service.stopUnlessAtPrompt(sessionId));
    await later(1_000);
    expect([refused.outcome, writes]).toEqual([false, []]);
    print(COMPOSER);
    const stopped = track(service.stopUnlessAtPrompt(sessionId));
    await later(2_000);
    expect(stopped.outcome).toBe(true);
    expect(writes.join('')).toBe('\x1b'.repeat(4));
  });

  it('a start-up alert whose creator stays at a prompt goes to the user instead', async () => {
    const { service, session, sessionId, writes, track, print } = build();
    print(PROMPT);
    const alerts: string[] = [];
    track(routeStartupPrompt({ sessionId: 'new', cliType: 'copilot', creatorSessionId: sessionId, excerpt: 'Trust?', rule: '', repeat: false }, {
      getSession: () => session,
      sendSystemReminder: (id, text) => service.sendSystemReminder(id, text),
      notify: (_id, _title, content) => { alerts.push(content); },
    }));
    await later(SESSION_CHOICE_WAIT_MS + 1_000);
    expect(alerts).toHaveLength(1);
    expect(writes).toEqual([]);
  });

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

describe('clear, compact, export and quick compact at a choice prompt', () => {
  const ACTIONS = { helmActions: { clear: '/clear{Enter}', compact: '/compact{Enter}', export: '/export {path}{Enter}' } };
  const log = join(tmpdir(), `helm-choice-prompt-${process.pid}.jsonl`);
  const stripped: string[] = [];
  const quickCompact = async (service: HelmSessionDeliveryService, sessionId: string) => {
    const result = await service.quickCompactSession(sessionId, { handover: 'my note' });
    if ('transcriptFile' in result) stripped.push(result.transcriptFile);
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0');
    writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'hi' } }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const file of [log, ...stripped.splice(0)]) rmSync(file, { force: true });
  });

  it('a quick compact is refused at once and leaves the session as it was', async () => {
    const { service, session, sessionId, track, writes, print, wireHandover } = build(ACTIONS);
    wireHandover();
    Object.assign(session, { cliTranscriptPath: log, frozen: true });
    print(PROMPT);
    const sent = track(quickCompact(service, sessionId));
    await later(100);
    expect(sent.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    expect(session).toMatchObject({ frozen: true });
    expect(session.compactRequestedAt).toBeUndefined();
    expect(service.isQuickCompactInFlight(sessionId)).toBe(false);
    await later(USER_CHOICE_WAIT_MS);
    expect(writes).toEqual([]);
  });

  it('a prompt that opens while the quick compact queues for its Esc still stops that Esc, and the next try works', async () => {
    const { service, session, sessionId, track, writes, typed, print, wireHandover } = build(ACTIONS);
    wireHandover();
    session.cliTranscriptPath = log;
    const other = track(service.exportSession(sessionId, { path: 'out.md' }));
    const sent = track(quickCompact(service, sessionId));
    await later(100);
    expect(typed('/export')).toBe(1);
    print(PROMPT);
    await later(2_000);
    expect(sent.outcome).toBeUndefined();
    await later(SESSION_CHOICE_WAIT_MS);
    expect(other.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    expect(sent.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    expect(writes.join('')).not.toContain('\x1b\x1b');
    expect(writes).not.toContain('\x1b');
    expect(service.isQuickCompactInFlight(sessionId)).toBe(false);
    expect(session.compactRequestedAt).toBeUndefined();
    print(COMPOSER);
    track(quickCompact(service, sessionId));
    await later(30_000);
    expect(typed('/clear')).toBe(1);
  });

  it('a compact of a factory role is refused too, and does not fall back to the compact of the CLI', async () => {
    const { service, session, sessionId, track, writes, print, wireHandover } = build(ACTIONS);
    wireHandover();
    Object.assign(session, { cliTranscriptPath: log, factoryRoleId: 'factory-manager', factoryId: 'f1' });
    print(PROMPT);
    const sent = track(service.compactSession(sessionId, { handover: 'my note' }));
    await later(USER_CHOICE_WAIT_MS + 60_000);
    expect(sent.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    expect(writes).toEqual([]);
  });

  it('a clear given up drops its note: it is not pasted after the answer either', async () => {
    const { service, sessionId, track, writes, print, wireHandover } = build(ACTIONS);
    const { handover, notices } = wireHandover();
    print(PROMPT);
    const sent = track(service.clearSession(sessionId, { context: 'my note' }));
    await later(1_000);
    expect(handover.pendingIds()).toEqual([]); // The terminal is open for the answer.
    await later(SESSION_CHOICE_WAIT_MS);
    expect(sent.outcome).toMatchObject({ name: 'ChoicePromptOpenError' });
    print(COMPOSER);
    await later(5 * 60_000);
    expect(writes).toEqual([]);
    expect(notices).toEqual([]); // Its caller has the error.
  });

  it('a queued compact waits for the answer, then runs and gets its note, once each', async () => {
    const { service, sessionId, typed, writes, print, wireHandover } = build(ACTIONS);
    const { handover, notices } = wireHandover();
    print(PROMPT);
    await service.compactSession(sessionId, { handover: 'my note' });
    await later(5 * 60_000);
    expect(writes).toEqual([]);
    expect(handover.pendingIds()).toEqual([]);
    print(COMPOSER);
    await later(2_000);
    expect([typed('/compact'), typed('my note')]).toEqual([1, 0]);
    expect(handover.pendingIds()).toEqual([sessionId]);
    await later(60_000);
    expect([typed('/compact'), typed('my note')]).toEqual([1, 1]);
    expect(handover.pendingIds()).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('the user answers the prompt a queued compact waits at, in several keys; the lock is back before Helm types', async () => {
    const { service, sessionId, typed, writes, print, from, wireHandover, wireKeyboard, onWrite } = build(ACTIONS);
    const { handover, notices } = wireHandover();
    const key = wireKeyboard(id => handover.isLocked(id));
    print(PROMPT);
    await service.compactSession(sessionId, { handover: 'my note' });
    await later(15_000);
    const message = from(WORKER, 'hello');
    for (const arrow of ['\x1b[B', '\x1b[A']) {
      expect(key(arrow)).toBe(true);
      print('\x1b[H\x1b[2J'); // A repaint: blank for one look at the screen.
      await later(CHOICE_POLL_MS);
      print(PROMPT);
      await later(1_000);
    }
    expect(key('\r')).toBe(true);
    expect(writes).toEqual(['\x1b[B', '\x1b[A', '\r']);
    const whileHelmTypes: unknown[] = [];
    onWrite(data => { if (data.includes('/compact')) whileHelmTypes.push(key('x'), handover.pendingIds()); });
    print(COMPOSER);
    await later(5_000);
    expect(whileHelmTypes).toEqual([LOCKED, [sessionId]]);
    expect(key('x')).toBe(LOCKED); // Compacting, no prompt.
    expect(message.outcome).toMatchObject({ deliveryStatus: 'held-for-handover' });
    await later(60_000);
    expect([typed('/compact'), typed('my note'), typed('hello')]).toEqual([1, 1, 1]);
    expect(writes).not.toContain('x');
    expect(writes.findIndex(data => data.includes('hello'))).toBeGreaterThan(writes.findIndex(data => data.includes('my note')));
    expect(notices).toEqual([]);
    expect(key('y')).toBe(true);
  });

  it('keys from a phone and from another session answer that prompt too, while a text message stays held', async () => {
    const { service, sessionId, typed, writes, print, from, press, track, wireHandover } = build(ACTIONS);
    wireHandover();
    print(PROMPT);
    await service.compactSession(sessionId, { handover: 'my note' });
    await later(15_000);
    from(WORKER, 'hello');
    track(service.sendInputToSession(sessionId, '{Down}', { ...PHONE, verify: false }));
    await later(1_000);
    expect(writes).toEqual(['\x1b[B']);
    press('{Up}');
    await later(1_000);
    expect(writes).toEqual(['\x1b[B', '\x1b[A']);
    print(COMPOSER);
    await later(5_000);
    expect(typed('/compact')).toBe(1);
    expect(press('{Down}')).toEqual({}); // No prompt any more: held.
    await later(1_000);
    expect(writes.filter(data => data === '\x1b[B')).toHaveLength(1);
    await later(60_000);
    expect([typed('my note'), typed('hello')]).toEqual([1, 1]);
  });

  it.each(['answered', 'given up', 'closed'] as const)('a second prompt before the Enter of the compact opens the lock again: %s', async (end) => {
    const { service, sessionId, typed, print, wireHandover, wireKeyboard, onWrite, close } = build(ACTIONS);
    const { handover } = wireHandover();
    const key = wireKeyboard(id => handover.isLocked(id));
    print(PROMPT);
    await service.compactSession(sessionId, { handover: 'my note' });
    await later(15_000);
    onWrite(data => { if (data.includes('/compact')) print(PROMPT); });
    print(COMPOSER);
    await later(5_000);
    expect(typed('/compact')).toBe(1);
    expect(key('\x1b[B')).toBe(true);
    expect(handover.pendingIds()).toEqual([]);
    if (end === 'answered') { print(COMPOSER); await later(5_000); expect(key('x')).toBe(LOCKED); }
    if (end === 'closed') close();
    await later(USER_CHOICE_WAIT_MS + 60_000);
    expect(typed('my note')).toBe(end === 'answered' ? 1 : 0);
    expect(handover.pendingIds()).toEqual([]);
    expect(key('y')).toBe(true);
  });

  it.each(['compact', 'quick compact'] as const)('a queued %s is given up after 10 min with its note, and the user is told once', async (kind) => {
    const { service, session, sessionId, typed, print, wireHandover } = build(ACTIONS);
    const { handover, notices } = wireHandover();
    session.cliTranscriptPath = log;
    print(COMPOSER); // Busy until now, so it queues.
    if (kind === 'compact') await service.compactSession(sessionId, { handover: 'my note' });
    else { void quickCompact(service, sessionId); await later(2_000); }
    print(PROMPT);
    await later(USER_CHOICE_WAIT_MS - 1_000);
    expect(notices).toEqual([]);
    await later(60_000);
    expect(notices).toEqual([expect.stringContaining('waiting for a choice')]);
    print(COMPOSER);
    await later(5 * 60_000);
    expect([typed('/compact'), typed('/clear'), typed('my note')]).toEqual([0, 0, 0]);
    expect(notices).toHaveLength(1);
    expect(handover.isPending(sessionId)).toBe(false);
    expect(handover.pendingIds()).toEqual([]);
    expect(service.isQuickCompactInFlight(sessionId)).toBe(false);
    expect(session.compactRequestedAt).toBeUndefined();
  });

  it('the Esc of a handover that never finds a lull is sent, but not to an open prompt', async () => {
    const { sessionId, writes, print, wireHandover } = build(ACTIONS);
    const { handover } = wireHandover();
    const busyFor = async (ms: number, screen: string) => { for (let t = 0; t < ms; t += 5_000) { print(screen); await later(5_000); } };
    handover.arm(sessionId, 'my note', { escRetry: true });
    await busyFor(125_000, PROMPT);
    expect(writes).toEqual([]);
    handover.cancel(sessionId);
    handover.arm(sessionId, 'my note', { escRetry: true });
    await busyFor(125_000, COMPOSER);
    expect(writes).toEqual(['\x1b\x1b\x1b']);
    handover.dispose();
  });
});
