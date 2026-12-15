import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessManager } from '../src/session/mess-manager.js';
import { MessPersistence } from '../src/session/mess-persistence.js';
import { MessNotifier } from '../src/session/mess-notifier.js';
import { SessionManager } from '../src/session/manager.js';
import type { ProjectRecord } from '../src/types/project.js';

const project: ProjectRecord = {
  id: 'notifier-project',
  name: 'Notifier Project',
  canonicalPath: 'C:/notifier-project',
  createdAt: 1,
  updatedAt: 1,
};

const directories: string[] = [];

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function setup(remindersAllowed: (sessionId: string) => boolean = () => true) {
  const directory = mkdtempSync(join(tmpdir(), 'helm-mess-notifier-'));
  directories.push(directory);
  const projects = {
    getById: (id: string) => id === project.id ? project : undefined,
    findByPath: (path: string) => path === project.canonicalPath ? project : undefined,
    list: () => [project],
    save: () => {},
  };
  const sessions = new SessionManager(projects as any);
  const manager = new MessManager(sessions, projects as any, {
    now: () => Date.now(),
    persistenceFactory: projectId => new MessPersistence(projectId, { directory }),
  });
  const stateDetector = new EventEmitter();
  const deliveries: string[] = [];
  const sendSystemReminder = vi.fn(async (_sessionId: string, text: string) => {
    deliveries.push(text);
  });
  const notifier = new MessNotifier(
    manager,
    sessions,
    stateDetector as any,
    { sendSystemReminder },
    () => true,
    remindersAllowed,
  );
  const sender = { id: 'sender', name: 'planner', cliType: 'test', processId: 1, workingDir: project.canonicalPath };
  const receiver = { id: 'receiver', name: 'memories', cliType: 'test', processId: 2, workingDir: project.canonicalPath, activityLevel: 'idle' as 'idle' | 'inactive' | 'active' };
  sessions.addSession(sender);
  sessions.addSession(receiver);
  return { manager, sessions, stateDetector, notifier, deliveries, sendSystemReminder, receiver };
}

const POKE = '[HELM_MESS] 1 new — call mess_check';
const MINUTE = 60_000;

/** Drive a session through "working, then stopped" the way StateDetector reports it. */
function work(ctx: ReturnType<typeof setup>): void {
  ctx.receiver.activityLevel = 'active';
  ctx.stateDetector.emit('activity-change', { sessionId: 'receiver', level: 'active' });
}
function stop(ctx: ReturnType<typeof setup>, level: 'inactive' | 'idle' = 'inactive'): void {
  ctx.receiver.activityLevel = level;
  ctx.stateDetector.emit('activity-change', { sessionId: 'receiver', level });
}

describe('MessNotifier: reminder fires 1 minute after a stop, once, only with unread', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it('pokes 1 minute after the session stops, and not a second sooner', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'while you were busy');
    await flush();
    expect(ctx.deliveries).toEqual([]);

    stop(ctx);
    vi.advanceTimersByTime(MINUTE - 1);
    await flush();
    expect(ctx.deliveries).toEqual([]);

    vi.advanceTimersByTime(1);
    await flush();
    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });

  it('stays silent at the stop when nothing is unread', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    stop(ctx);
    vi.advanceTimersByTime(5 * MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([]);
    ctx.notifier.dispose();
  });

  it('stays silent when the mail is read inside the minute', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'read me');
    stop(ctx);
    vi.advanceTimersByTime(30_000);
    ctx.manager.check('receiver');
    vi.advanceTimersByTime(MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([]);
    ctx.notifier.dispose();
  });

  it('fires at most once per stop: waiting longer, or the quiet deepening to idle, adds nothing', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'unread forever');
    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();
    expect(ctx.deliveries).toHaveLength(1);

    stop(ctx, 'idle'); // inactive -> idle is the same stop getting quieter, not a new one
    vi.advanceTimersByTime(30 * MINUTE);
    await flush();
    expect(ctx.deliveries).toHaveLength(1);
    ctx.notifier.dispose();
  });

  it('a session that starts working again before the minute is up is not poked; its next stop starts a fresh minute', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'hello');
    stop(ctx);
    vi.advanceTimersByTime(30_000);
    work(ctx);
    vi.advanceTimersByTime(10 * MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([]);

    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });

  it('is decoupled from the prompt cache: a session unprompted for hours is still reminded', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.sessions.updateSession('receiver', { lastPromptAt: Date.now() - 3 * 60 * MINUTE });
    work(ctx);
    ctx.manager.post('sender', 'hello');
    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });

  it('treats a session getting quieter (inactive to idle) as the same stop, not a new one', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    stop(ctx);
    vi.advanceTimersByTime(30_000);
    ctx.manager.post('sender', 'mail');
    await flush();
    expect(ctx.deliveries).toEqual([POKE]); // the entry poke, 30 s in

    stop(ctx, 'idle');
    vi.advanceTimersByTime(30 * MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });
});

