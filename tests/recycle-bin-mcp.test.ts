import { describe, expect, it, vi } from 'vitest';
import { HelmRecycleBinService } from '../src/mcp/services/helm-recycle-bin-service.js';
import type { RecycleBinEntry } from '../src/types/recycle-bin.js';

function makeEntry(overrides: Partial<RecycleBinEntry> = {}): RecycleBinEntry {
  return {
    id: 'entry-alpha',
    sessionId: 'session-alpha',
    name: 'Alpha API',
    cliType: 'claude-code',
    workingDir: 'X:/repo',
    cliSessionName: 'private-cli-session',
    cliThreadId: 'private-thread-id',
    closedAt: 2_000,
    projectId: 'project-1',
    projectName: 'Gamepad',
    runtimeGroupId: 'group-1',
    runtimeGroupName: 'Tablet',
    mission: { text: 'Release alpha', setBy: 'operator', setAt: 1_000 },
    ...overrides,
  };
}

function makeService(entries: RecycleBinEntry[], restore = vi.fn(async () => entries[0] ?? null)) {
  return new HelmRecycleBinService(
    {
      list: () => entries,
      peek: id => entries.find(entry => entry.id === id) ?? null,
    },
    'profile-1',
    restore,
  );
}

describe('HelmRecycleBinService', () => {

  it('projects safe search results without CLI resume credentials', () => {
    const service = makeService([makeEntry()]);

    expect(service.search()).toEqual([{
      id: 'entry-alpha',
      name: 'Alpha API',
      cliType: 'claude-code',
      dir: 'X:/repo',
      project: { id: 'project-1', name: 'Gamepad' },
      runtimeGroup: { id: 'group-1', name: 'Tablet' },
      closedAt: 2_000,
      mission: 'Release alpha',
    }]);
  });

  it('rejects unknown/expired entries and mismatched expected names before restoring', async () => {
    const entry = makeEntry();
    const restore = vi.fn(async () => entry);
    const service = makeService([entry], restore);

    await expect(service.restore({ id: 'missing' })).rejects.toThrow(/not found or expired/i);
    await expect(service.restore({ id: entry.id, name: 'Different name' })).rejects.toThrow(/expected name/i);
    expect(restore).not.toHaveBeenCalled();
  });
});
