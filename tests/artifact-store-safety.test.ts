/**
 * Data-safety regressions for the per-session artifact store, each one a probe
 * from the independent review reproduced on real temp directories (faults are
 * injected by subclassing the real store, never by mocking it):
 *
 *  - a crash after a failed migration check must never promote a partial store
 *  - a failed removal that is retried must not wipe a newer artifact
 *  - a failed read must not become a permanent empty body (nor be copied)
 *  - an artifact the store could not load must survive its siblings' removal
 *  - a durable clear racing a write in flight must not resurrect the artifact
 *  - deleting an artifact and its attachments is one ordered step
 *  - stray temp files are swept, and only the store's own
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ArtifactStore, storageName, type ArtifactStoreOptions } from '../src/session/artifact-store.js';
import { openArtifactStorage } from '../src/session/artifact-migration.js';
import type { Artifact } from '../src/types/artifact.js';
import { buildLargeStore } from './helpers/large-artifact-store.js';
import { makeTempRoot } from './helpers/temp-root.js';

let root: string;
let artifactsDir: string;
let legacyFile: string;
let clock: number;
const NOW = Date.UTC(2026, 11, 16, 3, 0, 0);

beforeEach(() => {
  root = makeTempRoot('helm-artifact-safety-');
  artifactsDir = join(root, 'artifacts');
  legacyFile = join(root, 'artifacts.yaml');
  clock = 1_000;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The real store with faults on demand: a removal that fails, a write held open. */
class FaultyStore extends ArtifactStore {
  failRemovals = 0;
  gate: Promise<void> | null = null;
  reachedGate = false;

  protected override async removeArtifactDir(path: string): Promise<void> {
    if (this.failRemovals > 0) { this.failRemovals--; throw busy(); }
    return super.removeArtifactDir(path);
  }

  protected override removeArtifactDirSync(path: string): void {
    if (this.failRemovals > 0) { this.failRemovals--; throw busy(); }
    super.removeArtifactDirSync(path);
  }

  protected override async writeAtomic(path: string, data: string): Promise<void> {
    if (this.gate) { this.reachedGate = true; await this.gate; }
    return super.writeAtomic(path, data);
  }
}

function busy(): Error {
  return Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
}

function openFaulty(options: Partial<ArtifactStoreOptions> = {}): { manager: ArtifactManager; store: FaultyStore } {
  const { store, artifacts } = openArtifactStorage({
    dir: artifactsDir,
    legacyFile,
    createStore: (dir, base) => new FaultyStore(dir, { ...base, ...options }),
  });
  const faulty = store as FaultyStore;
  const manager = new ArtifactManager((all, change) => faulty.record(all, change), () => ++clock, undefined, faulty);
  manager.importAll(artifacts);
  return { manager, store: faulty };
}

function reload(): ArtifactManager {
  const { artifacts } = openArtifactStorage({ dir: artifactsDir, legacyFile: join(root, 'none.yaml') });
  const manager = new ArtifactManager();
  manager.importAll(artifacts);
  return manager;
}

const dirOf = (sessionId: string, artifactId: string): string =>
  join(artifactsDir, storageName(sessionId), storageName(artifactId));

// ---------------------------------------------------------------------------

