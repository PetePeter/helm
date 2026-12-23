/**
 * ScheduledTaskHistoryManager Tests
 *
 * Uses the real manager + real persistence (writes to the actual config history
 * file). Each test clears history via clear() in afterEach to avoid leakage.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ScheduledTaskHistoryEntry } from '../src/types/scheduled-task.js';

// Isolate from disk: keep persistence purely in-memory so parallel test files
// do not contend on the shared scheduled-task-history.yaml.
let diskStore: ScheduledTaskHistoryEntry[] = [];
vi.mock('../src/session/scheduled-task-history-persistence.js', () => ({
  HISTORY_WINDOW_MS: 7 * 24 * 60 * 60 * 1000,
  saveScheduledTaskHistory: (entries: ScheduledTaskHistoryEntry[]) => { diskStore = [...entries]; },
  loadScheduledTaskHistory: () => [...diskStore],
}));

const {
  ScheduledTaskHistoryManager,
  HISTORY_WINDOW_MS,
} = await import('../src/session/scheduled-task-history-manager.js');

type NewEntry = Omit<ScheduledTaskHistoryEntry, 'id'>;

function makeEntry(overrides: Partial<NewEntry> = {}): NewEntry {
  return {
    taskId: 'task-1',
    title: 'Nightly report',
    initialPrompt: 'do the thing',
    cliType: 'claude-code',
    dirPath: 'X:\\coding\\test',
    planIds: [],
    ranAt: Date.now(),
    outcome: 'done',
    ...overrides,
  };
}

describe('ScheduledTaskHistoryManager', () => {
  let manager: InstanceType<typeof ScheduledTaskHistoryManager>;

  beforeEach(() => {
    manager = new ScheduledTaskHistoryManager();
    manager.clear();
  });

  afterEach(() => {
    manager.clear();
  });

  it('prunes entries older than the 7-day window using injected clock', () => {
    const fixedNow = 1_000_000_000_000;
    manager = new ScheduledTaskHistoryManager(() => fixedNow);
    manager.clear();

    manager.append(makeEntry({ taskId: 'fresh', ranAt: fixedNow - 1000 }));
    manager.append(makeEntry({ taskId: 'stale', ranAt: fixedNow - HISTORY_WINDOW_MS - 1 }));

    const ids = manager.list().map((e: ScheduledTaskHistoryEntry) => e.taskId);
    expect(ids).toContain('fresh');
    expect(ids).not.toContain('stale');
  });
});
