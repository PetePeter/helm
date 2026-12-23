/** A disputed pair: which links mark one, everything that settles it, and what the file keeps. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { MemoryManager, type CreateMemoryInput } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';

const EVIDENCE = { quote: 'seen', source: 'log' };

describe('disputed notes', () => {
  let root: string;
  let file: string;
  let manager: MemoryManager;
  let a: string;
  let b: string;

  const open = () => {
    manager = new MemoryManager({
      persistence: new MemoryPersistence(file),
      resolveSessionProject: (id) => (id === 'stranger' ? 'other' : 'project'),
      isProjectShared: () => true,
    });
  };
  const fact = (tldr: string, session = 's', input: Partial<CreateMemoryInput> = {}) =>
    manager.createForSession(session, { tldr, content: 'why', kind: 'fact', evidence: EVIDENCE, ...input }).id;
  const partners = (id: string) => manager.getRecord(id)?.disputedWith;
  const editFile = (edit: (records: Array<Record<string, unknown>>) => void) => {
    const store = JSON.parse(readFileSync(file, 'utf8')) as { records: Array<Record<string, unknown>> };
    edit(store.records);
    writeFileSync(file, JSON.stringify(store));
    open();
  };

  beforeEach(() => {
    root = makeTempRoot('helm-disputes-');
    file = join(root, 'memories.json');
    open();
    a = fact('it stops');
    b = fact('it runs on');
    manager.linkForSession('s', b, a, 'contradicts');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('marks both notes, and keeps that across a reload', () => {
    open();
    expect([partners(a), partners(b)]).toEqual([[b], [a]]);
    expect(manager.listRecordsForSession('s')).toHaveLength(2);
  });

  it('marks nothing when a note is unchecked or in another project; the link itself stays', () => {
    const guess = fact('perhaps', 's', { kind: 'guess', evidence: undefined });
    const foreign = fact('elsewhere it stops', 'stranger');
    expect(manager.linkForSession('s', guess, a, 'contradicts')).toBe(true);
    expect(manager.linkForSession('s', a, foreign, 'contradicts')).toBe(true);
    expect(partners(guess)).toBeUndefined();
    expect(partners(foreign)).toBeUndefined();
    expect(partners(a)).toEqual([b]);
  });

  it.each<[string, () => void]>([
    ['correcting one', () => manager.updateForSession('s', a, { tldr: 'it stops asleep', evidence: EVIDENCE })],
    ['stepping one down', () => manager.updateForSession('s', b, { kind: 'guess' })],
    ['narrowing the scope of one', () => manager.updateForSession('s', b, { scope: 'on mains power' })],
    ['deleting one', () => manager.deleteForSession('s', a)],
    ['removing the link', () => manager.unlinkForSession('s', b, a)],
    ['changing the link', () => manager.linkForSession('s', b, a, 'supports')],
  ])('is settled on both sides by %s', (_name, settle) => {
    settle();
    expect(partners(a)).toBeUndefined();
    expect(partners(b)).toBeUndefined();
  });

  it('is not settled by new evidence, another link or another settled pair', () => {
    const c = fact('it does both');
    manager.linkForSession('s', c, a, 'contradicts');
    manager.updateForSession('s', a, { evidence: EVIDENCE });
    manager.linkForSession('s', a, b, 'part-of');
    manager.unlinkForSession('s', c, a);
    expect([partners(a), partners(b), partners(c)]).toEqual([[b], [a], undefined]);
  });

  it('can be marked again after a correction, though the link never left', () => {
    manager.updateForSession('s', a, { tldr: 'it stops asleep', evidence: EVIDENCE });
    manager.linkForSession('s', b, a, 'contradicts');
    expect([partners(a), partners(b)]).toEqual([[b], [a]]);
  });

  it('drops a partner that is gone and restores a one-sided mark on load', () => {
    editFile((records) => {
      records.find((record) => record.id === a)!.disputedWith = ['gone', b];
      delete records.find((record) => record.id === b)!.disputedWith;
    });
    expect([partners(a), partners(b)]).toEqual([[b], [a]]);
  });

  it('keeps a broken mark and unknown fields in the file, and the note its kind', () => {
    editFile((records) => Object.assign(records.find((record) => record.id === a)!, { disputedWith: 'soon', fromTomorrow: { x: 1 } }));
    editFile((records) => { delete records.find((record) => record.id === b)!.disputedWith; });
    expect(manager.getRecord(a)?.kind).toBe('fact');
    fact('a later save');
    const record = (JSON.parse(readFileSync(file, 'utf8')) as { records: Array<Record<string, unknown>> }).records.find(({ id }) => id === a);
    expect(record).toMatchObject({ kind: 'fact', disputedWith: 'soon', fromTomorrow: { x: 1 } });
  });
});
