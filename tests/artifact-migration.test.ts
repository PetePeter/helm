/**
 * Migration of the legacy single artifacts.yaml into per-session folders.
 *
 * The contract under test: the old file is only ever RENAMED, only after the
 * new layout was read back and proven identical; history is never trimmed; and
 * anything unexpected leaves the old file exactly where it was.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ArtifactStore } from '../src/session/artifact-store.js';
import { diffArtifacts, migrateLegacyArtifacts, openArtifactStorage } from '../src/session/artifact-migration.js';
import type { Artifact } from '../src/types/artifact.js';
import { buildLargeStore } from './helpers/large-artifact-store.js';
import { makeTempRoot } from './helpers/temp-root.js';

let root: string;
let legacyFile: string;
let artifactsDir: string;
const NOW = Date.UTC(2026, 11, 16, 3, 0, 0);

beforeEach(() => {
  root = makeTempRoot('helm-artifact-migration-');
  legacyFile = join(root, 'artifacts.yaml');
  artifactsDir = join(root, 'artifacts');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A legacy store shaped like a real one: multi-version manifesto, drafts, all kinds and intents. */
function legacyData(): Record<string, Artifact[]> {
  const { all } = buildLargeStore({
    sessions: 6, artifacts: 24, manifestoVersions: 40, manifestoVersionBytes: 2_000, smallVersionBytes: [200, 1_500],
  });
  const first = all['session-1'][0];
  first.draft = { content: 'half-written edit', updatedAt: 1_700_000_999_000 };
  all['session-2'][0].intent = 'manifesto';
  return all;
}

function writeLegacy(all: Record<string, Artifact[]>): string {
  const yaml = YAML.stringify({ artifacts: all });
  writeFileSync(legacyFile, yaml, 'utf8');
  return yaml;
}

const open = () => openArtifactStorage({ dir: artifactsDir, legacyFile, now: () => NOW });
const backups = () => readdirSync(root).filter(name => name.startsWith('artifacts.yaml.'));