describe('MessNotifier: a new entry pokes an idle session, once per entry', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it('pokes at once for every new entry, with no cooldown between them', async () => {
    vi.useFakeTimers();
    const { manager, notifier, deliveries } = setup();
    manager.post('sender', 'one');
    await flush();
    manager.post('sender', 'two');
    await flush();

    expect(deliveries).toEqual([POKE, '[HELM_MESS] 2 new — call mess_check']);
    notifier.dispose();
  });

  it('pokes a merely inactive session too', async () => {
    vi.useFakeTimers();
    const { manager, notifier, deliveries, receiver } = setup();
    receiver.activityLevel = 'inactive';
    manager.post('sender', 'hello');
    await flush();

    expect(deliveries).toEqual([POKE]);
    notifier.dispose();
  });

  it('does not poke a session that is working; its stop covers the mail', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'hello');
    await flush();
    expect(ctx.deliveries).toEqual([]);

    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });

  it('an entry poke covers the pending stop reminder, so the same stop does not poke twice', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'first');
    stop(ctx);
    vi.advanceTimersByTime(30_000);
    ctx.manager.post('sender', 'second');
    await flush();
    expect(ctx.deliveries).toEqual(['[HELM_MESS] 2 new — call mess_check']);

    vi.advanceTimersByTime(5 * MINUTE);
    await flush();
    expect(ctx.deliveries).toHaveLength(1);
    ctx.notifier.dispose();
  });

  it('pokes only the addressed session for a targeted entry', async () => {
    vi.useFakeTimers();
    const { manager, sessions, notifier, sendSystemReminder } = setup();
    sessions.addSession({
      id: 'bystander', name: 'bystander', cliType: 'test', processId: 3,
      workingDir: project.canonicalPath, activityLevel: 'idle',
    } as any);
    manager.post('sender', 'just for you', 'receiver');
    await flush();

    expect(sendSystemReminder.mock.calls.map(call => call[0])).toEqual(['receiver']);
    notifier.dispose();
  });

  it('does not poke the session that wrote the entry', async () => {
    vi.useFakeTimers();
    const { manager, sessions, notifier, sendSystemReminder } = setup();
    sessions.getSession('sender')!.activityLevel = 'idle';
    manager.post('sender', 'my own post');
    await flush();

    expect(sendSystemReminder.mock.calls.map(call => call[0])).toEqual(['receiver']);
    notifier.dispose();
  });
});

