/**
 * ArtifactStore through the real ArtifactManager, on real temp directories.
 *
 * Regression for: every artifact change re-serialised and synchronously
 * rewrote the whole artifacts.yaml (41 MB, 1.4-1.7 s per change on the main
 * thread). Storage is now per session / per artifact, written behind a
 * coalescing window, atomically, and flushed on quit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ArtifactStore, storageName } from '../src/session/artifact-store.js';
import { openArtifactStorage } from '../src/session/artifact-migration.js';
import { atomicWriteFile } from '../src/session/persistence-utils.js';
import { makeTempRoot } from './helpers/temp-root.js';

interface Opened { manager: ArtifactManager; store: ArtifactStore }

let root: string;
let artifactsDir: string;
let clock: number;

function open(coalesceMs = 20): Opened {
  const { store, artifacts } = openArtifactStorage({
    dir: artifactsDir,
    legacyFile: join(root, 'artifacts.yaml'),
    coalesceMs,
  });
  const manager = new ArtifactManager(
    (all, change) => store!.record(all, change),
    () => ++clock,
    undefined,
    store!,
  );
  manager.importAll(artifacts);
  return { manager, store: store! };
}

/** A fresh reader of what is on disk right now. */
function reload(): ArtifactManager {
  const { artifacts } = openArtifactStorage({ dir: artifactsDir, legacyFile: join(root, 'artifacts.yaml') });
  const manager = new ArtifactManager();
  manager.importAll(artifacts);
  return manager;
}

const artifactPath = (sessionId: string, artifactId: string, file: string): string =>
  join(artifactsDir, storageName(sessionId), storageName(artifactId), file);

