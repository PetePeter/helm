import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuotaSnapshotStore } from '../../src/session/quota-snapshot-persistence.js';

vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-snapshots-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const entry = {
  provider: 'claude' as const,
  fiveHour: { usedPercent: 40, resetsAtEpochMs: 2_000_000 },
  weekly: { usedPercent: 60, resetsAtEpochMs: 3_000_000 },
  measuredAtEpochMs: 1_000_000,
};

describe('createQuotaSnapshotStore', () => {
  it('reports whether a write landed, so the caller can retry a failed one', () => {
    const good = createQuotaSnapshotStore(path.join(dir, 'quota-snapshots.json'));
    expect(good.save(new Map([['acct', entry]]))).toBe(true);
    expect(good.load().get('acct')).toEqual(entry);

    const blocker = path.join(dir, 'a-file');
    fs.writeFileSync(blocker, 'x');
    const bad = createQuotaSnapshotStore(path.join(blocker, 'quota-snapshots.json')); // its parent is a file
    expect(bad.save(new Map([['acct', entry]]))).toBe(false);
  });
});