// Real migrations on real files; a busy machine (the suite runs beside other work) needs room.
describe('legacy artifacts.yaml -> per-session folders', { timeout: 30_000 }, () => {
  it('round-trips every session, artifact, version, draft and field, then sets the old file aside', () => {
    const all = legacyData();
    const yaml = writeLegacy(all);
    // Reference: what the old code would have loaded from that file.
    const expected = YAML.parse(yaml).artifacts as Record<string, Artifact[]>;

    const { store, artifacts, migration } = open();

    expect(migration.status).toBe('migrated');
    expect(store).not.toBeNull();
    expect(diffArtifacts(expected, artifacts)).toEqual([]);
    expect(artifacts).toEqual(expected);
    expect(Object.values(artifacts).flat().reduce((n, a) => n + a.versions.length, 0))
      .toBe(Object.values(expected).flat().reduce((n, a) => n + a.versions.length, 0));
    // The 40-version manifesto kept all of its history.
    expect(artifacts['session-0'][0].versions).toHaveLength(40);
    expect(artifacts['session-1'][0].draft?.content).toBe('half-written edit');

    // Old file: renamed, byte-identical, never deleted.
    expect(existsSync(legacyFile)).toBe(false);
    expect(backups()).toEqual(['artifacts.yaml.migrated-2026-12-16']);
    expect(readFileSync(join(root, 'artifacts.yaml.migrated-2026-12-16'), 'utf8')).toBe(yaml);
    // Layout: one folder per session, one per artifact.
    expect(readdirSync(artifactsDir).filter(n => n !== 'layout.json').sort()).toEqual(Object.keys(expected).sort());
  });

  it('leaves attachments exactly where they are, still resolving by artifact id', async () => {
    const all = legacyData();
    const target = all['session-3'][0];
    const attachments = new ArtifactAttachmentManager(root);
    const bytes = Buffer.from('binary payload');
    const added = attachments.add(target.id, { filename: 'report.bin', content: bytes, contentType: 'application/octet-stream' });
    await attachments.drain();
    const indexBefore = readFileSync(join(root, 'artifact-attachments', 'index.json'), 'utf8');
    writeLegacy(all);

    const { artifacts } = open();

    expect(artifacts['session-3'].map(a => a.id)).toContain(target.id);
    expect(readFileSync(join(root, 'artifact-attachments', 'index.json'), 'utf8')).toBe(indexBefore);
    const after = new ArtifactAttachmentManager(root);
    expect(after.list(target.id)).toEqual([added]);
    expect(after.readBytes(target.id, added.id)).toEqual(bytes);
  });

  it('is idempotent: a second start finds nothing to migrate and the same data', () => {
    writeLegacy(legacyData());
    const first = open();
    const second = open();

    expect(second.migration.status).toBe('none');
    expect(second.artifacts).toEqual(first.artifacts);
    expect(backups()).toHaveLength(1);
  });

  it('keeps working data intact through the manager after migrating', async () => {
    const all = legacyData();
    writeLegacy(all);
    const { store, artifacts } = open();
    const manager = new ArtifactManager((a, change) => store!.record(a, change), Date.now, undefined, () => store!.drain());
    manager.importAll(artifacts);

    const manifesto = manager.getForSession('session-0').find(a => a.versions.length === 40)!;
    manager.update(manifesto.id, 'a 41st version');
    await manager.flushPersist();

    const again = open().artifacts['session-0'].find(a => a.id === manifesto.id)!;
    expect(again.versions).toHaveLength(41);
    expect(again.versions[40].content).toBe('a 41st version');
    expect(again.versions[0].content).toBe(manifesto.versions[0].content);
  });

  it('does nothing when there is no legacy file', () => {
    const { migration, artifacts } = open();
    expect(migration.status).toBe('none');
    expect(artifacts).toEqual({});
    expect(existsSync(artifactsDir)).toBe(false);
  });

  it('starts over from the legacy file when an earlier attempt never finished', () => {
    const all = legacyData();
    writeLegacy(all);
    // A crash left a half-built directory: files, but no layout marker.
    mkdirSync(join(artifactsDir, 'session-0', 'half'), { recursive: true });
    writeFileSync(join(artifactsDir, 'session-0', 'half', 'v1.md'), 'partial');

    const { migration, artifacts } = open();

    expect(migration.status).toBe('migrated');
    expect(Object.values(artifacts).flat()).toHaveLength(24);
    expect(readdirSync(root).some(name => name.startsWith('artifacts.incomplete-'))).toBe(true);
  });

  it('sets a stray legacy file aside, untouched, when the new layout already exists', () => {
    writeLegacy(legacyData());
    const first = open();
    const stray = YAML.stringify({ artifacts: { 'old-build': [{
      id: 'x1', sessionId: 'old-build', title: 'Made by an older build', kind: 'markdown',
      versions: [{ version: 1, content: 'kept aside', createdAt: 1 }], createdAt: 1, updatedAt: 1,
    }] } });
    writeFileSync(legacyFile, stray, 'utf8');

    const second = open();

    expect(second.migration.status).toBe('superseded');
    expect(second.artifacts).toEqual(first.artifacts);
    expect(existsSync(legacyFile)).toBe(false);
    expect(backups()).toHaveLength(2);
    expect(backups().map(name => readFileSync(join(root, name), 'utf8'))).toContain(stray);
  });

  it('leaves an unparseable legacy file alone and keeps persistence off', () => {
    writeFileSync(legacyFile, 'artifacts: [unclosed\n  - : {', 'utf8');

    const { migration, store, artifacts } = open();

    expect(migration.status).toBe('unreadable');
    expect(store).toBeNull();
    expect(artifacts).toEqual({});
    expect(readFileSync(legacyFile, 'utf8')).toBe('artifacts: [unclosed\n  - : {');
    expect(existsSync(artifactsDir)).toBe(false);
  });

  it('keeps the legacy file when the new layout cannot be written, and still serves the data', () => {
    const yaml = writeLegacy(legacyData());
    class FullDiskStore extends ArtifactStore {
      override importAllSync(): void { throw new Error('ENOSPC: no space left on device'); }
    }

    const result = migrateLegacyArtifacts(new FullDiskStore(artifactsDir), legacyFile, () => NOW);

    expect(result.status).toBe('unverified');
    expect(readFileSync(legacyFile, 'utf8')).toBe(yaml);
    expect(backups()).toEqual([]);
    expect(result.status === 'unverified' && result.data).toEqual(YAML.parse(yaml).artifacts);
  });

  it('serves the data and rewrites it through the normal path when verification fails', async () => {
    const yaml = writeLegacy(legacyData());
    const { store, artifacts, migration } = openArtifactStorage({
      dir: artifactsDir,
      legacyFile,
      now: () => NOW,
      createStore: dir => new (class extends ArtifactStore {
        override importAllSync(): void { throw new Error('boom'); }
      })(dir, { coalesceMs: 10 }),
    });

    expect(migration.status).toBe('unverified');
    expect(artifacts).toEqual(YAML.parse(yaml).artifacts);
    await store!.drain();
    // Everything was written afresh by the ordinary write-behind path.
    expect(openArtifactStorage({ dir: artifactsDir, legacyFile: join(root, 'none.yaml') }).artifacts).toEqual(artifacts);
  });

  it('sets aside a stray file named like the store directory and migrates anyway', () => {
    writeLegacy(legacyData());
    writeFileSync(artifactsDir, 'a FILE where the directory must go');

    const { migration, artifacts } = open();

    expect(migration.status).toBe('migrated');
    expect(Object.values(artifacts).flat()).toHaveLength(24);
    expect(readdirSync(root).some(name => name.startsWith('artifacts.incomplete-'))).toBe(true);
  });

  it('keeps the legacy file when the written layout does not read back identical', () => {
    const yaml = writeLegacy(legacyData());
    // A store that corrupts one version body after writing it (a bad disk, in effect).
    class CorruptingStore extends ArtifactStore {
      override importAllSync(all: Record<string, Artifact[]>, marker?: Record<string, unknown>): void {
        super.importAllSync(all, marker);
        const victim = all['session-0'][0];
        writeFileSync(join(this.artifactDir('session-0', victim.id), 'v2.md'), 'tampered');
      }
    }

    const result = migrateLegacyArtifacts(new CorruptingStore(artifactsDir), legacyFile, () => NOW);

    expect(result.status).toBe('unverified');
    expect(result.status === 'unverified' && result.reason).toMatch(/does not match/);
    expect(readFileSync(legacyFile, 'utf8')).toBe(yaml);
    expect(backups()).toEqual([]);
    // The bad copy is set aside, not left looking authoritative.
    expect(existsSync(join(artifactsDir, 'layout.json'))).toBe(false);
  });
});