beforeEach(() => {
  root = makeTempRoot('helm-artifact-store-');
  artifactsDir = join(root, 'artifacts');
  clock = 1_000;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('ArtifactStore layout and round trip', () => {
  it('stores one folder per session and artifact, one file per version', async () => {
    const { manager } = open();
    const md = manager.create('sess-a', 'Plan', 'markdown', 'v1 body');
    manager.update(md.id, 'v2 body');
    const html = manager.create('sess-a', 'Page', 'html', '<p>hi</p>');
    const other = manager.create('sess-b', 'Other', 'markdown', 'x');
    await manager.flushPersist();

    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(true);
    expect(readFileSync(artifactPath('sess-a', md.id, 'v1.md'), 'utf8')).toBe('v1 body');
    expect(readFileSync(artifactPath('sess-a', md.id, 'v2.md'), 'utf8')).toBe('v2 body');
    expect(readFileSync(artifactPath('sess-a', html.id, 'v1.html'), 'utf8')).toBe('<p>hi</p>');
    expect(existsSync(artifactPath('sess-b', other.id, 'meta.json'))).toBe(true);
    expect(readdirSync(artifactsDir).filter(name => name !== 'layout.json').sort()).toEqual(['sess-a', 'sess-b']);
  });

  it('reads back identical ids, versions, content, metadata, drafts and order', async () => {
    const { manager } = open();
    const first = manager.create('s1', 'Manifesto', 'markdown', 'one', 'manual', undefined, 'manifesto');
    manager.update(first.id, 'two');
    manager.update(first.id, 'three');
    const second = manager.create('s1', 'Snapshot', 'compact', '# snap');
    manager.setDraft(second.id, 'half-written');
    manager.rename(first.id, 'Renamed');
    manager.create('s2', 'Page', 'html', '<b>x</b>', 'ai');
    await manager.flushPersist();

    const back = reload();
    expect(back.exportAll()).toEqual(manager.exportAll());
    expect(back.getForSession('s1').map(a => a.id).sort()).toEqual([first.id, second.id].sort());
    // Creation order is part of the data (manifesto delivery order depends on it).
    expect(back.getManifestosForSession('s1').map(m => m.id)).toEqual([first.id]);
    expect(back.exportAll().s1.map(a => a.id)).toEqual([first.id, second.id]);
  });

  it('a new version writes one new body and the meta — earlier bodies are not rewritten', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'original');
    await manager.flushPersist();
    // Sentinel: if v1 were rewritten it would be back to 'original'.
    writeFileSync(artifactPath('s1', art.id, 'v1.md'), 'SENTINEL');

    manager.update(art.id, 'next');
    await manager.flushPersist();

    expect(readFileSync(artifactPath('s1', art.id, 'v1.md'), 'utf8')).toBe('SENTINEL');
    expect(readFileSync(artifactPath('s1', art.id, 'v2.md'), 'utf8')).toBe('next');
    expect(JSON.parse(readFileSync(artifactPath('s1', art.id, 'meta.json'), 'utf8')).versions).toHaveLength(2);
  });

  it('a draft autosave touches only the draft file, and discarding removes it', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'body');
    await manager.flushPersist();
    const metaBefore = readFileSync(artifactPath('s1', art.id, 'meta.json'), 'utf8');
    writeFileSync(artifactPath('s1', art.id, 'meta.json'), `${metaBefore} `); // would be rewritten if touched

    manager.setDraft(art.id, 'typing');
    await manager.flushPersist();
    expect(readFileSync(artifactPath('s1', art.id, 'meta.json'), 'utf8')).toBe(`${metaBefore} `);
    expect(JSON.parse(readFileSync(artifactPath('s1', art.id, 'draft.json'), 'utf8')).content).toBe('typing');

    manager.discardDraft(art.id);
    await manager.flushPersist();
    expect(existsSync(artifactPath('s1', art.id, 'draft.json'))).toBe(false);
  });

  it('keeps a session without an id, and ids that are unsafe as paths, inside the store', async () => {
    const { manager } = open();
    const bare = manager.create('', 'Global', 'markdown', 'g');
    const evil = manager.create('../../escape', 'Evil', 'markdown', 'e');
    const windows = manager.create('C:\\Windows\\x', 'Win', 'markdown', 'w');
    const reserved = manager.create('con', 'Reserved', 'markdown', 'r');
    await manager.flushPersist();

    const entries = readdirSync(artifactsDir).filter(name => name !== 'layout.json');
    expect(entries).toContain('_unscoped');
    expect(entries.every(name => /^[a-z0-9_-]+$/.test(name))).toBe(true);
    expect(existsSync(join(root, '..', 'escape'))).toBe(false);

    const back = reload();
    for (const art of [bare, evil, windows, reserved]) {
      expect(back.get(art.id)?.sessionId).toBe(art.sessionId);
      expect(back.get(art.id)?.versions[0].content).toBe(art.versions[0].content);
    }
  });
});

describe('ArtifactStore lazy version bodies', () => {
  it('reads a body from disk the first time it is used, not at startup', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'on disk');
    manager.update(art.id, 'second');
    await manager.flushPersist();

    // Changed AFTER the store was written and BEFORE it is first read: only a
    // lazy loader can see this.
    writeFileSync(artifactPath('s1', art.id, 'v1.md'), 'edited behind its back');
    const back = reload();
    expect(back.get(art.id)!.versions[0].content).toBe('edited behind its back');
    expect(back.get(art.id)!.versions[1].content).toBe('second');
  });

  it('survives a missing body: empty content, no throw, and nothing is overwritten', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'gone soon');
    await manager.flushPersist();
    rmSync(artifactPath('s1', art.id, 'v1.md'));

    const back = reload();
    expect(back.get(art.id)!.versions[0].content).toBe('');
    expect(() => JSON.stringify(back.exportAll())).not.toThrow();
  });

  it('serialises like plain data (what IPC and MCP do with an artifact)', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'body');
    await manager.flushPersist();
    const cloned = structuredClone(reload().get(art.id));
    expect(cloned?.versions[0]).toEqual({ version: 1, content: 'body', createdAt: art.versions[0].createdAt });
  });
});

