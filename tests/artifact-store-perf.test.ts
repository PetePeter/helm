/**
 * Perf guard for the artifact store: the cost of one change must not grow with
 * the size of the store. Before, every update re-serialised and synchronously
 * rewrote the WHOLE store (YAML, 41 MB: 1.4-1.7 s unloaded, several seconds when
 * the machine was busy). Budgets here are generous — they catch a return to
 * O(store size), not millisecond drift.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ArtifactStore } from '../src/session/artifact-store.js';
import { openArtifactStorage } from '../src/session/artifact-migration.js';
import { buildLargeStore, type LargeStore } from './helpers/large-artifact-store.js';
import { makeTempRoot } from './helpers/temp-root.js';

const BUDGET_MS = 50;

let big: LargeStore;
let root: string;

beforeAll(() => {
  big = buildLargeStore(); // ~31 MB: 143 artifacts, a 138-version manifesto
}, 60_000);

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function openLarge(): { manager: ArtifactManager; store: ArtifactStore; loadMs: number } {
  root = makeTempRoot('helm-artifact-perf-');
  const dir = join(root, 'artifacts');
  new ArtifactStore(dir).importAllSync(big.all, { flush: false }); // fixture only: no need to fsync it

  const started = performance.now();
  const { store, artifacts } = openArtifactStorage({ dir, legacyFile: join(root, 'artifacts.yaml'), coalesceMs: 60_000 });
  const loadMs = performance.now() - started;
  const manager = new ArtifactManager((all, change) => store!.record(all, change), Date.now, undefined, store!);
  manager.importAll(artifacts);
  return { manager, store: store!, loadMs };
}

describe('artifact store cost per change on a ~31 MB store', { timeout: 60_000 }, () => {
  it('artifact_update stays in the low milliseconds on the main thread', async () => {
    const { manager, loadMs } = openLarge();
    const body = 'x'.repeat(126 * 1024);
    const timings: number[] = [];
    for (let i = 0; i < 10; i++) {
      const started = performance.now();
      manager.update(big.manifesto.id, `${body}\nrevision ${i}`);
      timings.push(performance.now() - started);
    }
    const worst = Math.max(...timings);
    console.log(`[perf] artifact update on ${(big.totalBytes / 1e6).toFixed(0)} MB store (loaded in ${loadMs.toFixed(0)} ms): ` +
      `${timings.map(t => t.toFixed(2)).join(' ')} ms (worst ${worst.toFixed(2)})`);
    expect(worst).toBeLessThan(BUDGET_MS);

    await manager.flushPersist();
    expect(manager.get(big.manifesto.id)!.versions).toHaveLength(138 + 10);
  });

  it('a draft autosave and a compaction snapshot (create + prune) are just as cheap', async () => {
    const { manager } = openLarge();
    const draftStart = performance.now();
    for (let i = 0; i < 20; i++) manager.setDraft(big.manifesto.id, `typing ${i}`);
    const draftMs = (performance.now() - draftStart) / 20;

    const snapStart = performance.now();
    for (let i = 0; i < 5; i++) manager.create('session-1', 'Compaction snapshot', 'compact', `snap ${i}`);
    manager.pruneKind('session-1', 'compact', 3);
    const snapMs = performance.now() - snapStart;
    console.log(`[perf] setDraft ${draftMs.toFixed(3)} ms each; 5 snapshots create+prune ${snapMs.toFixed(2)} ms total`);

    expect(draftMs).toBeLessThan(BUDGET_MS);
    expect(snapMs).toBeLessThan(BUDGET_MS * 2);
    await manager.flushPersist();
  });
});
