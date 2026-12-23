/**
 * Stores written by other versions: retired fields go, whatever they hold, and
 * no memory, text or unknown field goes with them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { HelmMemoryService } from '../src/mcp/services/helm-memory-service.js';
import { MemoryAttachmentManager } from '../src/session/memory-attachment-manager.js';
import { MemoryManager } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';

const RETIRED = ['ideaStage', 'lastExpandedAt', 'sessionBound', 'sourceTurn', 'createdAtEpoch'];
const STAGES = ['seed', 'growing', 'suggested', 'accepted', 'rejected', 'no-such-stage', '', null, 7, { nested: true }];
const EXTENSION = { future: { keep: [1, 2] }, note: 'from another version' };

type Stored = Record<string, unknown> & { id: string; tldr: string; content: string };

describe('memory fields of other versions', () => {
  let root: string;
  let file: string;
  let manager: MemoryManager;

  const old = (id: string, extra: Record<string, unknown> = {}): Stored => ({
    id, sessionId: 's1', projectId: 'p-a', tldr: `${id} summary`, content: `${id} text`,
    createdAt: 1, updatedAt: 2, attachments: [], ...extra,
  });
  const envelope = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const stored = () => (JSON.parse(readFileSync(file, 'utf8')) as { records: Stored[] }).records;
  const open = (records: Stored[]) => {
    writeFileSync(file, JSON.stringify({ version: 2, records, edges: [], projectEpochs: 'junk' }), 'utf8');
    manager = new MemoryManager({
      persistence: new MemoryPersistence(file),
      attachmentManager: new MemoryAttachmentManager(join(root, 'attachments'), join(root, 'temp')),
      resolveSessionProject: () => 'p-a',
    });
  };

  beforeEach(() => {
    root = makeTempRoot('helm-memory-retired-');
    file = join(root, 'memories.json');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps every idea with its text, whatever stage it was in', () => {
    const ideas = STAGES.map((ideaStage, index) =>
      old(`idea-${index}`, { kind: 'idea', ideaStage, lastExpandedAt: index % 2 ? 'junk' : 42 }));
    // A stage without the kind used to make the whole store unreadable.
    open([...ideas, old('fact', { ideaStage: 'seed', lastExpandedAt: null })]);

    manager.createForSession('s1', { tldr: 'new', content: 'forces a save' });

    const expected = [...ideas.map((idea) => old(idea.id, { kind: 'idea' })), old('fact')];
    expect(manager.listRecords().slice(0, -1)).toEqual(expected);
    expect(stored().slice(0, -1)).toEqual(expected);
    expect(envelope()).not.toHaveProperty('projectEpochs');
  });

  it('writes unknown fields back after every kind of change', () => {
    open([old('a', { ...EXTENSION, ...Object.fromEntries(RETIRED.map((field) => [field, true])) }), old('b')]);
    const changes: Array<[string, () => unknown]> = [
      ['update', () => manager.updateForSession('s1', 'a', { content: 'edited' })],
      ['link', () => manager.linkForSession('s1', 'a', 'b')],
      ['set aside', () => manager.setDormantForSession('s1', 'a', true)],
      ['wake', () => manager.readForSession('s1', 'a')],
      ['read', () => manager.getRecordForSession('s2', 'a')],
      ['attach', () => manager.addAttachmentForSession('s1', 'a', { filename: 'x.txt', content: Buffer.from('x') })],
      ['delete another', () => manager.delete('b')],
    ];
    for (const [name, change] of changes) {
      expect(change(), name).toBeTruthy();
      const record = stored().find((item) => item.id === 'a')!;
      expect(record, name).toMatchObject(EXTENSION);
      for (const field of RETIRED) expect(record, name).not.toHaveProperty(field);
    }
    expect(stored()[0]!.content).toBe('edited');
  });

  it('never returns unknown fields from the memory tools', () => {
    open([old('a', EXTENSION)]);
    const service = new HelmMemoryService(manager, new MemoryAttachmentManager(join(root, 'attachments'), join(root, 'temp')));
    const replies = [
      service.getMemory('s1', 'a'),
      service.listMemorySummaries('s1'),
      service.updateMemory('s1', 'a', { content: 'edited' }),
      service.searchMemories('s1', 'summary'),
      service.exportMemories('s1', 'json'),
      service.graphAllMemories('s1'),
    ];
    for (const reply of replies) {
      expect(JSON.stringify(reply)).toContain('a summary');
      expect(JSON.stringify(reply)).not.toMatch(/future|from another version/);
      expect(JSON.stringify(structuredClone(reply))).not.toMatch(/future|from another version/);
    }
  });
});
