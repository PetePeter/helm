/**
 * HelmSessionService tests — project-aware session filtering.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HelmSessionService } from '../src/mcp/services/helm-session-service.js';
import { SessionManager } from '../src/session/manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { TranscriptUsageCache, fsTranscriptIo, type TranscriptUsageIo } from '../src/session/transcript-usage-cache.js';
import { SessionChangeFeed } from '../src/session/session-change-feed.js';

let contextDir: string;

beforeEach(() => {
  contextDir = mkdtempSync(join(tmpdir(), 'helm-session-context-'));
});

afterEach(() => {
  rmSync(contextDir, { recursive: true, force: true });
});

function makeSessionManager(sessions: Array<{ id: string; workingDir?: string; projectId?: string; projectPath?: string; name: string; cliType: string }>) {
  return {
    getAllSessions: vi.fn(() => sessions),
    getSession: vi.fn((id: string) => sessions.find((s) => s.id === id) ?? null),
  };
}

function makeConfigLoader() {
  return {
    getWorkingDirectories: vi.fn(() => []),
    getCliTypes: vi.fn(() => []),
    getCliTypeEntry: vi.fn(() => null),
    getCliTypeLabel: vi.fn((ref: string) => ref),
  };
}

function makePtyManager() {
  return {
    has: vi.fn(() => true),
    getTerminalTail: vi.fn(() => ({ raw: [], stripped: [] })),
  };
}

function makePlanManager() {
  return {
    getForDirectory: vi.fn(() => []),
  };
}

describe('HelmSessionService.listSessions', () => {
  it('sends the window that is still open and nulls only the one that reset', () => {
    const now = Date.now();
    const quota = (fiveHourResetsAt: number, weeklyResetsAt: number) => ({
      fiveHour: { usedPercent: 40, resetsAtEpochMs: fiveHourResetsAt },
      weekly: { usedPercent: 10, resetsAtEpochMs: weeklyResetsAt },
      measuredAtEpochMs: now - 60_000,
      history: [{ at: now - 60_000, fiveHour: 40, weekly: 10 }],
    });
    const sessionManager = makeSessionManager([
      { id: 'five-reset', name: 'A', cliType: 'claude-code', quotaUsage: quota(now - 1, now + 86_400_000) } as any,
      { id: 'week-reset', name: 'B', cliType: 'claude-code', quotaUsage: quota(now + 3_600_000, now - 1) } as any,
      { id: 'both-reset', name: 'C', cliType: 'claude-code', quotaUsage: quota(now - 1, now - 1) } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const [fiveReset, weekReset, bothReset] = service.listSessions();
    expect(fiveReset.quotaUsage).toMatchObject({ fiveHour: null, weekly: { usedPercent: 10 }, history: [{ at: now - 60_000 }] });
    expect(weekReset.quotaUsage).toMatchObject({ fiveHour: { usedPercent: 40 }, weekly: null });
    expect(bothReset.quotaUsage).toBeNull();
  });

  it('judges resets when the list is built, so a row held across a reset is corrected on its next send', () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const sessionManager = makeSessionManager([{
        id: 's', name: 'A', cliType: 'claude-code',
        quotaUsage: {
          fiveHour: { usedPercent: 40, resetsAtEpochMs: now + 60_000 },
          weekly: { usedPercent: 10, resetsAtEpochMs: now + 86_400_000 },
          measuredAtEpochMs: now,
        },
      } as any]);
      const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

      expect(service.listSessions()[0].quotaUsage?.fiveHour).toMatchObject({ usedPercent: 40 });
      vi.setSystemTime(now + 61_000);
      expect(service.listSessions()[0].quotaUsage).toMatchObject({ fiveHour: null, weekly: { usedPercent: 10 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes only bounded active todos and omits an empty list', () => {
    const sessionManager = makeSessionManager([{ id: 's1', name: 'A', cliType: 'claude-code' }]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);
    const todo = (id: string, status: string, text = id) => ({ id, text, status, createdAt: 1 });
    service.setSessionTodosLookup(() => [
      todo('open', 'open', 'x'.repeat(250)),
      todo('waiting', 'waiting', 'Ask the user'),
      ...Array.from({ length: 51 }, (_, index) => todo(`todo-${index}`, 'open')),
      todo('done', 'done'),
    ] as any);

    const summary = service.listSessions()[0];
    expect(summary.todos).toHaveLength(50);
    expect(summary.todos?.[0]).toEqual({ id: 'open', text: 'x'.repeat(200), waiting: false });
    expect(summary.todos?.[1]).toEqual({ id: 'waiting', text: 'Ask the user', waiting: true });
    expect(summary.todos?.some(item => item.id === 'done')).toBe(false);

    service.setSessionTodosLookup(() => []);
    expect(service.listSessions()[0]).not.toHaveProperty('todos');
  });

  // Wire contract the Android app reads (HelmSession.kt fromSummary): these key
  // names are pinned. cacheWarnMinutes mirrors the one timer for phone builds
  // already installed; noPromptCache marks Off for the same reason.
  describe('cache timer wire contract (phone)', () => {
    function summaryFor(entry: Record<string, unknown> | undefined) {
      const sessionManager = makeSessionManager([{ id: 's1', name: 'A', cliType: 'c', workingDir: '/r', lastPromptAt: 1000 } as any]);
      const config = makeConfigLoader();
      config.getCliTypeEntry.mockReturnValue(entry as any);
      const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, config as any, makePlanManager() as any);
      const s = service.listSessions()[0] as Record<string, unknown>;
      return { cacheExpireMinutes: s.cacheExpireMinutes, cacheWarnMinutes: s.cacheWarnMinutes, noPromptCache: s.noPromptCache };
    }

    it('Off sends 0 plus noPromptCache: true', () => {
      expect(summaryFor({ cacheExpireMinutes: 0 })).toEqual({ cacheExpireMinutes: 0, cacheWarnMinutes: 0, noPromptCache: true });
    });
  });
});

describe('HelmSessionService.listSessions factory fields (phone wire)', () => {
  it('carries factory membership, name and a same-factory parent; nothing for a normal session', () => {
    const sessionManager = makeSessionManager([
      { id: 'fm', name: 'FM', cliType: 'claude-code', factoryId: 'f1', factoryRoleId: 'factory-manager', createdBySessionId: 'outsider' },
      { id: 'w', name: 'W', cliType: 'claude-code', factoryId: 'f1', factoryRoleId: 'worker', createdBySessionId: 'fm', roleEnforcement: 'partial' },
      { id: 'other', name: 'O', cliType: 'claude-code', factoryId: 'f2', createdBySessionId: 'fm', surfaced: true },
      { id: 'outsider', name: 'N', cliType: 'claude-code', createdBySessionId: 'fm' },
    ] as any);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);
    service.setFactoryNameLookup(id => (id === 'f1' ? 'Mill' : undefined));

    const byId = new Map(service.listSessions().map(s => [s.id, s]));
    expect(byId.get('fm')).toMatchObject({ factoryId: 'f1', factoryName: 'Mill', factoryRoleId: 'factory-manager' });
    expect(byId.get('fm')).not.toHaveProperty('parentSessionId');
    expect(byId.get('w')).toMatchObject({ factoryId: 'f1', factoryRoleId: 'worker', parentSessionId: 'fm', roleEnforcement: 'partial' });
    // A parent in another factory is not a parent: the member is a root of its own factory.
    expect(byId.get('other')).toMatchObject({ factoryId: 'f2', surfaced: true });
    expect(byId.get('other')).not.toHaveProperty('parentSessionId');
    expect(byId.get('other')).not.toHaveProperty('factoryName');
    const normal = byId.get('outsider')!;
    for (const key of ['factoryId', 'factoryName', 'factoryRoleId', 'parentSessionId', 'roleEnforcement', 'surfaced']) {
      expect(normal).not.toHaveProperty(key);
    }
  });
});

describe('HelmSessionService.spawnCli profile cwd', () => {
  it('rejects a configured MCP directory outside the caller profile project folders', () => {
    const project = join(contextDir, 'profile-two-project');
    const outside = join(contextDir, 'profile-one-project');
    mkdirSync(project);
    mkdirSync(outside);
    const projectStore = new ProjectStore();
    projectStore.resolveForPath(project);
    const sessionManager = new SessionManager({
      userProfileId: '2',
      sessionsFile: join(contextDir, 'sessions.yaml'),
      projectStore,
    });
    const ptyManager = { spawn: vi.fn(() => ({ pid: 7 })), write: vi.fn(), has: vi.fn(() => true) };
    const configLoader = {
      ...makeConfigLoader(),
      getWorkingDirectories: vi.fn(() => [{ path: outside, name: 'outside' }]),
      resolveCliType: vi.fn(() => ({ id: 'cli', config: { name: 'CLI', spawnCommand: 'cli' } })),
    };
    const service = new HelmSessionService(
      sessionManager,
      ptyManager as any,
      configLoader as any,
      { getForDirectory: vi.fn(() => []) } as any,
      projectStore,
    );

    expect(() => service.spawnCli('cli', outside, 'outside')).toThrow(
      new Error(`Cannot spawn in cwd "${outside}": it is outside the profile's project folders.`),
    );
    expect(ptyManager.spawn).not.toHaveBeenCalled();
  });
});

describe('HelmSessionService.closeSession', () => {
  function setupClose(patch: Record<string, unknown> = {}) {
    const sessionManager = new SessionManager();
    vi.spyOn(sessionManager as any, 'persistSessions').mockImplementation(() => {});
    sessionManager.addSession({ id: 's1', name: 'worker', cliType: 'claude-code', lastPromptAt: 1, activityLevel: 'active', ...patch } as any, true);
    const ptyManager = {
      ...makePtyManager(),
      kill: vi.fn(),
      write: vi.fn(),
      deliverText: vi.fn(async () => undefined),
    };
    const service = new HelmSessionService(sessionManager, ptyManager as any, makeConfigLoader() as any, makePlanManager() as any);
    return { sessionManager, ptyManager, service };
  }

  it('refuses a locked session and one the close gate holds', async () => {
    const locked = setupClose({ locked: true });
    await expect(locked.service.closeSession('s1')).rejects.toThrow(/is locked/);
    expect(locked.sessionManager.hasSession('s1')).toBe(true);

    const gated = setupClose();
    gated.service.setCloseGate(() => 'land it with factory_merge');
    await expect(gated.service.closeSession('s1')).rejects.toThrow(/factory_merge/);
    expect(gated.sessionManager.hasSession('s1')).toBe(true);
    expect(gated.ptyManager.kill).not.toHaveBeenCalled();
  });

  it('succeeds when killing the PTY synchronously removes its session', async () => {
    const sessionManager = new SessionManager();
    // Keep this test from writing its temporary session into the user config.
    vi.spyOn(sessionManager as any, 'persistSessions').mockImplementation(() => {});
    sessionManager.addSession({ id: 's1', name: 'ComfyUI', cliType: 'comfy' } as any, true);
    const ptyManager = {
      has: vi.fn(() => true),
      getTerminalTail: vi.fn(() => ({ raw: [], stripped: [] })),
      kill: vi.fn((sessionId: string) => sessionManager.removeSession(sessionId, { force: true })),
    };
    const service = new HelmSessionService(
      sessionManager,
      ptyManager as any,
      makeConfigLoader() as any,
      makePlanManager() as any,
    );

    expect(await service.closeSession('s1')).toEqual({ ok: true });
    expect(ptyManager.kill).toHaveBeenCalledWith('s1');
    expect(sessionManager.hasSession('s1')).toBe(false);
  });
});

describe('HelmSessionService context size', () => {
  it('uses the API host’s server-reported token count for an API session', () => {
    const sessionManager = new SessionManager();
    sessionManager.addSession({
      id: 'api-context-session', name: 'API context session', cliType: 'api', apiTool: true,
    } as any, true);
    const config = {
      getCliTypeEntry: () => ({ contextWindow: 10_000 }),
      getCliTypeLabel: (cliType: string) => cliType,
    };
    const service = new HelmSessionService(
      sessionManager,
      makePtyManager() as any,
      config as any,
      makePlanManager() as any,
    );
    service.setApiContextSizeLookup(() => ({ available: true, tokens: 2_500 }));

    expect(service.getSession('api-context-session')?.context).toEqual({
      known: true,
      tokens: 2_500,
      window: 10_000,
      percent: 25,
      source: 'api',
      limits: { amber: 7_500, red: 9_000 },
      level: 'ok',
    });
    expect(service.listSessions()[0].context).toEqual({ tokens: 2_500, window: 10_000, level: 'ok' });
  });
});

describe('HelmSessionService session_list does not read transcripts on the call path', () => {
  const claudeReply = (tokens: number) => JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-16T00:00:00Z',
    message: { role: 'assistant', content: [], usage: { input_tokens: tokens, output_tokens: 0 } },
  }) + '\n';

  /** Real transcripts and a real SessionManager; the cache's filesystem calls are counted. */
  function setup(sessionCount = 3, snapshotTokens?: number) {
    const calls = { statSync: 0, readSync: 0, stat: 0, read: 0 };
    const io: TranscriptUsageIo = {
      statSync: (path) => { calls.statSync++; return fsTranscriptIo.statSync(path); },
      readSync: (path, tail) => { calls.readSync++; return fsTranscriptIo.readSync(path, tail); },
      stat: (path) => { calls.stat++; return fsTranscriptIo.stat(path); },
      read: (path, tail) => { calls.read++; return fsTranscriptIo.read(path, tail); },
    };
    let now = 1_000_000;
    const cache = new TranscriptUsageCache({ io, now: () => now, revalidateAfterMs: 2_000 });
    const sessionManager = new SessionManager();
    const paths: string[] = [];
    for (let i = 0; i < sessionCount; i++) {
      const cliTranscriptPath = join(contextDir, `t${i}.jsonl`);
      writeFileSync(cliTranscriptPath, claudeReply(10_000 * (i + 1)));
      paths.push(cliTranscriptPath);
      sessionManager.addSession({
        id: `s${i}`, name: `S${i}`, cliType: 'claude', cliTranscriptPath,
        ...(snapshotTokens !== undefined
          ? { contextUsage: { tokens: snapshotTokens, window: 200_000, source: 'transcript' as const } }
          : {}),
      } as any, true);
    }
    const config = { getCliTypeEntry: () => ({ contextWindow: 200_000 }), getCliTypeLabel: (cliType: string) => cliType };
    const service = new HelmSessionService(
      sessionManager, makePtyManager() as any, config as any, makePlanManager() as any, undefined, cache,
    );
    const tokens = () => service.listSessions().map((row) => row.context?.tokens);
    const total = () => calls.statSync + calls.readSync + calls.stat + calls.read;
    return { service, cache, calls, total, paths, tokens, advance: (ms: number) => { now += ms; } };
  }

  it('answers a cold list from the persisted snapshot without any sync file I/O, then catches up', async () => {
    const { tokens, calls, cache } = setup(3, 4_242);

    expect(tokens()).toEqual([4_242, 4_242, 4_242]);
    expect(calls.statSync + calls.readSync).toBe(0);

    await cache.whenIdle();
    expect(tokens()).toEqual([10_000, 20_000, 30_000]);
  });

  it('serves the old value at once when a transcript changed, and the new one after the background refresh', async () => {
    const { tokens, calls, cache, paths, advance } = setup(2);
    tokens();
    await cache.whenIdle();

    appendFileSync(paths[0], claudeReply(99_000));
    advance(2_000);
    expect(tokens()).toEqual([10_000, 20_000]);
    await cache.whenIdle();

    expect(tokens()).toEqual([99_000, 20_000]);
    // Only the changed transcript was read again; the unchanged one cost a stat.
    expect(calls.read).toBe(3);
    expect(calls.stat).toBe(4);
    expect(calls.readSync).toBe(0);
  });

  it('keeps session_get exact: a changed transcript is read on the call, without waiting for the interval', () => {
    const { service, paths } = setup(1);
    expect(service.getSession('s0')?.context).toMatchObject({ known: true, tokens: 10_000 });

    appendFileSync(paths[0], claudeReply(77_000));
    expect(service.getSession('s0')?.context).toMatchObject({ known: true, tokens: 77_000 });
  });

  it('moves a row in the change feed when a background read changes its context, so since= re-sends it', async () => {
    const { service, tokens, cache, paths, advance } = setup(3);
    const feed = new SessionChangeFeed({ epoch: 'e' });
    service.watchContext((sessionId) => feed.touch(sessionId));
    const start = { epoch: 'e', seq: feed.seq };

    // Cold list: the background fill replaces "nothing" with a reading on every row.
    tokens();
    await cache.whenIdle();
    const delta = feed.since(start);
    expect(delta).toMatchObject({ full: false, removed: [] });
    expect((delta as { changed: string[] }).changed.sort()).toEqual(['s0', 's1', 's2']);

    // Revalidating unchanged transcripts moves nothing.
    const caughtUp = { epoch: 'e', seq: feed.seq };
    advance(2_000);
    tokens();
    await cache.whenIdle();
    expect(feed.since(caughtUp)).toEqual({ full: false, changed: [], removed: [] });

    // A CLI with no hooks: only the transcript grew. Only that row moves.
    appendFileSync(paths[1], claudeReply(88_000));
    advance(2_000);
    tokens();
    await cache.whenIdle();
    expect(feed.since(caughtUp)).toEqual({ full: false, changed: ['s1'], removed: [] });
  });

  it('forgets a closed session\'s transcript and one whose transcript path moved', async () => {
    const { service, tokens, cache, paths } = setup(3);
    const sessionManager = (service as any).sessionManager as SessionManager;
    service.watchContext(() => {});
    tokens();
    await cache.whenIdle();

    sessionManager.removeSession('s0');
    expect(cache.latest(paths[0])).toBeUndefined();

    const moved = join(contextDir, 'moved.jsonl');
    writeFileSync(moved, claudeReply(5_000));
    sessionManager.updateSession('s1', { cliTranscriptPath: moved });
    expect(cache.latest(paths[1])).toBeUndefined();
    expect(cache.latest(paths[2])).toMatchObject({ status: 'usage' }); // untouched sessions keep theirs
    await cache.whenIdle();
  });
});

describe('HelmSessionService open choice', () => {
  it.each(['startup-prompt', 'choice-prompt'] as const)('says while a session waits on a %s, and drops the field once it is answered', (blockedOn) => {
    const sessions = new SessionManager();
    sessions.addSession({ id: 's1', name: 'A', cliType: 'claude-code', processId: 1 });
    const service = new HelmSessionService(sessions, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);
    sessions.updateSession('s1', { blockedOn });
    expect(service.getSession('s1')).toMatchObject({ blockedOn });
    sessions.updateSession('s1', { blockedOn: undefined });
    expect(service.getSession('s1')).not.toHaveProperty('blockedOn');
  });
});
