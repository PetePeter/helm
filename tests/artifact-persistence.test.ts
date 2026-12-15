/**
 * The legacy artifacts.yaml reader. Nothing writes that file any more; this is
 * what the one-time migration trusts to decide which entries of an old store are
 * sound enough to carry over (see artifact-migration.test.ts for the move itself).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { loadLegacyArtifacts, type LegacyArtifactsRead } from '../src/session/artifact-persistence.js';
import type { Artifact } from '../src/types/artifact.js';
import { makeTempRoot } from './helpers/temp-root.js';

let root: string;
let file: string;

beforeEach(() => {
  root = makeTempRoot('helm-legacy-artifacts-');
  file = join(root, 'artifacts.yaml');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeArtifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: 'a1',
    sessionId: 's1',
    title: 'Report',
    kind: 'markdown',
    versions: [{ version: 1, content: 'body', createdAt: 100 }],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function load(payload: unknown): Record<string, Artifact[]> {
  writeFileSync(file, YAML.stringify({ artifacts: payload }), 'utf8');
  const read: LegacyArtifactsRead = loadLegacyArtifacts(file);
  if (read.status !== 'ok') throw new Error(`expected ok, got ${read.status}`);
  return read.data;
}

describe('loadLegacyArtifacts', () => {
  it('round-trips what the old writer produced', () => {
    const data: Record<string, Artifact[]> = {
      s1: [makeArtifact()],
      s2: [makeArtifact({ id: 'a2', sessionId: 's2', title: 'Other', kind: 'html' })],
      s3: [makeArtifact({ id: 'a3', sessionId: 's3', title: 'Compaction snapshot', kind: 'compact' })],
    };
    expect(load(data)).toEqual(data);
  });

  // An unsaved draft is the user's work: it has to outlive the migration.
  it('keeps an unsaved draft', () => {
    const data = { s1: [makeArtifact({ draft: { content: 'half-written', updatedAt: 200 } })] };
    expect(load(data)).toEqual(data);
  });

  it('drops a malformed draft but keeps the artifact', () => {
    expect(load({ s1: [makeArtifact({ draft: { content: 42 } as unknown as Artifact['draft'] })] }))
      .toEqual({ s1: [makeArtifact()] });
  });

  it('reports a missing file as missing, not as an empty store', () => {
    expect(loadLegacyArtifacts(file)).toEqual({ status: 'missing' });
  });

  it('reports a file it cannot parse as unreadable, not as an empty store', () => {
    writeFileSync(file, 'artifacts: [unclosed\n  - : {', 'utf8');
    expect(loadLegacyArtifacts(file).status).toBe('unreadable');
  });

  it('drops malformed / garbage entries and counts them', () => {
    writeFileSync(file, YAML.stringify({
      artifacts: {
        good: [makeArtifact()],
        bad1: 'not-an-array',
        bad2: [{ id: 'x' /* missing fields */ }],
        bad3: [{ ...makeArtifact(), versions: 'nope' }],
        empty: [],
      },
    }), 'utf8');

    const read = loadLegacyArtifacts(file);
    expect(read.status === 'ok' && Object.keys(read.data)).toEqual(['good']);
    expect(read.status === 'ok' && read.dropped).toBe(2); // bad2 and bad3 (bad1 is not a list)
  });

  it('returns {} when the payload is entirely garbage', () => {
    writeFileSync(file, YAML.stringify({ artifacts: 42 }), 'utf8');
    expect(loadLegacyArtifacts(file)).toEqual({ status: 'ok', data: {}, dropped: 0 });
  });

  it('preserves artifacts with unknown intent as normal', () => {
    expect(load({ s1: [makeArtifact({ intent: 'future-value' as Artifact['intent'] })] }).s1[0].intent).toBe('normal');
  });

  it('rejects an artifact with an empty version stack', () => {
    const loaded = load({ s1: [makeArtifact({ versions: [] }), makeArtifact({ id: 'a2' })] });
    // The versionless artifact is dropped; the well-formed one survives.
    expect(loaded.s1).toHaveLength(1);
    expect(loaded.s1[0].id).toBe('a2');
  });
});