describe('diffArtifacts', () => {
  const art = (over: Partial<Artifact> = {}): Artifact => ({
    id: 'a', sessionId: 's', title: 'T', kind: 'markdown', createdAt: 1, updatedAt: 2,
    versions: [{ version: 1, content: 'one', createdAt: 1 }, { version: 2, content: 'two', createdAt: 2 }],
    ...over,
  });

  it('accepts identical data', () => {
    expect(diffArtifacts({ s: [art()] }, { s: [art()] })).toEqual([]);
  });

  it.each([
    ['a changed body', { s: [art({ versions: [{ version: 1, content: 'one', createdAt: 1 }, { version: 2, content: 'TWO', createdAt: 2 }] })] }],
    ['a dropped version', { s: [art({ versions: [{ version: 1, content: 'one', createdAt: 1 }] })] }],
    ['a changed title', { s: [art({ title: 'other' })] }],
    ['a lost draft', { s: [art()] }, { s: [art({ draft: { content: 'd', updatedAt: 3 } })] }],
    ['a missing artifact', { s: [] as Artifact[] }],
    ['a missing session', {} as Record<string, Artifact[]>],
    ['reordered artifacts', { s: [art({ id: 'b' }), art()] }, { s: [art(), art({ id: 'b' })] }],
  ])('flags %s', (_name, actual, expectedOverride) => {
    const expected = expectedOverride ?? { s: [art()] };
    expect(diffArtifacts(expected, actual).length).toBeGreaterThan(0);
  });
});