describe('ArtifactStore write-behind', () => {
  it('writes nothing on the hot path: the write follows on the next turn, off the caller', async () => {
    const { manager } = open(60_000);
    const art = manager.create('s1', 'Plan', 'markdown', 'body');
    manager.update(art.id, 'next');

    expect(existsSync(artifactsDir)).toBe(false); // nothing written by the call itself
    await manager.flushPersist();
    expect(readFileSync(artifactPath('s1', art.id, 'v2.md'), 'utf8')).toBe('next');
  });

  it('coalesces a burst of updates into a bounded number of writes with the right final state', async () => {
    const { manager, store } = open(40);
    const art = manager.create('s1', 'Plan', 'markdown', 'v1');
    for (let i = 2; i <= 200; i++) manager.update(art.id, `v${i}`);
    for (let i = 0; i < 100; i++) manager.setDraft(art.id, `draft ${i}`);
    await manager.flushPersist();

    expect(store.stats.flushes).toBeLessThanOrEqual(2);
    const back = reload().get(art.id)!;
    expect(back.versions).toHaveLength(200);
    expect(back.versions[199].content).toBe('v200');
    expect(back.draft?.content).toBe('draft 99');
  });

  it('keeps writing after a flush: later changes are picked up by the next window', async () => {
    const { manager, store } = open(25);
    const art = manager.create('s1', 'Plan', 'markdown', 'v1');
    await store.flushNow();
    manager.update(art.id, 'v2');

    // The timer alone, no explicit flush — polled, so a busy machine only makes it slower.
    await vi.waitFor(() => expect(readFileSync(artifactPath('s1', art.id, 'v2.md'), 'utf8')).toBe('v2'), { timeout: 10_000, interval: 20 });
  });

  it('flushPersist on quit lands everything pending before returning, drafts included', async () => {
    const { manager } = open(60_000);
    const art = manager.create('s1', 'Manifesto', 'markdown', 'v1', undefined, undefined, 'manifesto');
    manager.update(art.id, 'v2');
    manager.setDraft(art.id, 'unsaved');
    manager.create('s2', 'Other', 'html', '<i>x</i>');
    await manager.flushPersist();

    const back = reload();
    expect(back.get(art.id)!.versions.map(v => v.content)).toEqual(['v1', 'v2']);
    expect(back.get(art.id)!.draft?.content).toBe('unsaved');
    expect(back.count('s2')).toBe(1);
  });

  it('waits out a write already in flight before writing the rest', async () => {
    const { manager, store } = open(5);
    const art = manager.create('s1', 'Plan', 'markdown', 'v1');
    const inFlight = store.flushNow();
    manager.update(art.id, 'v2');
    await manager.flushPersist();
    await inFlight;

    expect(reload().get(art.id)!.versions.map(v => v.content)).toEqual(['v1', 'v2']);
  });

  it('retries a failed write instead of dropping the change', async () => {
    const { manager } = open(60_000);
    const art = manager.create('s1', 'Plan', 'markdown', 'v1');
    // A FILE where the session folder must go: mkdir fails, so the write does.
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, 's1'), 'in the way');

    await manager.flushPersist();
    expect(existsSync(artifactPath('s1', art.id, 'meta.json'))).toBe(false);

    rmSync(join(artifactsDir, 's1'));
    await manager.flushPersist();
    expect(reload().get(art.id)?.versions[0].content).toBe('v1');
  });
});

