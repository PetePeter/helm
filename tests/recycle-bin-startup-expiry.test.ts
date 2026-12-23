import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRecycleBinState, RECYCLE_BIN_WINDOW_MS, saveRecycleBin } from '../src/session/recycle-bin-persistence.js';
import { RecycleBinManager } from '../src/session/recycle-bin-manager.js';
import type { RecycleBinEntry } from '../src/types/recycle-bin.js';

const tempDirectory = mkdtempSync(join(tmpdir(), 'helm-recycle-bin-startup-test-'));
const recycleBinFile = join(tempDirectory, 'recycle-bin.yaml');

function entry(id: string, sessionId: string, closedAt: number): RecycleBinEntry {
  return {
    id,
    sessionId,
    name: sessionId,
    cliType: 'claude-code',
    workingDir: 'C:\\recycle-bin-test',
    cliSessionName: `resume-${sessionId}`,
    closedAt,
  };
}

describe('recycle-bin startup expiry', () => {
  afterEach(() => {
    rmSync(recycleBinFile, { force: true });
    rmdirSync(tempDirectory);
  });

  it('keeps a just-under-3-day entry restorable and queues a just-over entry from the real file', () => {
    expect(RECYCLE_BIN_WINDOW_MS).toBe(3 * 24 * 60 * 60 * 1000);
    const now = 1_700_000_000_000;
    const justUnder = entry('bin-under', 's-under', now - RECYCLE_BIN_WINDOW_MS + 1);
    const justOver = entry('bin-over', 's-over', now - RECYCLE_BIN_WINDOW_MS - 1);
    saveRecycleBin([justUnder, justOver], recycleBinFile);

    const manager = new RecycleBinManager(() => now, recycleBinFile);
    const expired: string[] = [];
    manager.on('recycle-bin:expired', (entries) => expired.push(...entries.map((entry) => entry.sessionId)));

    expect(manager.list().map(value => value.sessionId)).toEqual(['s-under']);
    expect(manager.beginRestore(justUnder.id)?.sessionId).toBe('s-under');
    expect(manager.beginRestore(justOver.id)).toBeNull();
    expect(manager.pruneExpired().map(value => value.sessionId)).toEqual(['s-over']);
    expect(expired).toEqual(['s-over']);

    const persisted = loadRecycleBinState(recycleBinFile);
    expect(persisted.entries.map(value => value.sessionId)).toEqual(['s-under']);
    expect(persisted.pendingPurges.map(job => job.entry.sessionId)).toEqual(['s-over']);
  });
});
