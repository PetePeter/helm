import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { MemoryAttachmentManager } from '../src/session/memory-attachment-manager.js';
import { MemoryManager } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';
import type { MemoryState } from '../src/types/memory.js';

describe('MemoryManager', () => {
  it('commits mutations only after persistence and emits one change event', () => {
    const persisted: MemoryState[] = [];
    const manager = new MemoryManager({
      persist: (state) => persisted.push(state),
      now: () => 100,
      idFactory: () => 'm1',
    });
    const events: unknown[] = [];
    manager.on('memory:changed', (event) => events.push(event));

    const created = manager.create({ tldr: 'hello', content: 'world' });
    expect(created).toMatchObject({ id: 'm1', createdAt: 100, updatedAt: 100 });
    expect(persisted).toHaveLength(1);
    expect(events).toHaveLength(1);

    created.tldr = 'caller mutation';
    expect(manager.getRecord('m1')?.tldr).toBe('hello');
  });

  it('rejects stale optimistic updates without changing state, disk, or events', () => {
    let persistCalls = 0;
    const manager = new MemoryManager({
      persist: () => { persistCalls += 1; },
      now: () => 100,
      idFactory: () => 'm1',
    });
    manager.create({ tldr: 'hello', content: 'world' });
    const events: unknown[] = [];
    manager.on('memory:changed', (event) => events.push(event));

    expect(() => manager.update('m1', { tldr: 'new' }, 99)).toThrow(/concurrent/i);
    expect(manager.getRecord('m1')?.tldr).toBe('hello');
    expect(persistCalls).toBe(1);
    expect(events).toHaveLength(0);
  });

  it('deletes through one persistence/event boundary and reroutes graph edges', () => {
    const persisted: MemoryState[] = [];
    const manager = new MemoryManager({
      persist: (state) => persisted.push(state),
      idFactory: (() => { const ids = ['a', 'b', 'c']; return () => ids.shift()!; })(),
    });
    manager.create({ tldr: 'a', content: '' });
    manager.create({ tldr: 'b', content: '' });
    manager.create({ tldr: 'c', content: '' });
    manager.link('a', 'b');
    manager.link('b', 'c');
    const eventCount = persisted.length;

    manager.delete('b');

    expect(persisted).toHaveLength(eventCount + 1);
    expect(manager.getRecord('b')).toBeNull();
    expect(manager.exportState().edges).toEqual([{ fromId: 'a', toId: 'c' }]);
  });

  it('lists edges read-only — a copy, so callers cannot mutate the graph', () => {
    const manager = new MemoryManager({ idFactory: (() => { const ids = ['a', 'b']; return () => ids.shift()!; })() });
    manager.create({ tldr: 'a', content: '' });
    manager.create({ tldr: 'b', content: '' });
    manager.link('a', 'b');

    const edges = manager.listEdges();
    expect(edges).toEqual([{ fromId: 'a', toId: 'b' }]);
    edges[0]!.fromId = 'tampered';
    edges.pop();
    expect(manager.listEdges()).toEqual([{ fromId: 'a', toId: 'b' }]);
    expect(manager.exportState().edges).toEqual([{ fromId: 'a', toId: 'b' }]);
  });

  it('searches literal by default and rejects a broken regex', () => {
    const manager = new MemoryManager({ idFactory: (() => { const ids = ['a', 'b']; return () => ids.shift()!; })() });
    manager.create({ tldr: 'Alpha', content: 'plain' });
    manager.create({ tldr: 'Beta', content: 'Alpha body' });
    manager.link('a', 'b');

    expect(manager.search('Alpha').hits.map((hit) => hit.id)).toEqual(['a', 'b']);
    expect(() => manager.search('[', { regex: true })).toThrow(/regular expression/i);
  });

  it('keeps an owned edge to a foreign record as a missing graph marker', () => {
    const manager = new MemoryManager({ idFactory: (() => { const ids = ['owned', 'foreign']; return () => ids.shift()!; })() });
    manager.createForSession('s1', { tldr: 'owned', content: '' });
    manager.createForSession('s2', { tldr: 'foreign', content: '' });
    manager.link('owned', 'foreign');

    const traversal = manager.getForSession('s1', 'owned', 1)!;
    expect(traversal.entries.at(-1)).toMatchObject({ id: 'foreign', status: 'missing', via: { fromId: 'owned', toId: 'foreign' } });
    expect(traversal.entries.at(-1)?.record).toBeUndefined();
  });

  it('scopes session operations and never reroutes through another session', () => {
    const manager = new MemoryManager({
      idFactory: (() => { const ids = ['a', 'b', 'c']; return () => ids.shift()!; })(),
    });
    manager.createForSession('s1', { tldr: 'a', content: '' });
    manager.createForSession('s2', { tldr: 'b', content: '' });
    manager.createForSession('s1', { tldr: 'c', content: '' });

    expect(manager.getRecordForSession('s2', 'a')).toBeNull();
    expect(manager.updateForSession('s2', 'a', { tldr: 'nope' })).toBeNull();
    expect(manager.linkForSession('s1', 'a', 'b')).toBe(false);
    expect(manager.linkForSession('s1', 'a', 'c')).toBe(true);
    expect(manager.unlinkForSession('s2', 'a', 'c')).toBe(false);
    expect(manager.listRecordsForSession('s1').map((record) => record.id)).toEqual(['a', 'c']);
  });

  it('lets a read-all session (the operator) read every project but write only its own', () => {
    const projects: Record<string, string> = { op: 'p-operator', w: 'p-work' };
    const manager = new MemoryManager({
      idFactory: (() => { const ids = ['mine', 'theirs']; return () => ids.shift()!; })(),
      resolveSessionProject: (id) => projects[id] ?? null,
      canReadAll: (id) => id === 'op',
    });
    manager.createForSession('op', { tldr: 'operator note', content: '' });
    manager.createForSession('w', { tldr: 'work fact', content: 'the build uses vite' });

    expect(manager.getRecordForSession('op', 'theirs')?.tldr).toBe('work fact');
    expect(manager.searchForSession('op', 'vite').hits.map((hit) => hit.id)).toEqual(['theirs']);
    expect(manager.listRecordsForSession('op').map((r) => r.id).sort()).toEqual(['mine', 'theirs']);
    // Reading is not owning: another project's memory stays read-only.
    expect(manager.updateForSession('op', 'theirs', { tldr: 'nope' })).toBeNull();
    expect(manager.deleteForSession('op', 'theirs')).toBe(false);
    // Everyone else is still fenced to their own project.
    expect(manager.getRecordForSession('w', 'mine')).toBeNull();
  });

  it('purges only the owning session and its graph and attachment records', () => {
    const manager = new MemoryManager({
      idFactory: (() => { const ids = ['a', 'b']; return () => ids.shift()!; })(),
    });
    manager.createForSession('s1', { tldr: 'a', content: '' });
    manager.createForSession('s2', { tldr: 'b', content: '' });
    manager.link('a', 'b');

    expect(manager.purgeSession('s1')).toBe(1);
    expect(manager.getRecord('a')).toBeNull();
    expect(manager.getRecord('b')).not.toBeNull();
    expect(manager.exportState().edges).toEqual([]);
  });

  it('prunes only session memories whose owners are no longer recoverable', () => {
    const manager = new MemoryManager({
      idFactory: (() => { const ids = ['global', 'live', 'bin', 'orphan']; return () => ids.shift()!; })(),
    });
    manager.create({ tldr: 'global', content: '' });
    manager.createForSession('s-live', { tldr: 'live', content: '' });
    manager.createForSession('s-bin', { tldr: 'bin', content: '' });
    manager.createForSession('s-orphan', { tldr: 'orphan', content: '' });

    expect(manager.pruneOrphanedSessions(new Set(['s-live', 's-bin']))).toBe(1);
    expect(manager.getRecord('global')).not.toBeNull();
    expect(manager.getRecord('live')).not.toBeNull();
    expect(manager.getRecord('bin')).not.toBeNull();
    expect(manager.getRecord('orphan')).toBeNull();
  });

  it('does not create cross-session self-links when deleting a legacy cross-session edge', () => {
    const manager = new MemoryManager({
      idFactory: (() => { const ids = ['a', 'b']; return () => ids.shift()!; })(),
    });
    manager.createForSession('s1', { tldr: 'a', content: '' });
    manager.createForSession('s2', { tldr: 'b', content: '' });
    manager.link('b', 'a');
    manager.link('a', 'b');

    expect(manager.deleteForSession('s1', 'a')).toBe(true);
    expect(manager.exportState().edges).toEqual([]);
  });

  it('requires explicit repair before replacing a corrupt persisted store', () => {
    const root = makeTempRoot('helm-memory-manager-');
    try {
      const filePath = join(root, 'memories.json');
      writeFileSync(filePath, '{not json', 'utf8');
      const manager = new MemoryManager({ persistence: new MemoryPersistence(filePath) });

      expect(() => manager.create({ tldr: 'blocked', content: 'until repaired' })).toThrow(/repairPersistence/i);
      expect(readFileSync(filePath, 'utf8')).toBe('{not json');
      expect(manager.repairPersistence()).toMatchObject({ repaired: true });
      expect(() => manager.create({ tldr: 'ok', content: 'after repair' })).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves memory state, attachment bytes, and events unchanged when cleanup fails', () => {
    const root = makeTempRoot('helm-memory-manager-');
    try {
      const attachments = new MemoryAttachmentManager(root, undefined, {
        deleteFile: () => { throw new Error('cleanup failed'); },
      });
      const manager = new MemoryManager({ attachmentManager: attachments });
      const events: unknown[] = [];
      manager.on('memory:changed', (event) => events.push(event));
      const memory = manager.create({ tldr: 'keep', content: 'body' });
      const attachment = manager.addAttachment(memory.id, {
        filename: 'data.bin',
        content: Buffer.from('bytes'),
      });
      const beforeEvents = events.length;
      const beforeState = manager.exportState();

      const temp = attachments.getToTempFile(attachment);
      expect(() => manager.deleteAttachment(memory.id, attachment.id)).toThrow('cleanup failed');
      expect(manager.exportState()).toEqual(beforeState);
      expect(manager.getRecord(memory.id)?.attachments).toEqual([attachment]);
      expect(attachments.get(memory.id, attachment.id)).toEqual(attachment);
      expect(readFileSync(temp.tempPath, 'utf8')).toBe('bytes');
      expect(events).toHaveLength(beforeEvents);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores attachment metadata and bytes when memory persistence fails after cleanup', () => {
    const root = makeTempRoot('helm-memory-manager-');
    try {
      let failPersistence = false;
      const attachments = new MemoryAttachmentManager(join(root, 'attachments'), join(root, 'temp'));
      const manager = new MemoryManager({
        attachmentManager: attachments,
        persist: () => { if (failPersistence) throw new Error('memory disk full'); },
      });
      const memory = manager.create({ tldr: 'keep', content: 'body' });
      const attachment = manager.addAttachment(memory.id, {
        filename: 'data.bin',
        content: Buffer.from('bytes'),
      });
      const beforeState = manager.exportState();
      const before = attachments.getToTempFile(attachment);
      failPersistence = true;

      expect(() => manager.deleteAttachment(memory.id, attachment.id)).toThrow('memory disk full');
      expect(manager.exportState()).toEqual(beforeState);
      expect(attachments.get(memory.id, attachment.id)).toEqual(attachment);
      expect(existsSync(before.tempPath)).toBe(true);
      expect(readFileSync(before.tempPath, 'utf8')).toBe('bytes');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('memories an older version bound to one session', () => {
  const projects: Record<string, string> = { s1: 'p-a', s2: 'p-a', x: 'p-b' };
  const old = (id: string, extra: Record<string, unknown>) => ({
    id, tldr: `${id} vite note`, content: 'text', createdAt: 1, updatedAt: 2, attachments: [], ...extra,
  });
  let root: string;
  let file: string;

  beforeEach(() => {
    root = makeTempRoot('helm-memory-bound-');
    file = join(root, 'memories.json');
    writeFileSync(file, JSON.stringify({
      version: 2,
      records: [
        old('bound', { sessionId: 's1', projectId: 'p-a', sessionBound: true, sourceTurn: 'turn-1' }),
        old('plain', { sessionId: 's1', projectId: 'p-a' }),
        // No project to join: this one was, and stays, private to its session.
        old('loose', { sessionId: 'loner', sessionBound: true, sourceTurn: 'turn-2' }),
      ],
      edges: [{ fromId: 'plain', toId: 'bound', type: 'supports' }],
    }), 'utf8');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const open = () => new MemoryManager({
    persistence: new MemoryPersistence(file),
    resolveSessionProject: (id) => projects[id] ?? null,
  });

  it('are ordinary memories of their project, unchanged otherwise, and stay so on disk', () => {
    const manager = open();
    expect(manager.getRecord('bound')).toEqual(old('bound', { sessionId: 's1', projectId: 'p-a' }));
    expect(manager.listRecordsForSession('s2').map((record) => record.id)).toEqual(['bound', 'plain']);
    expect(manager.searchForSession('s2', 'bound').hits.map((hit) => hit.id)).toContain('bound');
    expect(manager.getForSession('s2', 'plain', 1)!.entries.map((entry) => entry.id)).toEqual(['plain', 'bound']);
    expect(manager.listProjectRecords('p-a').map((record) => record.id)).toEqual(['bound', 'plain']);
    expect(manager.listRecordsForSession('x')).toEqual([]);
    expect(manager.listRecordsForSession('s2').map((record) => record.id)).not.toContain('loose');
    expect(manager.getRecordForSession('loner', 'loose')?.id).toBe('loose');

    manager.updateForSession('s2', 'plain', { content: 'edited' });
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { records: Array<Record<string, unknown>> };
    expect(stored.records.map((record) => record.id)).toEqual(['bound', 'plain', 'loose']);
    for (const record of stored.records) {
      expect(record).not.toHaveProperty('sessionBound');
      expect(record).not.toHaveProperty('sourceTurn');
    }
  });

  it('do not become purgeable: closing their session or pruning orphans keeps every project memory', () => {
    const manager = open();
    expect(manager.purgeSession('s1')).toBe(0);
    expect(manager.pruneOrphanedSessions(new Set(['loner']))).toBe(0);
    expect(manager.listRecords().map((record) => record.id)).toEqual(['bound', 'plain', 'loose']);

    // The project-less one follows its session, exactly as it did while bound.
    expect(manager.purgeSession('loner')).toBe(1);
    expect(open().listRecords().map((record) => record.id)).toEqual(['bound', 'plain']);
  });
});

describe('MemoryManager idea memories', () => {
  function ideaManager() {
    let nextId = 0;
    let now = 100;
    const projects: Record<string, string | null> = {
      writer: 'project-a', reader: 'project-a', other: 'project-b', projectless: null,
    };
    const manager = new MemoryManager({
      persist: () => {},
      now: () => now,
      idFactory: () => `idea-${++nextId}`,
      resolveSessionProject: (sessionId) => projects[sessionId] ?? null,
    });
    return { manager, setNow: (value: number) => { now = value; } };
  }

  it('creates project-scoped ideas as seeds and refuses projectless ideas', () => {
    const { manager } = ideaManager();
    const idea = manager.createForSession('writer', {
      kind: 'idea', ideaStage: 'seed', tldr: 'Investigate the charger warning', content: 'The warning is unexplained in field logs.',
    });

    expect(idea).toMatchObject({ kind: 'idea', ideaStage: 'seed', projectId: 'project-a' });
    expect(() => manager.create({ kind: 'idea', tldr: 'No project', content: '' })).toThrow(/project-scoped session/i);
    expect(() => manager.createForSession('projectless', { kind: 'idea', tldr: 'No project', content: '' }))
      .toThrow(/project-scoped session/i);
  });

  it('enforces the UTF-8 byte limit for ideas while leaving ordinary memories unchanged', () => {
    const { manager } = ideaManager();
    const exactLimit = 'é'.repeat(4096);
    const idea = manager.createForSession('writer', { kind: 'idea', tldr: 'Exact boundary', content: exactLimit });

    expect(new TextEncoder().encode(idea.content)).toHaveLength(8192);
    expect(() => manager.createForSession('writer', {
      kind: 'idea', tldr: 'Over boundary', content: `${exactLimit}x`,
    })).toThrow(/8192 UTF-8 bytes/i);
    expect(() => manager.updateForSession('writer', idea.id, { content: `${exactLimit}x` }))
      .toThrow(/8192 UTF-8 bytes/i);
    expect(manager.getRecord(idea.id)?.content).toBe(exactLimit);
    expect(manager.createForSession('writer', { tldr: 'Ordinary long memory', content: `${exactLimit}x` }).content)
      .toHaveLength(4097);
  });

  it('requires new ideas and memory-to-idea conversions to start at seed', () => {
    const { manager } = ideaManager();

    expect(() => manager.createForSession('writer', {
      kind: 'idea', ideaStage: 'growing', tldr: 'Prematurely growing', content: 'Evidence',
    })).toThrow(/new ideas must start at stage seed/i);
    expect(() => manager.createForSession('writer', {
      kind: 'idea', ideaStage: 'rejected', tldr: 'Prematurely rejected', content: 'Evidence',
    })).toThrow(/new ideas must start at stage seed/i);

    const ordinary = manager.createForSession('writer', { tldr: 'Ordinary observation', content: 'Evidence' });
    expect(() => manager.updateForSession('writer', ordinary.id, {
      kind: 'idea', ideaStage: 'growing',
    })).toThrow(/new ideas must start at stage seed/i);
    expect(manager.getRecord(ordinary.id)?.kind).toBeUndefined();

    const seeded = manager.updateForSession('writer', ordinary.id, { kind: 'idea', ideaStage: 'seed' });
    expect(seeded).toMatchObject({ kind: 'idea', ideaStage: 'seed' });
    expect(manager.updateForSession('writer', seeded!.id, { ideaStage: 'growing' }))
      .toMatchObject({ kind: 'idea', ideaStage: 'growing' });
  });

  it('tracks text expansion timestamps, validates stages, and keeps rejected ideas terminal', () => {
    const { manager, setNow } = ideaManager();
    const idea = manager.createForSession('writer', { kind: 'idea', tldr: 'An observation', content: 'Evidence' });
    const stageOnly = manager.updateForSession('writer', idea.id, { ideaStage: 'growing' })!;

    expect(stageOnly.lastExpandedAt).toBeUndefined();
    setNow(200);
    const expanded = manager.updateForSession('writer', idea.id, { content: 'More evidence' })!;
    expect(expanded.lastExpandedAt).toBe(200);
    setNow(300);
    const renamed = manager.updateForSession('writer', idea.id, { tldr: 'A clearer observation' })!;
    expect(renamed.lastExpandedAt).toBe(300);
    expect(() => manager.updateForSession('writer', idea.id, { ideaStage: 'unknown' as any })).toThrow(/ideaStage/i);

    manager.updateForSession('writer', idea.id, { ideaStage: 'rejected' });
    expect(() => manager.updateForSession('writer', idea.id, { ideaStage: 'seed' })).toThrow(/terminal/i);
    expect(manager.getRecord(idea.id)?.ideaStage).toBe('rejected');
  });

  it('refuses close matches to rejected ideas within the same project only', () => {
    const { manager } = ideaManager();
    const rejected = manager.createForSession('writer', {
      kind: 'idea',
      tldr: 'Charger RS485 requires 9600 baud setting', content: 'Rejected after review.',
    });
    manager.updateForSession('writer', rejected.id, { ideaStage: 'rejected' });

    expect(() => manager.createForSession('writer', {
      kind: 'idea',
      tldr: 'RS485 charger requires 9600 baud setting resistor baseline threshold thermal',
      content: 'A close restatement at the 0.6 Jaccard boundary.',
    })).toThrow(rejected.id);

    const unrelated = manager.createForSession('writer', {
      kind: 'idea', tldr: 'Garden irrigation uses moisture sensors', content: 'Independent observation.',
    });
    const otherProject = manager.createForSession('other', {
      kind: 'idea', tldr: 'Charger RS485 requires 9600 baud setting', content: 'Different project.',
    });
    const ordinary = manager.createForSession('writer', {
      tldr: 'Charger RS485 requires 9600 baud setting', content: 'Body',
    });

    expect(unrelated.kind).toBe('idea');
    expect(otherProject.kind).toBe('idea');
    expect(() => manager.updateForSession('writer', ordinary.id, { kind: 'idea' })).toThrow(rejected.id);
    expect(manager.getRecord(ordinary.id)?.kind).toBeUndefined();
  });

  it('filters explicit list and search by kind while retaining ID-based get and ordinary similar results', () => {
    const { manager } = ideaManager();
    const ordinary = manager.createForSession('writer', { tldr: 'Violet kite finding', content: 'Shared topic.' });
    const idea = manager.createForSession('writer', { kind: 'idea', tldr: 'Violet kite observation', content: 'Shared topic.' });

    expect(manager.listRecordsForSession('writer')).toHaveLength(2);
    expect(manager.listRecordsForSession('writer', { kind: 'idea' }).map((record) => record.id)).toEqual([idea.id]);
    expect(manager.searchForSession('writer', 'kite').hits.map((hit) => hit.id)).toContain(idea.id);
    expect(manager.searchForSession('writer', 'kite', { kind: 'idea' }).hits.map((hit) => hit.id)).toEqual([idea.id]);
    expect(manager.getRecordForSession('writer', idea.id)?.kind).toBe('idea');
    expect(manager.similarForSession('writer', ordinary.id, 5)).toEqual([]);
    expect(manager.similarForSession('writer', idea.id, 5)).toEqual([]);
  });
});
