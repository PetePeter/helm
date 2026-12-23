import { describe, it, expect, beforeEach } from 'vitest';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import type { Artifact } from '../src/types/artifact.js';

/** Deterministic increasing clock. Each read returns the next value. */
function makeClock(start = 1000, step = 10): () => number {
  let t = start;
  return () => {
    const v = t;
    t += step;
    return v;
  };
}

describe('ArtifactManager — drafts', () => {
  let manager: ArtifactManager;
  let persisted: Record<string, Artifact[]> | null;
  let changed: Array<{ sessionId: string; ids: string[] }>;
  let revealed: string[];

  beforeEach(() => {
    persisted = null;
    changed = [];
    revealed = [];
    manager = new ArtifactManager((all) => { persisted = all; }, makeClock());
    manager.on('artifact:changed', (sessionId: string, ids: string[]) => changed.push({ sessionId, ids }));
    manager.on('artifact:reveal', (_sessionId: string, id: string) => revealed.push(id));
  });

  it('commits a draft as exactly one version and clears it', () => {
    const art = manager.create('s1', 'Report', 'markdown', 'v1');
    manager.setDraft(art.id, 'typing');
    revealed = [];

    const committed = manager.commitDraft(art.id, 'final');

    expect(committed?.versions.map(v => v.content)).toEqual(['v1', 'final']);
    expect(committed?.draft).toBeUndefined();
    expect(revealed).toEqual([art.id]);
    expect(persisted!.s1[0].draft).toBeUndefined();
  });

  // The agent appending a version must not eat what the user is still typing.
  it('keeps the draft when a version is appended by someone else', () => {
    const art = manager.create('s1', 'Report', 'markdown', 'v1');
    manager.setDraft(art.id, 'typing');

    manager.update(art.id, 'agent v2');

    expect(manager.get(art.id)!.draft?.content).toBe('typing');
  });
});