describe('ArtifactStore crash safety', () => {
  it('a torn temp file beside the real one is never read as the artifact', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'good');
    await manager.flushPersist();
    // What a process killed mid-write leaves behind.
    writeFileSync(`${artifactPath('s1', art.id, 'meta.json')}.4242.7.tmp`, '{"format":1,"id":"half');
    writeFileSync(`${artifactPath('s1', art.id, 'v1.md')}.4242.8.tmp`, 'tor');

    const back = reload();
    expect(back.get(art.id)?.title).toBe('Plan');
    expect(back.get(art.id)?.versions[0].content).toBe('good');
  });

  it('a directory with no committed meta is skipped, not loaded half-written', async () => {
    const { manager } = open();
    const art = manager.create('s1', 'Plan', 'markdown', 'good');
    await manager.flushPersist();
    // A new version body written, process died before the meta that lists it.
    writeFileSync(artifactPath('s1', art.id, 'v2.md'), 'orphan body');
    mkdirSync(join(artifactsDir, 's1', 'never-committed'), { recursive: true });
    writeFileSync(join(artifactsDir, 's1', 'never-committed', 'v1.md'), 'x');

    const back = reload();
    expect(back.get(art.id)!.versions).toHaveLength(1);
    expect(back.count('s1')).toBe(1);
  });

  it('a failed write leaves the real file untouched and no temp file behind', async () => {
    const dir = join(root, 'atomic');
    mkdirSync(join(dir, 'target'), { recursive: true });
    writeFileSync(join(dir, 'target', 'keep.txt'), 'precious');

    // The target is a non-empty directory, so the final rename cannot succeed.
    await expect(atomicWriteFile(join(dir, 'target'), 'new bytes')).rejects.toThrow();

    expect(readFileSync(join(dir, 'target', 'keep.txt'), 'utf8')).toBe('precious');
    expect(readdirSync(dir)).toEqual(['target']);
  });

  it('replaces an existing file whole', async () => {
    const file = join(root, 'whole.txt');
    writeFileSync(file, 'old');
    await atomicWriteFile(file, 'new');
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('ArtifactStore deletion follows the manager, no more', () => {
  it('deleting one artifact removes that artifact folder only', async () => {
    const { manager } = open();
    const keep = manager.create('s1', 'Keep', 'markdown', 'k');
    const drop = manager.create('s1', 'Drop', 'markdown', 'd');
    await manager.flushPersist();

    manager.delete(drop.id);
    await manager.flushPersist();

    expect(existsSync(artifactPath('s1', drop.id, 'meta.json'))).toBe(false);
    expect(existsSync(artifactPath('s1', keep.id, 'meta.json'))).toBe(true);
  });

  it('clearing a session removes that session folder and leaves the others', async () => {
    const { manager } = open();
    manager.create('gone', 'A', 'markdown', 'a');
    manager.create('gone', 'B', 'markdown', 'b');
    const stays = manager.create('stays', 'C', 'markdown', 'c');
    await manager.flushPersist();

    manager.clearSession('gone');
    await manager.flushPersist();

    expect(existsSync(join(artifactsDir, 'gone'))).toBe(false);
    expect(existsSync(artifactPath('stays', stays.id, 'meta.json'))).toBe(true);
    expect(reload().exportAll()).toEqual({ stays: [expect.objectContaining({ id: stays.id })] });
  });

  it('a durable clear (recycle-bin purge) is on disk before it returns', async () => {
    const { manager } = open(60_000);
    manager.create('gone', 'A', 'markdown', 'a');
    await manager.flushPersist();

    manager.clearSession('gone', true);

    expect(existsSync(join(artifactsDir, 'gone'))).toBe(false);
  });

  it('clearing a session and reusing its id in the same window keeps only the new artifact', async () => {
    const { manager } = open(60_000);
    manager.create('s1', 'Old', 'markdown', 'old');
    await manager.flushPersist();

    manager.clearSession('s1');
    const fresh = manager.create('s1', 'New', 'markdown', 'new');
    await manager.flushPersist();

    expect(reload().exportAll()).toEqual({ s1: [expect.objectContaining({ id: fresh.id, title: 'New' })] });
  });

  it('pruneKind (compaction snapshots) removes the pruned folders and keeps the newest', async () => {
    const { manager } = open();
    const ids = [1, 2, 3, 4, 5].map(i => manager.create('s1', 'Compaction snapshot', 'compact', `snap ${i}`).id);
    manager.pruneKind('s1', 'compact', 3);
    await manager.flushPersist();

    expect(ids.map(id => existsSync(artifactPath('s1', id, 'meta.json')))).toEqual([false, false, true, true, true]);
  });
});
