/**
 * RecycleBinManager tests.
 *
 * Uses the real manager + real helper. Persistence is isolated to an in-memory
 * store so parallel test files do not contend on the shared recycle-bin.yaml.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { RecycleBinEntry, RecycleBinPurgeJob } from '../src/types/recycle-bin.js';
import { BUILTIN_SHELL_CLI_TYPE, type SessionInfo, type SessionRemovedEvent } from '../src/types/session.js';

let diskStore: RecycleBinEntry[] = [];
let diskPurges: RecycleBinPurgeJob[] = [];
let failDurableSave = false;
vi.mock('../src/session/recycle-bin-persistence.js', async () => {
  const persistence = await vi.importActual<typeof import('../src/session/recycle-bin-persistence.js')>(
    '../src/session/recycle-bin-persistence.js',
  );
  return {
    RECYCLE_BIN_WINDOW_MS: persistence.RECYCLE_BIN_WINDOW_MS,
    saveRecycleBin: (entries: RecycleBinEntry[], _file?: string, pendingPurges: RecycleBinPurgeJob[] = [], requireDurable = false) => {
      if (failDurableSave && requireDurable) throw new Error('disk failure');
      diskStore = [...entries]; diskPurges = [...pendingPurges];
    },
    loadRecycleBinState: () => ({ entries: [...diskStore], pendingPurges: [...diskPurges] }),
  };
});

const {
  RecycleBinManager,
  RECYCLE_BIN_WINDOW_MS,
  recordRemovedSession,
} = await import('../src/session/recycle-bin-manager.js');

type NewEntry = Omit<RecycleBinEntry, 'id'>;

function makeEntry(overrides: Partial<NewEntry> = {}): NewEntry {
  return {
    sessionId: 'sess-1',
    name: 'claude-opus',
    cliType: 'claude-code',
    workingDir: 'X:\\coding\\test',
    cliSessionName: 'a1b2c3d4-e5f6-7890-abcd-ef0123456789',
    closedAt: Date.now(),
    ...overrides,
  };
}

function makeRemovedEvent(session: Partial<SessionInfo>, timestamp = Date.now()): SessionRemovedEvent {
  return {
    sessionId: session.id ?? 'sess-1',
    session: {
      id: 'sess-1',
      name: 'claude-opus',
      cliType: 'claude-code',
      processId: 1234,
      ...session,
    },
    timestamp,
  };
}

describe('RecycleBinManager', () => {
  let manager: InstanceType<typeof RecycleBinManager>;

  beforeEach(() => {
    diskStore = [];
    diskPurges = [];
    failDurableSave = false;
    manager = new RecycleBinManager();
  });

  it('keeps a session just under 3 days restorable and queues one just over at runtime', () => {
    const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
    expect(RECYCLE_BIN_WINDOW_MS).toBe(threeDaysMs);
    const now = 1_700_000_000_000;
    manager = new RecycleBinManager(() => now);

    const justUnder = manager.append(makeEntry({
      sessionId: 'just-under',
      closedAt: now - RECYCLE_BIN_WINDOW_MS + 1,
    }));
    const justOver = manager.append(makeEntry({
      sessionId: 'just-over',
      closedAt: now - RECYCLE_BIN_WINDOW_MS - 1,
    }));

    expect(manager.beginRestore(justUnder.id)?.sessionId).toBe('just-under');
    expect(manager.beginRestore(justOver.id)).toBeNull();
    expect(manager.pendingPurgeJobs().map(job => [job.entry.sessionId, job.kind]))
      .toContainEqual(['just-over', 'expired']);
  });

  it('retains expired disk entries and pending jobs during startup orphan pruning', () => {
    const now = 1_700_000_000_000;
    diskStore = [{
      ...makeEntry({ sessionId: 'expired-on-disk', closedAt: now - RECYCLE_BIN_WINDOW_MS - 1 }),
      id: 'expired-entry',
    }];
    diskPurges = [{
      kind: 'forgotten',
      entry: { ...makeEntry({ sessionId: 'pending-purge', closedAt: now }), id: 'pending-entry' },
    }];
    manager = new RecycleBinManager(() => now);

    expect(manager.list()).toEqual([]);
    expect([...manager.retainedSessionIds()].sort()).toEqual(['expired-on-disk', 'pending-purge']);
  });

  it('emits recycle-bin:expired with entries that age out at runtime', () => {
    let nowVal = 1_700_000_000_000;
    manager = new RecycleBinManager(() => nowVal);
    // Appended fresh, so it survives its own append-time prune.
    manager.append(makeEntry({ sessionId: 'stale', closedAt: nowVal }));

    const expiredListener = vi.fn();
    manager.on('recycle-bin:expired', expiredListener);
    // Advance past the retention window, then a later append prunes the aged entry.
    nowVal += RECYCLE_BIN_WINDOW_MS + 1;
    manager.append(makeEntry({ sessionId: 'fresh', closedAt: nowVal }));

    expect(expiredListener).toHaveBeenCalledTimes(1);
    const expired = expiredListener.mock.calls[0][0] as Array<{ sessionId: string }>;
    expect(expired.map(e => e.sessionId)).toEqual(['stale']);
  });

  it('hides forgotten entries immediately and keeps their purge job durable', () => {
    const entry = manager.append(makeEntry({ sessionId: 'queued' }));

    manager.forget(entry.id);

    expect(manager.list()).toEqual([]);
    expect(manager.pendingPurgeJobs().map(job => [job.entry.sessionId, job.kind])).toEqual([['queued', 'forgotten']]);
    const restarted = new RecycleBinManager();
    expect(restarted.list()).toEqual([]);
    expect(restarted.pendingPurgeJobs().map(job => job.entry.sessionId)).toEqual(['queued']);
  });

  it('keeps an entry visible when the queue intent cannot be persisted', () => {
    const entry = manager.append(makeEntry({ sessionId: 'still-recoverable' }));
    failDurableSave = true;

    expect(() => manager.forget(entry.id)).toThrow('disk failure');
    expect(manager.list().map(item => item.id)).toContain(entry.id);
    expect(manager.pendingPurgeJobs()).toEqual([]);
  });

  it('does not hide expired entries when append cannot durably save their purge intent', () => {
    const now = 1_700_000_000_000;
    diskStore = [{
      ...makeEntry({ sessionId: 'still-on-disk', closedAt: now - RECYCLE_BIN_WINDOW_MS - 1 }),
      id: 'expired-entry',
    }];
    manager = new RecycleBinManager(() => now);
    failDurableSave = true;

    expect(() => manager.append(makeEntry({ sessionId: 'new-session', closedAt: now }))).toThrow('disk failure');
    expect([...manager.retainedSessionIds()]).toEqual(['still-on-disk']);
    expect(manager.pendingPurgeJobs()).toEqual([]);
    expect(diskStore.map(entry => entry.id)).toEqual(['expired-entry']);
  });

  it('removes restored entries without queuing data cleanup', () => {
    const entry = manager.append(makeEntry({ sessionId: 'restored' }));

    manager.removeRestored(entry.id);

    expect(manager.list()).toEqual([]);
    expect(manager.pendingPurgeJobs()).toEqual([]);
  });

  it('keeps the bin row when the restore commit cannot be durably saved', () => {
    const entry = manager.append(makeEntry({ sessionId: 'restore-save-failure' }));
    failDurableSave = true;

    expect(() => manager.removeRestored(entry.id)).toThrow('disk failure');
    expect(manager.list().map(item => item.id)).toContain(entry.id);
    expect(manager.pendingPurgeJobs()).toEqual([]);
    expect(diskStore.map(item => item.id)).toContain(entry.id);
  });

  it('peek returns the entry WITHOUT removing it (restore commits separately)', () => {
    const a = manager.append(makeEntry({ sessionId: 'a', cliSessionName: 'resume-uuid' }));

    const peeked = manager.peek(a.id);

    expect(peeked?.cliSessionName).toBe('resume-uuid');
    expect(manager.list()).toHaveLength(1); // still present until commit (forget)
    expect(manager.peek('missing-id')).toBeNull();
  });
});

describe('recordRemovedSession', () => {
  beforeEach(() => { diskStore = []; });

  it('adds an entry AND bookmarks the dir when the session had a cliSessionName', () => {
    const manager = new RecycleBinManager();
    const bookmark = vi.fn();

    const closedAt = Date.now() - 5000;
    const event = makeRemovedEvent(
      { cliSessionName: 'resume-uuid', workingDir: 'X:\\coding\\proj' },
      closedAt,
    );
    const entry = recordRemovedSession(event, manager, bookmark);

    expect(entry).not.toBeNull();
    expect(entry?.cliSessionName).toBe('resume-uuid');
    expect(entry?.closedAt).toBe(closedAt);
    expect(manager.list()).toHaveLength(1);
    expect(bookmark).toHaveBeenCalledWith('X:\\coding\\proj');
  });

  it('does NOT make a built-in shell restorable even if it has resume fields', () => {
    const manager = new RecycleBinManager();
    const bookmark = vi.fn();
    const event = makeRemovedEvent({
      cliType: BUILTIN_SHELL_CLI_TYPE,
      cliSessionName: 'shell-resume-id',
      workingDir: 'X:\\coding\\project',
    });

    const entry = recordRemovedSession(event, manager, bookmark);

    expect(entry).toBeNull();
    expect(manager.list()).toHaveLength(0);
    expect(bookmark).not.toHaveBeenCalled();
  });
});