describe('MessNotifier: never when frozen, refused, or looping on its own poke', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it('never pokes a frozen session on a new entry', async () => {
    vi.useFakeTimers();
    const { manager, sessions, notifier, deliveries } = setup();
    sessions.setSessionFrozen('receiver', true);
    manager.post('sender', 'hello');
    await flush();

    expect(deliveries).toEqual([]);
    notifier.dispose();
  });

  it('never pokes a session that was frozen between its stop and the minute elapsing', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'hello');
    stop(ctx);
    vi.advanceTimersByTime(30_000);
    ctx.sessions.setSessionFrozen('receiver', true);
    vi.advanceTimersByTime(5 * MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([]);
    ctx.notifier.dispose();
  });

  it('stays silent for a session whose CLI type has reminders turned off', async () => {
    vi.useFakeTimers();
    const ctx = setup(sessionId => sessionId !== 'receiver');
    work(ctx);
    ctx.manager.post('sender', 'hello');
    stop(ctx);
    vi.advanceTimersByTime(5 * MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([]);
    ctx.notifier.dispose();
  });

  // The poke is itself a prompt: the session works, then stops. A stop reminder
  // needs a NEW entry since the last poke, so a session that ignores its mail is
  // not re-poked by its own turns however many quiet blips they have.
  it('does not re-poke mail it already announced, however many turns and blips follow', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.manager.post('sender', 'ignored mail');
    await flush();
    expect(ctx.deliveries).toHaveLength(1);

    work(ctx);
    stop(ctx); // a quiet blip mid-turn
    work(ctx);
    stop(ctx); // the turn's real stop
    vi.advanceTimersByTime(30 * MINUTE);
    await flush();
    work(ctx);
    stop(ctx); // and a whole later turn
    vi.advanceTimersByTime(30 * MINUTE);
    await flush();

    expect(ctx.deliveries).toHaveLength(1);
    ctx.notifier.dispose();
  });

  it('a new entry after a poke re-enables the stop reminder', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.manager.post('sender', 'first');
    await flush();
    work(ctx);
    ctx.manager.post('sender', 'second, mid-turn');
    await flush();
    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([POKE, '[HELM_MESS] 2 new — call mess_check']);
    ctx.notifier.dispose();
  });

  it('an entry that lands while the poke is still being written is announced by the stop that follows', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ctx.sendSystemReminder.mockImplementationOnce(async (_sessionId: string, text: string) => {
      ctx.deliveries.push(text);
      await gate;
    });
    ctx.manager.post('sender', 'first');
    await flush();
    ctx.manager.post('sender', 'second, mid-write');
    await flush();
    expect(ctx.deliveries).toEqual([POKE]);

    release();
    await flush();
    work(ctx);
    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([POKE, '[HELM_MESS] 2 new — call mess_check']);
    ctx.notifier.dispose();
  });

  it('a mid-write entry is announced a minute later even when the poke starts no turn at all', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ctx.sendSystemReminder.mockImplementationOnce(async (_sessionId: string, text: string) => {
      ctx.deliveries.push(text);
      await gate;
    });
    ctx.manager.post('sender', 'first');
    await flush();
    ctx.manager.post('sender', 'second, mid-write');
    await flush();
    release();
    await flush();

    vi.advanceTimersByTime(MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([POKE, '[HELM_MESS] 2 new — call mess_check']);
    ctx.notifier.dispose();
  });

  it('a failed write followed by a late entry still announces that entry', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    let fail!: () => void;
    const gate = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('pty exited')); });
    ctx.sendSystemReminder.mockImplementationOnce(async () => { await gate; });
    ctx.manager.post('sender', 'first');
    await flush();
    ctx.manager.post('sender', 'second, mid-write');
    await flush();
    fail();
    await flush();
    expect(ctx.deliveries).toEqual([]);

    vi.advanceTimersByTime(MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual(['[HELM_MESS] 2 new — call mess_check']);

    // The stale mid-write flag must not leak into the next entry either.
    ctx.manager.post('sender', 'third');
    await flush();
    expect(ctx.deliveries).toEqual(['[HELM_MESS] 2 new — call mess_check', '[HELM_MESS] 3 new — call mess_check']);
    ctx.notifier.dispose();
  });

  it('a failed write leaves the mail owed: the next stop pokes it', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.sendSystemReminder.mockRejectedValueOnce(new Error('pty exited'));
    ctx.manager.post('sender', 'first');
    await flush();
    vi.advanceTimersByTime(30 * MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([]);

    work(ctx);
    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();

    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });

  it('ignores activity for a session that was removed: no state, no timer', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.manager.post('sender', 'hello');
    await flush();
    ctx.sessions.removeSession('receiver');

    ctx.stateDetector.emit('activity-change', { sessionId: 'receiver', level: 'active' });
    ctx.stateDetector.emit('activity-change', { sessionId: 'receiver', level: 'inactive' });

    expect(vi.getTimerCount()).toBe(0);
    ctx.notifier.dispose();
  });

  it('does not retry a failed delivery on a timer: the next stop or entry is the next chance', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.sendSystemReminder.mockRejectedValueOnce(new Error('pty exited'));
    ctx.manager.post('sender', 'retry me');
    await flush();
    vi.advanceTimersByTime(30 * MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([]);

    work(ctx);
    stop(ctx);
    vi.advanceTimersByTime(MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([POKE]);
    ctx.notifier.dispose();
  });

  it('leaves no timers behind on dispose or when the session is removed', async () => {
    vi.useFakeTimers();
    const first = setup();
    work(first);
    first.manager.post('sender', 'hello');
    stop(first);
    expect(vi.getTimerCount()).toBe(1);
    first.notifier.dispose();
    expect(vi.getTimerCount()).toBe(0);

    const second = setup();
    work(second);
    second.manager.post('sender', 'hello');
    stop(second);
    second.sessions.removeSession('receiver');
    expect(vi.getTimerCount()).toBe(0);
    second.notifier.dispose();
  });
});

