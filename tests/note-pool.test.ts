/**
 * The pool of open notes on a plan: taking, putting back, answering, and what a
 * session that has not guessed yet may see. Real memory store, plan manager and
 * files; only the clock is ours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { MemoryManager, type CreateMemoryInput } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { normalizePlanClaims } from '../src/session/plan-persistence.js';
import { GUESS_FIRST } from '../src/session/plan-notes/independent-start.js';
import { NotePool } from '../src/session/plan-notes/note-pool.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const EVIDENCE = { quote: '3 of 3 runs passed', source: 'bench log' };

describe('note pool', () => {
  let root: string;
  let clock: number;
  let memory: MemoryManager;
  let plans: PlanManager;
  let pool: NotePool;
  let plan: string;

  const membersOf = (planId: string) =>
    (normalizePlanClaims(plans.getItem(planId)!).sessionClaims ?? []).map((claim) => claim.sessionId);
  const file = () => join(root, 'memories.json');
  const open = () => {
    memory = new MemoryManager({
      persistence: new MemoryPersistence(file()),
      now: () => clock,
      resolveSessionProject: () => 'project',
      resolveSessionPlan: (id) => plans.claimedPlanFor(id)?.id ?? null,
      membersOfPlan: membersOf,
    });
    pool = new NotePool(memory, membersOf, (id) => `Worker ${id}`, () => clock);
  };
  const newPlan = (...sessions: string[]) => {
    const { id } = plans.create(root, 'Shared', '');
    plans.setState(id, 'coding');
    for (const session of sessions) plans.claimPlan(id, session);
    return id;
  };
  const write = (session: string, tldr: string, input: Partial<CreateMemoryInput> = {}) =>
    memory.createForSession(session, { tldr, content: 'why', kind: 'question', ...input }).id;
  const fact = (session: string, tldr: string) => write(session, tldr, { kind: 'fact', evidence: EVIDENCE });
  const free = () => pool.poolOf(plan).filter((item) => !item.taken).map((item) => item.id);

  beforeEach(() => {
    root = makeTempRoot('helm-note-pool-');
    clock = 1000;
    plans = new PlanManager(undefined, getProfilePersistencePaths(root));
    open();
    plan = newPlan('a', 'b');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('gives a note to the first of two sessions and tells the other who has it and what is free', () => {
    const wanted = write('a', 'is the battery saver involved?');
    const other = write('a', 'does the router change the address?');
    fact('a', 'the timer stops');
    const results = ['a', 'b'].map((session) => pool.take(session, wanted));
    expect(results[0].taken).toBe(true);
    expect(results[1]).toMatchObject({
      taken: false, reason: 'held', holder: { sessionId: 'a', name: 'Worker a', at: 1000 }, free: [{ id: other }],
    });
    expect(memory.getRecord(wanted)!.taken!.sessionId).toBe('a');
  });

  it('lets a session hold one note, on whatever plan, and does not restart its clock', () => {
    const first = write('a', 'first?');
    const second = write('a', 'second?');
    pool.take('a', first);
    clock = 5000;
    expect(pool.take('a', second)).toMatchObject({ taken: false, reason: 'busy', holding: first, free: [{ id: second }] });
    expect(pool.take('a', first)).toMatchObject({ taken: true, note: { taken: { at: 1000 } } });
    const elsewhere = newPlan('a', 'c');
    expect(pool.take('a', write('c', 'elsewhere?'))).toMatchObject({ taken: false, reason: 'busy' });
    expect(pool.poolOf(elsewhere)).toHaveLength(1);
  });

  it('refuses sessions that are not on the plan and notes with nothing left to find out', () => {
    const question = write('a', 'why?');
    expect(() => pool.take('stranger', question)).toThrow(/session_plan_claim/);
    expect(() => pool.take('a', fact('a', 'known'))).toThrow(/it is a fact/);
    memory.setDormant(question, true);
    expect(() => pool.take('a', question)).toThrow(/set aside/);
    expect(pool.poolOf(plan)).toEqual([]);
  });

  it('keeps what was tried, for the same session too, and takes nothing back from another', () => {
    const id = write('a', 'why?');
    pool.take('a', id);
    expect(() => pool.putBack('b', id, 'nothing')).toThrow(/do not have/);
    expect(() => pool.putBack('a', id, '  ')).toThrow(/what you tried/);
    clock = 2000;
    pool.putBack('a', id, 'killed the socket: no change');
    expect(free()).toEqual([id]);
    const again = pool.take('a', id);
    expect(again).toMatchObject({ note: { taken: { at: 2000 }, tried: [{ text: 'killed the socket: no change', sessionId: 'a', at: 2000 }] } });
    pool.putBack('a', id, 'waited an hour');
    expect(memory.getRecord(id)!.tried!.map((attempt) => attempt.text)).toEqual(['killed the socket: no change', 'waited an hour']);
    // Taking is not editing, so a pending update by somebody else still goes through.
    expect(memory.getRecord(id)!.updatedAt).toBe(1000);
  });

  it('settles a note as a fact, by whoever checked it, and frees its session', () => {
    const id = write('a', 'the socket stays open', { kind: 'guess' });
    pool.take('a', id);
    memory.updateForSession('b', id, { kind: 'fact', evidence: EVIDENCE });
    expect(pool.poolOf(plan)).toEqual([]);
    expect(pool.take('a', write('a', 'next?')).taken).toBe(true);
  });

  it('answers a question with a fact, and opens it again when that fact no longer stands', () => {
    const id = write('a', 'why?');
    const guess = write('a', 'maybe', { kind: 'guess' });
    const answer = fact('a', 'the timer stops');
    pool.take('a', id);
    expect(() => pool.answer('a', id, guess)).toThrow(/answeredBy/);
    pool.answer('a', id, answer);
    expect(free()).toEqual([guess]);
    expect(memory.listEdges()).toContainEqual({ fromId: answer, toId: id, type: 'supports' });
    memory.updateForSession('b', answer, { kind: 'guess' });
    expect(free()).toEqual([id, guess, answer]);
  });

  it('shows no answer in any read once the answering fact is gone, and shows it again when the fact is checked again', () => {
    const id = write('a', 'why?');
    const answer = fact('a', 'the timer stops');
    pool.take('a', id);
    pool.answer('a', id, answer);
    const shown = () => [
      memory.getRecord(id),
      memory.listRecords().find((record) => record.id === id),
      memory.listRecordsForSession('b').find((record) => record.id === id),
      memory.readForSession('b', id)!.entries[0].record,
      memory.get(id).entries[0].record,
      memory.forestForSession('b').records.find((record) => record.id === id),
      memory.searchForSession('b', 'why').hits.find((hit) => hit.id === id),
    ].map((note) => note!.answeredBy);
    const all = (value: string | undefined) => Array.from({ length: 7 }, () => value);
    expect(shown()).toEqual(all(answer));
    memory.updateForSession('b', answer, { kind: 'guess' });
    expect(shown()).toEqual(all(undefined));
    pool.take('b', id);
    pool.putBack('b', id, 'nothing new');
    expect(shown()).toEqual(all(undefined));
    memory.updateForSession('b', answer, { kind: 'fact', evidence: EVIDENCE });
    expect(shown()).toEqual(all(answer));
    memory.delete(answer);
    open();
    expect(shown()).toEqual(all(undefined));
    expect(free()).toEqual([id]);
  });

  it('survives a restart, and keeps pool fields it can not read', () => {
    const held = write('a', 'why?');
    pool.take('a', held);
    const odd = write('a', 'how?');
    const stored = JSON.parse(readFileSync(file(), 'utf8')) as { records: Array<Record<string, unknown>> };
    Object.assign(stored.records.find((record) => record.id === odd)!, { taken: 'soon', tried: [7], fromTheFuture: { x: 1 } });
    writeFileSync(file(), JSON.stringify(stored));
    clock = 9000;
    open();
    expect(pool.poolOf(plan)).toMatchObject([{ id: held, taken: { sessionId: 'a', at: 1000 } }, { id: odd, kind: 'question' }]);
    write('a', 'forces a save');
    const saved = JSON.parse(readFileSync(file(), 'utf8')) as typeof stored;
    expect(saved.records.find((record) => record.id === odd)).toMatchObject({ taken: 'soon', tried: [7], fromTheFuture: { x: 1 } });
  });

  describe('independent start', () => {
    const seen = (session: string) =>
      memory.listRecordsForSession(session, { planId: plan, hideGuesses: true }).map((record) => record.tldr);

    it('holds back the others\' guesses until a session has written its own', () => {
      const guess = write('a', 'the socket stays open', { kind: 'guess' });
      const known = fact('a', 'the timer stops');
      memory.link(known, guess);
      write('a', 'why?');
      expect(seen('a')).toHaveLength(3);
      expect(seen('b')).toEqual(['the timer stops', 'why?']);
      expect(memory.searchForSession('b', 'socket', { hideGuesses: true })).toMatchObject({ matched: 0, hits: [] });
      expect(memory.forestForSession('b', { hideGuesses: true }).records).toHaveLength(2);
      expect(memory.getForSession('b', known, 1, true)!.entries.map((entry) => entry.id)).toEqual([known]);
      write('b', 'the router is at fault', { kind: 'guess' });
      expect(seen('b')).toHaveLength(4);
    });

    it('does not let a held-back guess be taken, and says how to see it without its text', () => {
      const guess = write('a', 'the socket stays open', { kind: 'guess' });
      const question = write('a', 'why?');
      expect(() => pool.take('b', guess)).toThrow(GUESS_FIRST);
      pool.take('a', question);
      const lost = pool.take('b', question);
      expect(lost).toMatchObject({ taken: false, free: [], hint: GUESS_FIRST });
      expect(JSON.stringify(lost)).not.toContain('socket');
    });

    it('still counts a guess that became a fact', () => {
      write('a', 'the socket stays open', { kind: 'guess' });
      const own = write('b', 'the router', { kind: 'guess' });
      memory.updateForSession('b', own, { kind: 'fact', evidence: EVIDENCE });
      expect(memory.mustGuessFirst('b', plan)).toBe(false);
      expect(seen('b')).toHaveLength(2);
    });

    it('holds nothing back from a session alone on its plan, one outside it, or a read that does not ask', () => {
      write('a', 'the socket stays open', { kind: 'guess' });
      expect(seen('outsider')).toHaveLength(1);
      expect(memory.listRecordsForSession('b', { planId: plan })).toHaveLength(1);
      plans.releaseClaim(plan, 'a');
      expect(seen('b')).toHaveLength(1);
    });
  });
});
