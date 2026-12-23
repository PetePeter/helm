/**
 * Note kinds: what each kind demands before it is written, who Helm records as
 * having verified it, and what a store from another version keeps.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { MemoryManager, type CreateMemoryInput, type UpdateMemoryInput } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';
import type { MemoryRecord } from '../src/types/memory.js';

const EVIDENCE = { quote: '3 of 3 runs passed', source: 'bench log 10:09' };
const NEWER = { quote: '5 of 5 runs passed', source: 'bench log 11:30' };
const VERIFIED = ['verifiedAt', 'verifiedByPlanId', 'verifiedBySessionId'] as const;

describe('note kinds', () => {
  let root: string;
  let file: string;
  let clock: number;
  let plans: Record<string, string | null>;
  let manager: MemoryManager;

  const open = () => {
    let next = 0;
    manager = new MemoryManager({
      persistence: new MemoryPersistence(file),
      now: () => clock,
      idFactory: () => `n${clock}-${++next}`,
      resolveSessionProject: () => 'p-a',
      resolveSessionPlan: (sessionId) => plans[sessionId] ?? null,
    });
  };
  const create = (input: Partial<CreateMemoryInput>, sessionId = 'writer') =>
    manager.createForSession(sessionId, { tldr: 'the timer stops', content: 'while the PC sleeps', ...input });
  const update = (id: string, updates: UpdateMemoryInput, sessionId = 'checker') =>
    manager.updateForSession(sessionId, id, updates)!;
  const stored = () => (JSON.parse(readFileSync(file, 'utf8')) as { records: Array<Record<string, unknown>> }).records;
  const writeStore = (...records: Array<Record<string, unknown>>) => {
    writeFileSync(file, JSON.stringify({
      version: 2,
      edges: [],
      records: records.map((record, index) => ({
        id: `old-${index}`, sessionId: 'writer', projectId: 'p-a', tldr: 'old note', content: 'old text',
        createdAt: 1, updatedAt: 2, attachments: [], ...record,
      })),
    }), 'utf8');
    open();
  };

  beforeEach(() => {
    root = makeTempRoot('helm-note-kinds-');
    file = join(root, 'memories.json');
    clock = 1000;
    plans = { writer: 'plan-write', checker: 'plan-check' };
    open();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe('what a kind demands', () => {
    it('refuses a fact without evidence and says what to pass', () => {
      expect(() => create({ kind: 'fact' })).toThrow(/evidence.*quote.*source/is);
      expect(manager.listRecords()).toEqual([]);
    });

    it('refuses a dead end without a scope, and may not lose it later', () => {
      expect(() => create({ kind: 'deadend' })).toThrow(/scope.*example/is);
      const deadend = create({ kind: 'deadend', scope: ' Wi-Fi only ', revisitWhen: 'the router is replaced' });
      expect(deadend).toMatchObject({ kind: 'deadend', scope: 'Wi-Fi only', revisitWhen: 'the router is replaced' });
      expect(() => update(deadend.id, { scope: '' })).toThrow(/scope/);
      expect(manager.getRecord(deadend.id)!.scope).toBe('Wi-Fi only');
    });
  });

  describe('who verified it', () => {
    it('stamps the caller when a guess becomes a fact, and keeps the creator', () => {
      const guess = create({ kind: 'guess', evidence: EVIDENCE });
      for (const field of VERIFIED) expect(guess).not.toHaveProperty(field);
      expect(() => update(guess.id, { kind: 'fact' })).toThrow(/evidence/);

      clock = 2000;
      expect(update(guess.id, { kind: 'fact', evidence: NEWER })).toMatchObject({
        kind: 'fact', evidence: NEWER, planId: 'plan-write', sessionId: 'writer',
        verifiedAt: 2000, verifiedByPlanId: 'plan-check', verifiedBySessionId: 'checker',
      });
    });

    it('ignores ids and dates the caller makes up', () => {
      const claim = { verifiedAt: 1, verifiedByPlanId: 'other-plan', verifiedBySessionId: 'other', planId: 'other-plan', sessionId: 'other' };
      const fact = create({ kind: 'fact', evidence: EVIDENCE, ...claim } as never);
      const expected = { planId: 'plan-write', sessionId: 'writer', verifiedAt: 1000, verifiedByPlanId: 'plan-write', verifiedBySessionId: 'writer' };
      expect(fact).toMatchObject(expected);
      expect(update(fact.id, { scope: 'here', ...claim } as never)).toMatchObject(expected);
    });

    it('does not let a verified note change silently', () => {
      const fact = create({ kind: 'fact', evidence: EVIDENCE });
      expect(() => update(fact.id, { content: 'something else' })).toThrow(/evidence.*guess/is);
      expect(() => update(fact.id, { kind: 'deadend', scope: 'Wi-Fi' })).toThrow(/evidence/);
      expect(manager.getRecord(fact.id)).toEqual(fact);

      // Same text again is no change; details beside the claim are free.
      expect(update(fact.id, { content: fact.content, files: ['src/a.ts'] }).verifiedAt).toBe(1000);
      expect(update(fact.id, { content: 'corrected', evidence: NEWER })).toMatchObject({ content: 'corrected', kind: 'fact', evidence: NEWER });
      expect(update(fact.id, { kind: 'deadend', scope: 'Wi-Fi', evidence: EVIDENCE })).toMatchObject({ kind: 'deadend', evidence: EVIDENCE });
    });

    it('steps down to a guess without evidence, and is then no longer verified', () => {
      const fact = create({ kind: 'fact', evidence: EVIDENCE });
      const guess = update(fact.id, { kind: 'guess', content: 'maybe not' });
      expect(guess).toMatchObject({ kind: 'guess', content: 'maybe not', evidence: EVIDENCE });
      for (const field of VERIFIED) expect(guess).not.toHaveProperty(field);
    });
  });

  describe('stores on disk', () => {
    it('keeps every new field through a restart and every other kind of change', () => {
      const other = create({});
      const note = create({ kind: 'fact', evidence: EVIDENCE, scope: 'Windows', revisitWhen: 'after an upgrade', files: ['src/a.ts'] });
      manager.linkForSession('writer', note.id, other.id);
      manager.setDormantForSession('writer', note.id, true);
      manager.readForSession('reader', note.id);
      manager.delete(other.id);
      open();
      const { lastAccessedAt, recallSessionCount, lastRecallSessionId, recallSessionIds, ...rest } = manager.getRecord(note.id)!;
      expect(rest).toEqual(note);
      expect([lastAccessedAt, recallSessionCount, lastRecallSessionId, recallSessionIds]).toEqual([1000, 1, 'reader', ['reader']]);
    });

    it('loads old notes and ideas unchanged', () => {
      writeStore({ kind: 'idea' }, {});
      const before = stored();
      create({});
      expect(stored().slice(0, 2)).toEqual(before);
      expect(manager.getRecord('old-0')!.kind).toBe('idea');
      expect(manager.getRecord('old-1')!.kind).toBeUndefined();
    });

    it.each([
      ['an unknown kind', { kind: 'from-a-newer-helm' }],
      ['a kind that is not text', { kind: 7 }],
      ['broken evidence', { kind: 'fact', evidence: 'junk', verifiedAt: 5 }],
      ['a broken date', { kind: 'fact', evidence: EVIDENCE, verifiedAt: 'yesterday' }],
      ['broken files', { kind: 'idea', files: [1, 2] }],
      ['a broken scope', { kind: 'deadend', scope: null }],
    ])('reads a note with %s as unchecked and writes the raw values back', (_name, raw) => {
      writeStore(raw, {});
      expect(manager.listRecords()).toHaveLength(2);
      expect(manager.getRecord('old-0')!.kind).toBeUndefined();
      update('old-0', { revisitWhen: 'later' });
      open();
      update('old-0', { revisitWhen: 'much later' });
      expect(stored()[0]).toMatchObject({ ...raw, revisitWhen: 'much later' });
    });

    it.each([
      ['not JSON', '{"version":2,"records":[{"id":"keep me"'],
      ['a newer version', '{"version":99,"records":[],"edges":[]}'],
      ['a broken record', '{"version":2,"records":[{"id":"keep me"}],"edges":[]}'],
    ])('never writes over a store it refused to load: %s', (_name, raw) => {
      writeFileSync(file, raw, 'utf8');
      open();
      const attempts: Array<() => unknown> = [
        () => create({}),
        () => create({ kind: 'fact', evidence: EVIDENCE }),
        () => update('keep me', { content: 'x' }),
        () => manager.readForSession('writer', 'keep me'),
        () => manager.deleteForSession('writer', 'keep me'),
        () => manager.purgeSession('writer'),
        () => manager.purgeProject('p-a'),
        () => manager.pruneOrphanedSessions(new Set()),
      ];
      for (const attempt of attempts) {
        try { attempt(); } catch { /* refusing is fine; writing is not */ }
        expect(readFileSync(file, 'utf8')).toBe(raw);
      }
      expect(() => create({})).toThrow(/Memory store is/);
    });
  });

  describe('reading a note', () => {

    it('counts each reading session once, however they take turns and across a restart', () => {
      const note = create({});
      const count = () => manager.getRecord(note.id)!.recallSessionCount;
      for (const reader of ['a', 'b', 'a']) manager.readForSession(reader, note.id);
      expect(count()).toBe(2);
      open();
      for (const reader of ['b', 'a', 'c', 'b']) manager.readForSession(reader, note.id);
      expect(count()).toBe(3);
    });

    it('goes on from the count of an older version, and survives a broken list of readers', () => {
      writeStore({ recallSessionCount: 4, lastRecallSessionId: 'a' }, { recallSessionCount: 1, recallSessionIds: 'junk' });
      for (const reader of ['a', 'b', 'a']) manager.readForSession(reader, 'old-0');
      expect(manager.getRecord('old-0')!.recallSessionCount).toBe(5);
      manager.readForSession('a', 'old-1');
      open();
      manager.readForSession('a', 'old-1');
      expect(manager.getRecord('old-1')!.recallSessionCount).toBe(2);
    });

    it('still answers when the stamp cannot be saved, also for a note set aside', () => {
      let failing = false;
      manager = new MemoryManager({ persist: () => { if (failing) throw new Error('disk full'); } });
      const note = create({});
      const events: MemoryRecord[] = [];
      manager.setDormantForSession('writer', note.id, true);
      manager.on('memory:changed', (event) => events.push(event));
      failing = true;
      expect(manager.readForSession('writer', note.id)!.entries[0]!.record!.content).toBe(note.content);
      expect(manager.getRecord(note.id)!.dormantSince).toBeDefined();
      expect(events).toEqual([]);

      failing = false;
      manager.readForSession('writer', note.id);
      expect(manager.getRecord(note.id)!.dormantSince).toBeUndefined();
      expect(events).toMatchObject([{ type: 'dormant', id: note.id, dormant: false }]);
    });
  });
});