// Real migrations flush every file to the device; a busy machine needs room.
describe('HIGH: a crash after a failed migration check never promotes a partial store', { timeout: 30_000 }, () => {
  function legacy(): { yaml: string; all: Record<string, Artifact[]> } {
    const { all } = buildLargeStore({ sessions: 5, artifacts: 15, manifestoVersions: 6, manifestoVersionBytes: 800, smallVersionBytes: [100, 400] });
    const yaml = YAML.stringify({ artifacts: all });
    writeFileSync(legacyFile, yaml, 'utf8');
    return { yaml, all };
  }

  /** Writes everything, then damages one body: the read-back check must fail. */
  class TamperingStore extends ArtifactStore {
    override importAllSync(all: Record<string, Artifact[]>, marker?: Record<string, unknown>): void {
      super.importAllSync(all, marker);
      const victim = all['session-0'][0];
      writeFileSync(join(this.artifactDir('session-0', victim.id), 'v2.md'), 'tampered');
    }
  }

  const openTampered = () => openArtifactStorage({
    dir: artifactsDir, legacyFile, now: () => NOW, coalesceMs: 10,
    createStore: (dir, options) => new TamperingStore(dir, options),
  });

  it('importAllSync leaves no marker: the data is not authoritative until it has been checked', () => {
    const { all } = legacy();
    const store = new ArtifactStore(artifactsDir);
    store.importAllSync(all, { flush: false });
    expect(store.hasLayout()).toBe(false);
    expect(readdirSync(artifactsDir).length).toBeGreaterThan(0);
  });

  it('the fallback rewrite never writes the marker, even when it completes', async () => {
    const { yaml } = legacy();
    const { store, migration } = openTampered();
    expect(migration.status).toBe('unverified');

    await store!.drain();

    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(false);
    expect(readFileSync(legacyFile, 'utf8')).toBe(yaml);
  });

  it('a rewrite interrupted part-way leaves the legacy file in place, and a restart redoes the migration', async () => {
    const { yaml, all } = legacy();
    const { store, artifacts } = openTampered();
    // Interrupt the fallback rewrite: one session's folder cannot be created.
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, Object.keys(artifacts)[2]), 'in the way');
    await store!.flushNow();
    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(false);

    // Killed here. The restart must trust the legacy file, not the half-written store.
    const restarted = openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });

    expect(restarted.migration.status).toBe('migrated');
    expect(restarted.artifacts).toEqual(YAML.parse(yaml).artifacts);
    expect(Object.values(restarted.artifacts).flat()).toHaveLength(Object.values(all).flat().length);
    expect(existsSync(legacyFile)).toBe(false);
    expect(existsSync(`${legacyFile}.migrated-2026-12-16`)).toBe(true);
  });

  it('a crash between the successful check and the marker leaves the legacy file in place', () => {
    const { yaml } = legacy();
    class CrashBeforeMarker extends ArtifactStore {
      override commitLayout(): void { throw new Error('killed before the marker landed'); }
    }

    const first = openArtifactStorage({
      dir: artifactsDir, legacyFile, now: () => NOW,
      createStore: (dir, options) => new CrashBeforeMarker(dir, options),
    });

    expect(first.migration.status).toBe('unverified');
    expect(readFileSync(legacyFile, 'utf8')).toBe(yaml);
    const again = openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });
    expect(again.migration.status).toBe('migrated');
    expect(again.artifacts).toEqual(YAML.parse(yaml).artifacts);
  });

  it('an ordinary write puts the marker down only after the artifacts are on disk', async () => {
    const { manager, store } = openFaulty();
    const ok = manager.create('good', 'Good', 'markdown', 'g');
    manager.create('stuck', 'Stuck', 'markdown', 's');
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, 'stuck'), 'in the way'); // that artifact cannot be written

    await store.flushNow();
    expect(existsSync(dirOf('good', ok.id))).toBe(true);
    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(false); // the batch was not complete

    rmSync(join(artifactsDir, 'stuck'));
    await store.flushNow();
    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('MED: removals never take out anything the store does not own', () => {
  it('a failed removal that is retried does not wipe an artifact created after the delete', async () => {
    const { manager, store } = openFaulty();
    manager.create('s1', 'Old', 'markdown', 'old');
    await manager.flushPersist();

    store.failRemovals = 1;
    manager.clearSession('s1');
    const fresh = manager.create('s1', 'Fresh', 'markdown', 'precious');
    await store.flushNow(); // the removal fails, the new artifact is written
    await store.flushNow(); // the removal is retried
    await manager.flushPersist();

    expect(existsSync(dirOf('s1', fresh.id))).toBe(true);
    const back = reload();
    expect(back.getForSession('s1').map(a => a.title)).toEqual(['Fresh']);
    expect(back.getForSession('s1')[0].versions[0].content).toBe('precious');
  });

  it('the synchronous (shutdown) path retries a failed removal the same safe way', async () => {
    const { manager, store } = openFaulty();
    manager.create('s1', 'Old', 'markdown', 'old');
    await manager.flushPersist();

    store.failRemovals = 1;
    manager.clearSession('s1');
    const fresh = manager.create('s1', 'Fresh', 'markdown', 'precious');
    await store.flushNow();
    await manager.flushPersist(); // drain: the retry runs synchronously

    expect(reload().getForSession('s1').map(a => a.id)).toEqual([fresh.id]);
  });

  it('an artifact the store could not load survives when its last loaded sibling is deleted', async () => {
    const { manager } = openFaulty();
    const keep = manager.create('s1', 'Loaded', 'markdown', 'a');
    const damaged = manager.create('s1', 'Damaged', 'markdown', 'b');
    await manager.flushPersist();
    writeFileSync(join(dirOf('s1', damaged.id), 'meta.json'), '{ "format": 1, "id": "tru'); // unreadable at startup

    const { manager: second, store } = openFaulty();
    expect(second.count('s1')).toBe(1);
    second.delete(keep.id);
    await store.flushNow();
    await second.flushPersist();

    expect(existsSync(dirOf('s1', damaged.id))).toBe(true);
    expect(readFileSync(join(dirOf('s1', damaged.id), 'v1.md'), 'utf8')).toBe('b');
    expect(existsSync(dirOf('s1', keep.id))).toBe(false);
  });

  it('clearing a session removes its own artifacts and the folder, but not strangers in it', async () => {
    const { manager, store } = openFaulty();
    const a = manager.create('s1', 'A', 'markdown', 'a');
    await manager.flushPersist();
    mkdirSync(join(artifactsDir, 's1', 'someone-elses'), { recursive: true });
    writeFileSync(join(artifactsDir, 's1', 'someone-elses', 'notes.txt'), 'not ours');

    manager.clearSession('s1');
    await store.flushNow();

    expect(existsSync(dirOf('s1', a.id))).toBe(false);
    expect(readFileSync(join(artifactsDir, 's1', 'someone-elses', 'notes.txt'), 'utf8')).toBe('not ours');
  });

  it('an emptied session leaves no folder behind', async () => {
    const { manager, store } = openFaulty();
    const a = manager.create('s1', 'A', 'markdown', 'a');
    await manager.flushPersist();
    manager.delete(a.id);
    await store.flushNow();
    expect(existsSync(join(artifactsDir, 's1'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('MED: a failed read is never remembered as an empty body', () => {
  async function storeWithTwoVersions(): Promise<{ id: string; v1: string }> {
    const { manager } = openFaulty();
    const art = manager.create('s1', 'Manifesto', 'markdown', 'rules of the road', undefined, undefined, 'manifesto');
    manager.update(art.id, 'rules, revised');
    await manager.flushPersist();
    return { id: art.id, v1: join(dirOf('s1', art.id), 'v1.md') };
  }

  it('reads the body again once the file is back', async () => {
    const { id, v1 } = await storeWithTwoVersions();
    const back = reload();
    renameSync(v1, `${v1}.away`);

    expect(back.get(id)!.versions[0].content).toBe(''); // unreadable right now
    renameSync(`${v1}.away`, v1);
    expect(back.get(id)!.versions[0].content).toBe('rules of the road'); // …and not stuck at ''
  });

  it('copySession aborts instead of persisting an empty copy, and works once readable', async () => {
    const { id, v1 } = await storeWithTwoVersions();
    const { manager, store } = openFaulty();
    renameSync(v1, `${v1}.away`);

    expect(() => manager.copySession('s1', 's2')).toThrow(/cannot be read/i);
    await manager.flushPersist();
    expect(manager.count('s2')).toBe(0);
    expect(existsSync(join(artifactsDir, 's2'))).toBe(false);
    expect(store.stats.files).toBe(0);

    renameSync(`${v1}.away`, v1);
    const [pair] = manager.copySession('s1', 's2');
    await manager.flushPersist();
    expect(pair.from).toBe(id);
    expect(reload().get(pair.to)!.versions.map(v => v.content)).toEqual(['rules of the road', 'rules, revised']);
  });

  it('does not inject a manifesto whose latest body cannot be read, and does once it can', async () => {
    const { id } = await storeWithTwoVersions();
    const back = reload();
    const v2 = join(dirOf('s1', id), 'v2.md');
    renameSync(v2, `${v2}.away`);

    expect(back.getManifestosForSession('s1')).toEqual([]);
    renameSync(`${v2}.away`, v2);
    expect(back.getManifestosForSession('s1').map(m => m.content)).toEqual(['rules, revised']);
  });
});

// ---------------------------------------------------------------------------

describe('LOW: a durable clear racing a write in flight does not resurrect the artifact', () => {
  it('does not write back an artifact the flush had not reached yet', async () => {
    const { manager, store } = openFaulty();
    const first = manager.create('s1', 'First', 'markdown', 'v1');
    const second = manager.create('s2', 'Second', 'markdown', 'v1');
    await manager.flushPersist();

    let release!: () => void;
    store.gate = new Promise<void>(resolve => { release = resolve; });
    manager.update(first.id, 'v2'); // one write batch: the first artifact's write is held open…
    manager.update(second.id, 'v2'); // …and this one is still queued behind it
    await vi.waitFor(() => expect(store.reachedGate).toBe(true), { timeout: 5000 });

    manager.clearSession('s2', true); // the purge: removal must be on disk when this returns
    expect(existsSync(join(artifactsDir, 's2'))).toBe(false);

    release();
    await manager.flushPersist();
    expect(existsSync(join(artifactsDir, 's2'))).toBe(false);
    const back = reload();
    expect(back.count('s2')).toBe(0);
    expect(back.get(first.id)!.versions.map(v => v.content)).toEqual(['v1', 'v2']);
  });

  it('does not write back the artifact whose write was held open either', async () => {
    const { manager, store } = openFaulty();
    const art = manager.create('s1', 'A', 'markdown', 'v1');
    await manager.flushPersist();

    let release!: () => void;
    store.gate = new Promise<void>(resolve => { release = resolve; });
    manager.update(art.id, 'v2');
    await vi.waitFor(() => expect(store.reachedGate).toBe(true), { timeout: 5000 });

    manager.clearSession('s1', true);
    release();
    await manager.flushPersist();

    expect(existsSync(join(artifactsDir, 's1'))).toBe(false);
    expect(reload().count('s1')).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe('write timing: only drafts wait', () => {
  it('create, update, rename and delete reach disk without a coalesce window', async () => {
    const { manager } = openFaulty({ coalesceMs: 60_000 });
    const art = manager.create('s1', 'A', 'markdown', 'v1');
    await vi.waitFor(() => expect(existsSync(join(dirOf('s1', art.id), 'meta.json'))).toBe(true), { timeout: 5000 });

    manager.update(art.id, 'v2');
    await vi.waitFor(() => expect(existsSync(join(dirOf('s1', art.id), 'v2.md'))).toBe(true), { timeout: 5000 });

    manager.rename(art.id, 'Renamed');
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(dirOf('s1', art.id), 'meta.json'), 'utf8')).title).toBe('Renamed'), { timeout: 5000 });

    manager.delete(art.id);
    await vi.waitFor(() => expect(existsSync(dirOf('s1', art.id))).toBe(false), { timeout: 5000 });
  });

  it('a draft autosave waits for its window, and a quit still lands it', async () => {
    const { manager } = openFaulty({ coalesceMs: 60_000 });
    const art = manager.create('s1', 'A', 'markdown', 'v1');
    await manager.flushPersist();

    manager.setDraft(art.id, 'typing…');
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(existsSync(join(dirOf('s1', art.id), 'draft.json'))).toBe(false);

    await manager.flushPersist();
    expect(JSON.parse(readFileSync(join(dirOf('s1', art.id), 'draft.json'), 'utf8')).content).toBe('typing…');
  });

  it('a change made while the draft window is open still goes out at once', async () => {
    const { manager } = openFaulty({ coalesceMs: 60_000 });
    const art = manager.create('s1', 'A', 'markdown', 'v1');
    await manager.flushPersist();

    manager.setDraft(art.id, 'typing…');
    manager.update(art.id, 'saved elsewhere');
    await vi.waitFor(() => expect(existsSync(join(dirOf('s1', art.id), 'v2.md'))).toBe(true), { timeout: 5000 });
  });

  it('dispose does not race a write in flight: the rest follows it, and quit still waits for all of it', async () => {
    const { manager, store } = openFaulty({ coalesceMs: 60_000 });
    const art = manager.create('s1', 'A', 'markdown', 'v1');
    await manager.flushPersist();

    let release!: () => void;
    store.gate = new Promise<void>(resolve => { release = resolve; });
    manager.update(art.id, 'v2');
    await vi.waitFor(() => expect(store.reachedGate).toBe(true), { timeout: 5000 });
    manager.setDraft(art.id, 'typed meanwhile');

    manager.dispose();
    expect(existsSync(join(dirOf('s1', art.id), 'draft.json'))).toBe(false); // not written over the running write

    release();
    await manager.flushPersist();
    const back = reload().get(art.id)!;
    expect(back.versions.map(v => v.content)).toEqual(['v1', 'v2']);
    expect(back.draft?.content).toBe('typed meanwhile');
  });

  it('dispose writes what is pending at once and writes through afterwards', async () => {
    const { manager } = openFaulty({ coalesceMs: 60_000 });
    const art = manager.create('s1', 'A', 'markdown', 'v1');
    await manager.flushPersist();
    manager.setDraft(art.id, 'last words');

    manager.dispose();
    expect(JSON.parse(readFileSync(join(dirOf('s1', art.id), 'draft.json'), 'utf8')).content).toBe('last words');

    const late = manager.create('s1', 'Late', 'markdown', 'after dispose');
    expect(existsSync(join(dirOf('s1', late.id), 'meta.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('deleting an artifact and its attachments is one ordered step', () => {
  it('the attachment cleanup runs after the artifact folder is gone, in the same flush', async () => {
    const attachments = new ArtifactAttachmentManager(root);
    const seen: Array<{ ids: string[]; folderGone: boolean }> = [];
    const { manager, store } = openFaulty({
      onRemoved: async ids => {
        seen.push({ ids, folderGone: !existsSync(dirOf('s1', ids[0])) });
        for (const id of ids) attachments.deleteForArtifact(id);
        await attachments.flushNow();
      },
    });
    const art = manager.create('s1', 'A', 'markdown', 'body');
    const file = attachments.add(art.id, { filename: 'a.bin', content: Buffer.from('x') });
    await attachments.flushNow();
    await manager.flushPersist();

    manager.delete(art.id);
    await store.flushNow();

    expect(seen).toHaveLength(1);
    expect(seen[0].ids).toEqual([art.id]);
    expect(seen[0].folderGone).toBe(true);
    // And by the time that flush returned, the index on disk no longer lists it.
    const onDisk = JSON.parse(readFileSync(join(root, 'artifact-attachments', 'index.json'), 'utf8')) as { attachments: Array<{ id: string }> };
    expect(onDisk.attachments.some(a => a.id === file.id)).toBe(false);
  });

  it('a failed artifact removal does not run the attachment cleanup', async () => {
    const removed: string[][] = [];
    const { manager, store } = openFaulty({ onRemoved: ids => { removed.push(ids); } });
    const art = manager.create('s1', 'A', 'markdown', 'body');
    await manager.flushPersist();

    store.failRemovals = 1;
    manager.delete(art.id);
    await store.flushNow();
    expect(removed).toEqual([]);
    await store.flushNow();
    expect(removed).toEqual([[art.id]]);
  });
});

// ---------------------------------------------------------------------------

describe('stray temp files', () => {
  const old = (path: string, ageMs = 60 * 60_000): void => {
    const t = new Date(Date.now() - ageMs);
    utimesSync(path, t, t);
  };

  it('are swept from the store, but only the store\'s own and only when stale', async () => {
    const { manager, store } = openFaulty();
    const art = manager.create('s1', 'A', 'markdown', 'body');
    await manager.flushPersist();
    const dir = dirOf('s1', art.id);
    const stale = [`meta.json.4242.7.tmp`, `v2.md.4242.8.tmp`, `draft.json.4242.9.tmp`];
    for (const name of stale) { writeFileSync(join(dir, name), 'torn'); old(join(dir, name)); }
    writeFileSync(join(dir, 'v3.md.1.1.tmp'), 'being written right now'); // fresh: leave it
    writeFileSync(join(dir, 'notes.txt.1.1.tmp'), 'not ours'); old(join(dir, 'notes.txt.1.1.tmp'));
    writeFileSync(join(dir, 'user-notes.txt'), 'not ours either'); old(join(dir, 'user-notes.txt'));

    await store.sweepStray(); // (startup also sweeps in the background, so the end state is what counts)

    for (const name of stale) expect(existsSync(join(dir, name))).toBe(false);
    expect(existsSync(join(dir, 'v3.md.1.1.tmp'))).toBe(true);
    expect(existsSync(join(dir, 'notes.txt.1.1.tmp'))).toBe(true);
    expect(existsSync(join(dir, 'user-notes.txt'))).toBe(true);
    expect(readFileSync(join(dir, 'meta.json'), 'utf8')).toContain('"title":"A"');
  });

  it('are swept from the attachment store: stale .part files, index temp files and trash', async () => {
    const attachments = new ArtifactAttachmentManager(root);
    const added = attachments.add('art-1', { filename: 'a.bin', content: Buffer.from('x') });
    await attachments.drain();
    const base = join(root, 'artifact-attachments');
    const part = join(base, 'art-1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl.part');
    const live = join(base, 'art-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl.part');
    const tmp = join(base, 'index.json.4242.3.tmp');
    for (const file of [part, live, tmp]) writeFileSync(file, 'partial');
    old(part); old(tmp);
    mkdirSync(join(base, '.trash-left-behind'));
    writeFileSync(join(base, 'art-1', 'keep.txt'), 'not ours'); old(join(base, 'art-1', 'keep.txt'));

    await new ArtifactAttachmentManager(root).sweepStray();

    expect(existsSync(part)).toBe(false);
    expect(existsSync(tmp)).toBe(false);
    expect(existsSync(join(base, '.trash-left-behind'))).toBe(false);
    expect(existsSync(live)).toBe(true); // fresh: a stream may be writing it
    expect(existsSync(join(base, 'art-1', 'keep.txt'))).toBe(true);
    expect(existsSync(join(base, 'art-1', `${added.id}.bin`))).toBe(true);
    expect(statSync(join(base, 'index.json')).isFile()).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('duplicate and stray legacy data', { timeout: 30_000 }, () => {
  it('migrates the same artifact id in two sessions without collapsing them', () => {
    const shared = (sessionId: string, body: string): Artifact => ({
      id: 'shared-id', sessionId, title: `T-${sessionId}`, kind: 'markdown', createdAt: 1, updatedAt: 1,
      versions: [{ version: 1, content: body, createdAt: 1 }],
    });
    const all = { a: [shared('a', 'in a')], b: [shared('b', 'in b')] };
    writeFileSync(legacyFile, YAML.stringify({ artifacts: all }), 'utf8');

    const { artifacts, migration } = openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });

    expect(migration.status).toBe('migrated');
    expect(artifacts.a[0].versions[0].content).toBe('in a');
    expect(artifacts.b[0].versions[0].content).toBe('in b');
  });

  it('keeps the legacy file when one session lists the same artifact id twice (they cannot share a folder)', () => {
    const twin = (title: string): Artifact => ({
      id: 'twin', sessionId: 's', title, kind: 'markdown', createdAt: 1, updatedAt: 1,
      versions: [{ version: 1, content: title, createdAt: 1 }],
    });
    const yaml = YAML.stringify({ artifacts: { s: [twin('first'), twin('second')] } });
    writeFileSync(legacyFile, yaml, 'utf8');

    const { migration, artifacts } = openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });

    expect(migration.status).toBe('unverified');
    expect(readFileSync(legacyFile, 'utf8')).toBe(yaml);
    expect(artifacts.s.map(a => a.title)).toEqual(['first', 'second']);
    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(false);
  });

  it('merges what an older build wrote after migration instead of hiding it', async () => {
    const { all } = buildLargeStore({ sessions: 3, artifacts: 6, manifestoVersions: 3, manifestoVersionBytes: 300, smallVersionBytes: [100, 200] });
    writeFileSync(legacyFile, YAML.stringify({ artifacts: all }), 'utf8');
    const first = openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });
    expect(first.migration.status).toBe('migrated');

    // An older build ran, found no artifacts.yaml, and wrote a fresh one.
    const fromOldBuild: Artifact = {
      id: 'made-by-old-build', sessionId: 'session-0', title: 'Old build report', kind: 'markdown', createdAt: 5, updatedAt: 5,
      versions: [{ version: 1, content: 'written while downgraded', createdAt: 5 }],
    };
    const known = Object.values(first.artifacts).flat()[0];
    writeFileSync(legacyFile, YAML.stringify({ artifacts: {
      'session-0': [{ ...known, title: 'would be a conflict' }, fromOldBuild],
    } }), 'utf8');

    const second = openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });

    expect(second.migration.status).toBe('superseded');
    expect(second.artifacts['session-0'].some(a => a.id === 'made-by-old-build')).toBe(true);
    // The store wins on a conflict.
    expect(second.artifacts['session-0'].find(a => a.id === known.id)!.title).toBe(known.title);
    expect(existsSync(legacyFile)).toBe(false);
    // …and it is on disk, not just in memory.
    const third = openArtifactStorage({ dir: artifactsDir, legacyFile: join(root, 'none.yaml') });
    expect(third.artifacts['session-0'].find(a => a.id === 'made-by-old-build')!.versions[0].content).toBe('written while downgraded');
    await second.store!.drain();
  });
});
