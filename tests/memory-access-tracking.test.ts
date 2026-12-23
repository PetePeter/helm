/**
 * Access tracking, sorted listing, and literal-search case folding.
 *
 * These three exist to make trimming possible: you cannot decide what to forget
 * without knowing what was last read, and you cannot find what to forget if the
 * search only matches the casing you happened to type.
 */

import { describe, expect, it } from 'vitest';
import { MemoryManager } from '../src/session/memory-manager.js';
import type { MemoryState } from '../src/types/memory.js';

const SESSION = 'session-a';

/** A manager whose clock advances one tick per read, so orderings are decidable. */
function makeManager(startAt = 1000) {
  let clock = startAt;
  let sequence = 0;
  const manager = new MemoryManager({
    persist: () => {},
    now: () => clock,
    idFactory: () => `m${++sequence}`,
  });
  return {
    manager,
    tick: (to: number) => { clock = to; },
  };
}

describe('literal search is case-insensitive', () => {
  // The exact regression: content holds `prepareDeploy.py`, the natural query
  // is lowercase `deploy`, and it used to return nothing.
  it('matches content regardless of case', () => {
    const { manager } = makeManager();
    manager.createForSession(SESSION, {
      tldr: 'Helm release flow',
      content: 'prepareDeploy.py bumps the version, sendDeploy.py publishes it.',
    });

    const result = manager.searchForSession(SESSION, 'deploy');

    expect(result.hits).toHaveLength(1);
  });
});

describe('access tracking', () => {
  it('stamps lastAccessedAt on read', () => {
    const { manager, tick } = makeManager();
    const created = manager.createForSession(SESSION, { tldr: 'a', content: 'body' });
    expect(created.lastAccessedAt).toBeUndefined();

    tick(2000);
    manager.getRecordForSession(SESSION, created.id);

    expect(manager.getRecordForSession(SESSION, created.id)!.lastAccessedAt).toBe(2000);
  });

  // A trim signal must not look like an edit, or every read would make a
  // memory appear freshly authored and defeat sorting by updatedAt.
  it('never advances updatedAt', () => {
    const { manager, tick } = makeManager();
    const created = manager.createForSession(SESSION, { tldr: 'needle', content: 'body' });

    tick(4000);
    manager.getRecordForSession(SESSION, created.id);

    expect(manager.getRecordForSession(SESSION, created.id)!.updatedAt).toBe(1000);
  });

  it('loads legacy records that predate the fields', () => {
    const legacy: MemoryState = {
      records: [{
        id: 'old', sessionId: SESSION, tldr: 'legacy', content: 'body',
        createdAt: 1, updatedAt: 1, attachments: [],
      }],
      edges: [],
    };
    const manager = new MemoryManager({
      persist: () => {},
      persistence: { load: () => ({ state: legacy }), save: () => {} } as never,
    });

    const listed = manager.listRecordsForSession(SESSION);
    expect(listed).toHaveLength(1);
    expect(listed[0].lastAccessedAt).toBeUndefined();
  });
});

describe('sorted listing', () => {
  function seed() {
    const { manager, tick } = makeManager();
    tick(100);
    const first = manager.createForSession(SESSION, { tldr: 'first needle', content: 'body' });
    tick(200);
    const second = manager.createForSession(SESSION, { tldr: 'second', content: 'body' });
    tick(300);
    const third = manager.createForSession(SESSION, { tldr: 'third', content: 'body' });
    return { manager, tick, first, second, third };
  }

  // The trap: an unset timestamp read as 0 would make never-touched memories
  // look like the oldest things in the store — exactly what a trim deletes.
  it('sorts never-accessed records last, not first', () => {
    const { manager, tick, second } = seed();
    tick(600);
    manager.getRecordForSession(SESSION, second.id);

    const oldestFirst = manager.listRecordsForSession(SESSION, { sortBy: 'accessed', order: 'asc' });

    expect(oldestFirst[0].id).toBe(second.id);
    expect(oldestFirst.slice(1).every((r) => r.lastAccessedAt === undefined)).toBe(true);
  });
});
