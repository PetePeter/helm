/**
 * An open note that is held too long: the reminder, the return to the pool, what
 * Helm types into which session, and the stuck flag. Real store, files and
 * session manager; the clock and the terminal are ours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { SessionManager } from '../src/session/manager.js';
import { MemoryManager } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';
import { NoteDeadlines, type PoolHands } from '../src/session/plan-notes/note-deadlines.js';
import { NotePool } from '../src/session/plan-notes/note-pool.js';
import type { SessionInfo } from '../src/types/session.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const LIMITS = { warnMinutes: 20, releaseMinutes: 30 };
const WORKING = ['* Thinking (esc to interrupt)', '> '];
const IDLE = ['> '];
const CHOICE = ['Do you want to run this?', '❯ 1. Yes', '  2. No', 'Enter to confirm · Esc to cancel'];

describe('note deadlines', () => {
  let root: string;
  let now: number;
  let sessions: SessionManager;
  let memory: MemoryManager;
  let pool: NotePool;
  let deadlines: NoteDeadlines;
  let screens: Record<string, string[]>;
  let hookSeen: Set<string>;
  let unsent: Set<string>;
  /** Everything that reached a terminal or the user, in order. */
  let done: string[];
  let hands: PoolHands;
  let note: string;

  /** Sessions on the plan. */
  let members: string[];

  const open = () => {
    memory = new MemoryManager({
      persistence: new MemoryPersistence(join(root, 'memories.json')),
      now: () => now,
      resolveSessionProject: () => 'project',
      resolveSessionPlan: () => 'plan',
    });
    pool = new NotePool(memory, () => members, (id) => id, () => now, () => LIMITS, (id) => sessions.getSession(id)?.reportsTo);
    deadlines = new NoteDeadlines({ memory, sessions, membersOf: () => members, limits: () => LIMITS, now: () => now });
  };
  const at = (minutes: number) => { now = T0 + minutes * MIN; };
  const sweepAt = (minutes: number) => { at(minutes); return deadlines.sweep(hands); };
  const hears = (session: string) => deadlines.dueFor(session).map((notice) => { notice.sent(); return notice.id; });
  const record = (id = note) => memory.getRecord(id)!;
  const evidence = (session: string, quote: string) => memory.updateForSession(session, note, { evidence: { quote, source: 'log' } });
  const set = (id: string, change: Partial<SessionInfo>) => sessions.updateSession(id, change);

  beforeEach(() => {
    root = makeTempRoot('helm-note-deadlines-');
    now = T0;
    members = ['a', 'b', 'lead'];
    sessions = new SessionManager();
    for (const id of ['a', 'b', 'lead']) {
      sessions.addSession({ id, name: id, cliType: 'claude-code', processId: 1, hooked: true, activityLevel: 'active' }, true);
    }
    open();
    deadlines.start();
    screens = { a: WORKING, b: WORKING, lead: WORKING };
    hookSeen = new Set(['a', 'b', 'lead']);
    unsent = new Set();
    done = [];
    hands = {
      isRunning: () => true,
      hasCliExited: () => false,
      hookSeen: (id) => hookSeen.has(id),
      hasUnsentInput: (id) => unsent.has(id),
      readScreen: async (id) => screens[id],
      interrupt: async (id, isCancelled) => { if (!isCancelled()) { done.push(`esc ${id}`); screens[id] = IDLE; } },
      prompt: async (id, _text, guard) => { await guard.check(); guard.onTextWritten(); done.push(`prompt ${id}`); },
      render: (_id, notice) => `${notice.id} ${notice.values.title}`,
      tellUser: (id, _title, text) => { done.push(`user at ${id}: ${text}`); },
      sleep: async () => {},
    };
    note = memory.createForSession('a', { kind: 'question', tldr: 'is it the router?', content: 'why' }).id;
    pool.take('a', note);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reminds the holder once at 20 minutes without touching its terminal', async () => {
    await sweepAt(19.9);
    expect(hears('a')).toEqual([]);
    await sweepAt(20);
    expect(hears('b')).toEqual([]);
    expect(deadlines.dueFor('a')[0].values).toMatchObject({ id: note, minutes: '10' });
    expect(hears('a')).toEqual(['poolWarning']);
    expect(hears('a')).toEqual([]);
    expect(done).toEqual([]);
    expect(record().taken?.sessionId).toBe('a');
  });

  it('starts the time again for new evidence by anybody, not for a new wording or the same evidence', async () => {
    at(10);
    evidence('a', 'no reply for 30 s');
    at(20);
    memory.updateForSession('a', note, { tldr: 'is the router at fault?', content: 'better text' });
    evidence('a', '  No reply for 30 S ');
    at(39.9);
    expect(hears('a')).toEqual(['poolWarning']);
    evidence('b', 'the router log is empty');
    expect(hears('a')).toEqual([]);
    await sweepAt(69.8);
    expect(record().taken).toBeDefined();
    await sweepAt(69.9);
    expect(record().taken).toBeUndefined();
  });

  it('at 30 minutes frees the note, ends the turn and asks for the update, changing nothing else on the note', async () => {
    const { taken: _taken, ...before } = record();
    await sweepAt(29.9);
    expect(done).toEqual([]);
    await sweepAt(30);
    expect(done).toEqual(['esc a', 'prompt a']);
    const { released, emptyReturns, ...after } = record();
    expect(after).toEqual(before);
    expect({ released, emptyReturns }).toEqual({ released: [{ sessionId: 'a', at: now, told: true }], emptyReturns: 1 });
    // The prompt's own hook does not say it again.
    expect(hears('a')).toEqual([]);
    expect(pool.take('b', note)).toMatchObject({ taken: true });
  });

  it('sends no Esc to an idle session, and gives up on one that stays busy', async () => {
    set('a', { activityLevel: 'inactive' });
    screens.a = IDLE;
    await sweepAt(30);
    expect(done).toEqual(['prompt a']);
    done = [];
    screens.b = WORKING;
    pool.take('b', note);
    hands.interrupt = async (id) => { done.push(`esc ${id}`); };
    await sweepAt(60);
    expect(done).toEqual(['esc b', 'esc b', 'esc b']);
    expect(hears('b')).toEqual(['poolReleased']);
  });

  it.each<[string, () => void]>([
    ['is frozen', () => set('a', { frozen: true })],
    ['was stopped by a limit', () => set('a', { hookStall: { at: T0, reason: 'rate_limit' } })],
    ['has used up its quota', () => set('a', { quotaUsage: { weekly: { usedPercent: 100, resetsAtEpochMs: T0 + 600 * MIN }, measuredAtEpochMs: T0 } })],
    ['waits for a permission', () => { screens.a = CHOICE; }],
    ['holds text the user did not send', () => { unsent.add('a'); }],
    ['was not heard from since Helm started', () => { hookSeen.delete('a'); }],
    ['has a screen that can not be read', () => { hands.readScreen = async () => { throw new Error('gone'); }; }],
  ])('frees the note but types nothing into a session that %s; it hears it once later', async (_name, arrange) => {
    arrange();
    await sweepAt(30);
    await sweepAt(31);
    expect(record().taken).toBeUndefined();
    expect(done).toEqual([]);
    expect(hears('a')).toEqual(['poolReleased']);
    expect(hears('a')).toEqual([]);
  });

  it('does not type once the user starts typing after the Esc', async () => {
    hands.sleep = async () => { unsent.add('a'); };
    await sweepAt(30);
    expect(done).toEqual(['esc a']);
    expect(hears('a')).toEqual(['poolReleased']);
  });

  it('keeps an update that comes late, also while another session has the note', async () => {
    await sweepAt(30);
    pool.take('b', note);
    at(35);
    pool.putBack('a', note, 'restarted the router: no change');
    expect(record()).toMatchObject({ taken: { sessionId: 'b' }, tried: [{ sessionId: 'a', text: 'restarted the router: no change' }] });
    expect(() => pool.putBack('a', note, 'again')).toThrow(/do not have this note/);
    expect(record().emptyReturns).toBe(1);
  });

  it('keeps the remaining time over a restart, and types nothing for what ran out while Helm was off', async () => {
    const second = memory.createForSession('b', { kind: 'question', tldr: 'is it the PC?', content: '' }).id;
    at(15);
    pool.take('b', second);
    at(40);
    open();
    await deadlines.sweep(hands);
    expect(record().taken).toBeDefined(); // the saved sessions are not back yet
    expect(deadlines.dueFor('a')).toEqual([]); // no reminder with no time left
    deadlines.start();
    await deadlines.sweep(hands);
    expect([record().taken, record(second).taken?.sessionId]).toEqual([undefined, 'b']);
    expect(done).toEqual([]);
    expect(hears('a')).toEqual(['poolReleased']);
    await sweepAt(45);
    expect(record(second).taken).toBeUndefined();
    expect(done).toEqual(['esc b', 'prompt b']);
  });

  describe('a note that keeps coming back', () => {
    const giveUp = (session: string) => { pool.take(session, note); pool.putBack(session, note, 'nothing'); };
    beforeEach(() => {
      set('b', { reportsTo: 'lead' });
      pool.putBack('a', note, 'nothing');
      giveUp('a');
    });

    it('is stuck the third time: not to be taken, and its lead is told once, without an Esc', async () => {
      giveUp('b');
      expect(() => pool.take('a', note)).toThrow(/Stuck/);
      expect(pool.poolOf('plan')).toMatchObject([{ id: note, stuck: true }]);
      await sweepAt(1);
      expect(done).toEqual([]);
      expect(hears('lead')).toEqual(['poolStuck']);
      await sweepAt(2);
      expect(hears('lead')).toEqual([]);
      memory.updateForSession('a', note, { content: 'reworded' });
      expect(() => pool.take('a', note)).toThrow(/Stuck/);
      memory.updateForSession('lead', note, { content: 'look at the DHCP log first' });
      expect(pool.take('a', note)).toMatchObject({ taken: true });
    });

    it('goes to the user when there is no lead, and opens again with evidence', async () => {
      giveUp('a');
      await sweepAt(1);
      await sweepAt(2);
      expect(done).toEqual([expect.stringContaining('came back 3 times')]);
      evidence('b', 'the lease changed');
      expect(pool.take('a', note)).toMatchObject({ taken: true });
    });

    it.each([
      ['its lead', true, ['poolStuck'], []],
      ['the user, when the lead is gone too', false, [], [expect.stringMatching(/^user at a: .*came back 3 times/)]],
    ])('counts put back, ran out and closed alike, and tells %s', async (_name, leadStays, heard, told) => {
      memory.changePool([note], (stored) => { delete stored.emptyReturns; });
      giveUp('a');
      pool.take('a', note);
      await sweepAt(30);
      expect(record()).toMatchObject({ emptyReturns: 2 });
      pool.take('b', note);
      done = [];
      sessions.removeSession('b');
      members = ['a', 'lead'];
      if (!leadStays) sessions.removeSession('lead');
      pool.returnAbandoned();
      expect(record()).toMatchObject({ emptyReturns: 3, stuck: { by: 'b' } });
      await sweepAt(31);
      expect(hears('lead')).toEqual(heard);
      expect(done).toEqual(told);
    });

    it('waits with telling the user until a session is there to show it at', async () => {
      pool.take('a', note);
      sessions.removeSession('a');
      members = [];
      pool.returnAbandoned();
      await sweepAt(1);
      expect(done).toEqual([]);
      members = ['b'];
      await sweepAt(2);
      await sweepAt(3);
      expect(done).toEqual([expect.stringMatching(/^user at b: /)]);
    });

    it('does not count a return with new evidence', () => {
      pool.take('b', note);
      evidence('b', 'the lease changed');
      pool.putBack('b', note, 'more to do');
      expect(record()).not.toHaveProperty('stuck');
      expect(record()).not.toHaveProperty('emptyReturns');
    });
  });
});