describe('ArtifactManager', () => {
  let persisted: Record<string, Artifact[]> | null;
  let persistCalls: number;
  let manager: ArtifactManager;
  let clock: () => number;

  const capturePersist = (all: Record<string, Artifact[]>) => {
    persistCalls += 1;
    persisted = all;
  };

  beforeEach(() => {
    persisted = null;
    persistCalls = 0;
    clock = makeClock();
    manager = new ArtifactManager(capturePersist, clock);
  });

  it('deleteAllForSession()/clearSession() removes only that session', () => {
    manager.create('s1', 'A', 'markdown', '1');
    manager.create('s1', 'B', 'markdown', '2');
    manager.create('s2', 'C', 'markdown', '3');

    manager.deleteAllForSession('s1');
    expect(manager.count('s1')).toBe(0);
    expect(manager.count('s2')).toBe(1);

    manager.create('s3', 'D', 'markdown', '4');
    manager.clearSession('s3');
    expect(manager.count('s3')).toBe(0);
    expect(manager.count('s2')).toBe(1);
  });

  it('exportAll/importAll round-trips artifacts', () => {
    const manifesto = manager.create('s1', 'A', 'markdown', '1');
    manager.setIntent(manifesto.id, 'manifesto');
    manager.create('s2', 'B', 'html', '2');
    const exported = manager.exportAll();

    const fresh = new ArtifactManager(undefined, makeClock());
    fresh.importAll(exported);
    expect(fresh.count('s1')).toBe(1);
    expect(fresh.count('s2')).toBe(1);
    expect(fresh.getForSession('s1')[0].versions[0].content).toBe('1');
    expect(fresh.get(manifesto.id)?.intent).toBe('manifesto');
  });

  it('imports legacy artifacts without intent as normal', () => {
    const fresh = new ArtifactManager(undefined, makeClock());
    fresh.importAll({ s1: [{
      id: 'legacy', sessionId: 's1', title: 'Old', kind: 'markdown',
      versions: [{ version: 1, content: 'old', createdAt: 1 }], createdAt: 1, updatedAt: 1,
    }] });
    expect(fresh.get('legacy')?.intent).toBe('normal');
    expect(fresh.getManifestosForSession('s1')).toEqual([]);
  });

  it('deleteAllForSession() invokes onDelete for every artifact', () => {
    const deletedIds: string[] = [];
    const onDeleteManager = new ArtifactManager(capturePersist, clock, (id) => deletedIds.push(id));
    const first = onDeleteManager.create('s1', 'A', 'markdown', 'x');
    const second = onDeleteManager.create('s1', 'B', 'markdown', 'y');

    onDeleteManager.deleteAllForSession('s1');

    expect(deletedIds).toEqual([first.id, second.id]);
  });

  describe('copySession()', () => {
    it('copies every artifact to the target under new ids, keeping versions and leaving the source alone', () => {
      const report = manager.create('s1', 'Report', 'markdown', '# v1');
      manager.update(report.id, '# v2');
      manager.create('s1', 'Page', 'html', '<p>hi</p>');
      const events: Array<[string, string[]]> = [];
      manager.on('artifact:changed', (sid: string, ids: string[]) => events.push([sid, ids]));

      const pairs = manager.copySession('s1', 's2');

      const copies = manager.getForSession('s2');
      expect(copies).toHaveLength(2);
      expect(pairs.map(p => p.to).sort()).toEqual(copies.map(c => c.id).sort());
      for (const { from, to } of pairs) {
        const original = manager.get(from)!;
        const copy = manager.get(to)!;
        expect(to).not.toBe(from);
        expect(copy).toMatchObject({ sessionId: 's2', title: original.title, kind: original.kind });
        expect(copy.versions.map(v => v.content)).toEqual(original.versions.map(v => v.content));
        expect(original.sessionId).toBe('s1');
      }
      expect(manager.count('s1')).toBe(2);
      expect(Object.keys(persisted!).sort()).toEqual(['s1', 's2']);
      expect(events).toHaveLength(1);
      expect(events[0][0]).toBe('s2');
      expect([...events[0][1]].sort()).toEqual(copies.map(c => c.id).sort());
    });

    it('points copied content at the new artifact id, so attachment paths follow the copy', () => {
      const original = manager.create('s1', 'Shots', 'markdown', 'placeholder');
      manager.update(original.id, `![a](C:/cfg/artifact-attachments/${original.id}/img.png)`);

      const [{ to }] = manager.copySession('s1', 's2');

      const copy = manager.get(to)!;
      expect(copy.versions[1].content).toBe(`![a](C:/cfg/artifact-attachments/${to}/img.png)`);
      expect(copy.versions[0].content).toBe('placeholder');
    });
  });
});

describe('ArtifactManager — pruneKind', () => {
  let manager: ArtifactManager;
  let deleted: string[];

  beforeEach(() => {
    deleted = [];
    manager = new ArtifactManager(undefined, makeClock(), (id) => deleted.push(id));
  });

  it('keeps the newest N of a kind and deletes the older ones', () => {
    const ids = [0, 1, 2, 3].map(i => manager.create('s1', `snap ${i}`, 'compact', `c${i}`).id);

    manager.pruneKind('s1', 'compact', 3);

    const left = manager.getForSession('s1').map(a => a.id);
    expect(left).toHaveLength(3);
    expect(left).not.toContain(ids[0]);
  });

  it('does not touch another session', () => {
    for (let i = 0; i < 4; i++) manager.create('s2', 'snap', 'compact', `c${i}`);
    for (let i = 0; i < 4; i++) manager.create('s1', 'snap', 'compact', `c${i}`);

    manager.pruneKind('s1', 'compact', 3);

    expect(manager.count('s2')).toBe(4);
  });

  it('fires onDelete for each pruned artifact so attachments are cleaned', () => {
    const ids = [0, 1, 2, 3, 4].map(i => manager.create('s1', 'snap', 'compact', `c${i}`).id);

    manager.pruneKind('s1', 'compact', 3);

    expect(deleted.sort()).toEqual([ids[0], ids[1]].sort());
  });
});