describe('MessNotifier: frozen sessions and restarts', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it('pokes once on thaw when a stop\'s minute elapsed while the session was frozen', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'hello');
    stop(ctx);
    ctx.sessions.setSessionFrozen('receiver', true);
    vi.advanceTimersByTime(10 * MINUTE);
    await flush();
    expect(ctx.deliveries).toEqual([]);

    ctx.sessions.setSessionFrozen('receiver', false);
    await flush();
    expect(ctx.deliveries).toEqual([POKE]);

    ctx.sessions.setSessionFrozen('receiver', true);
    ctx.sessions.setSessionFrozen('receiver', false);
    await flush();
    expect(ctx.deliveries).toHaveLength(1);
    ctx.notifier.dispose();
  });

  it('does not poke on thaw when the mail was read while frozen', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    work(ctx);
    ctx.manager.post('sender', 'hello');
    stop(ctx);
    ctx.sessions.setSessionFrozen('receiver', true);
    vi.advanceTimersByTime(10 * MINUTE);
    ctx.manager.check('receiver');

    ctx.sessions.setSessionFrozen('receiver', false);
    await flush();

    expect(ctx.deliveries).toEqual([]);
    ctx.notifier.dispose();
  });

  it('does not poke on thaw a session that was never owed a reminder', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    ctx.sessions.setSessionFrozen('receiver', true);
    ctx.sessions.setSessionFrozen('receiver', false);
    await flush();

    expect(ctx.deliveries).toEqual([]);
    ctx.notifier.dispose();
  });

  // The notifier never saw these sessions work, so after a restart (or a profile
  // switch building a fresh notifier) the first idle state it observes IS the stop.
  it('treats the first idle state it observes of a session holding unread mail as a stop', async () => {
    vi.useFakeTimers();
    const first = setup();
    first.notifier.dispose();
    first.manager.post('sender', 'posted while no notifier was running');
    const second = new MessNotifier(
      first.manager, first.sessions, first.stateDetector as any, { sendSystemReminder: first.sendSystemReminder }, () => true,
    );

    vi.advanceTimersByTime(MINUTE - 1);
    await flush();
    expect(first.deliveries).toEqual([]);
    vi.advanceTimersByTime(1);
    await flush();

    expect(first.deliveries).toEqual([POKE]);
    second.dispose();
  });

  it('stays silent after a restart when the session holds no unread mail', async () => {
    vi.useFakeTimers();
    const first = setup();
    first.notifier.dispose();
    const second = new MessNotifier(
      first.manager, first.sessions, first.stateDetector as any, { sendSystemReminder: first.sendSystemReminder }, () => true,
    );

    vi.advanceTimersByTime(30 * MINUTE);
    await flush();

    expect(first.deliveries).toEqual([]);
    second.dispose();
  });
});

describe('MessNotifier: join line', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  // A newcomer starts at the head, so no unread mail will ever tell it that the
  // project has been talking. One line on join is the only chance it gets.
  it('tells a joining session once that earlier mess exists', async () => {
    vi.useFakeTimers();
    const { manager, sessions, stateDetector, notifier, deliveries } = setup();
    manager.post('sender', 'earlier');
    await flush();
    deliveries.length = 0;

    sessions.addSession({
      id: 'newcomer', name: 'newcomer', cliType: 'test', processId: 4,
      workingDir: project.canonicalPath, activityLevel: 'idle',
    } as any);
    await flush();

    expect(deliveries).toEqual(['[HELM_MESS] joining — 1 earlier message, optional — call mess_check']);

    stateDetector.emit('activity-change', { sessionId: 'newcomer', level: 'inactive' });
    await flush();
    expect(deliveries).toHaveLength(1);
    notifier.dispose();
  });

  it('holds the join line for a newcomer that is busy, and delivers it when it settles', async () => {
    vi.useFakeTimers();
    const { manager, sessions, stateDetector, notifier, deliveries } = setup();
    manager.post('sender', 'earlier');
    await flush();
    deliveries.length = 0;

    const newcomer = {
      id: 'newcomer', name: 'newcomer', cliType: 'test', processId: 4,
      workingDir: project.canonicalPath, activityLevel: 'active',
    } as any;
    sessions.addSession(newcomer);
    await flush();
    expect(deliveries).toEqual([]);

    newcomer.activityLevel = 'inactive';
    stateDetector.emit('activity-change', { sessionId: 'newcomer', level: 'inactive' });
    await flush();
    expect(deliveries).toEqual(['[HELM_MESS] joining — 1 earlier message, optional — call mess_check']);
    notifier.dispose();
  });

  it('does not announce a join when the project has no earlier mess', async () => {
    vi.useFakeTimers();
    const { sessions, notifier, deliveries } = setup();
    sessions.addSession({
      id: 'newcomer', name: 'newcomer', cliType: 'test', processId: 4,
      workingDir: project.canonicalPath, activityLevel: 'idle',
    } as any);
    await flush();

    expect(deliveries).toEqual([]);
    notifier.dispose();
  });
});
