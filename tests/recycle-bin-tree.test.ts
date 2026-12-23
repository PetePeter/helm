/**
 * buildRecycleTree — pure tree-builder for the Recycle Bin redesign (P-0642).
 *
 * Real function, a fake `resolveProject` (no mocks). Verifies the Project ▸ Group
 * ▸ Folder ▸ sessions bucketing, ungrouped-at-group-level rule, counts, ordering,
 * search filtering, and the regression guard that no expiry data leaks into the
 * built model.
 */

import { describe, it, expect } from 'vitest';
import type { RecycleBinEntry } from '../src/types/recycle-bin.js';
import {
  buildRecycleTree,
  NO_PROJECT_ID,
  NO_PROJECT_NAME,
} from '../renderer/recycle-bin-tree.js';

let seq = 0;
function makeEntry(overrides: Partial<RecycleBinEntry> = {}): RecycleBinEntry {
  seq += 1;
  return {
    id: `bin-${seq}`,
    sessionId: `sess-${seq}`,
    name: `session-${seq}`,
    cliType: 'claude-code',
    workingDir: 'x:/coding/helm/src',
    cliSessionName: `uuid-${seq}`,
    closedAt: 1_700_000_000_000 + seq * 1000,
    ...overrides,
  };
}

/** resolveProject fake: map by a workingDir prefix → project. Unknown dirs → null. */
function projectResolver(map: Record<string, { id: string; name: string }>) {
  return (entry: RecycleBinEntry) => {
    for (const [prefix, project] of Object.entries(map)) {
      if (entry.workingDir.startsWith(prefix)) return project;
    }
    return null;
  };
}

const HELM = { id: 'p-helm', name: 'Helm' };
const resolveHelm = projectResolver({ 'x:/coding/helm': HELM });

describe('buildRecycleTree', () => {

  it('T4 entries with no resolvable project fall under a synthetic (no project) node, ordered last', () => {
    const entries = [
      makeEntry({ workingDir: 'x:/coding/helm/src' }),
      makeEntry({ workingDir: 'x:/elsewhere/thing' }),
    ];
    const tree = buildRecycleTree(entries, resolveHelm);

    expect(tree).toHaveLength(2);
    const last = tree[tree.length - 1];
    expect(last.id).toBe(NO_PROJECT_ID);
    expect(last.name).toBe(NO_PROJECT_NAME);
  });
});
