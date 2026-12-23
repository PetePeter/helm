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
  it('carries freeze and prompt-cache staleness for the phone', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', workingDir: '/r', frozen: true, lastPromptAt: 1000 } as any,
      { id: 's2', name: 'B', cliType: 'claude-code', workingDir: '/r' },
    ]);
    const config = makeConfigLoader();
    config.getCliTypeEntry.mockReturnValue({ cacheExpireMinutes: 90 } as any);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, config as any, makePlanManager() as any);

    const [frozen, fresh] = service.listSessions();
    expect(frozen).toMatchObject({ frozen: true, lastPromptAtEpochMs: 1000, cacheExpireMinutes: 90 });
    expect(fresh.frozen).toBeUndefined();
    expect(fresh.lastPromptAtEpochMs).toBeUndefined();
  });

  it('keeps a stale quota reading for the phone but flags it', () => {
    const now = Date.now();
    const quota = (measuredAtEpochMs: number, fiveHourResetsAt = now + 3_600_000) => ({
      fiveHour: { usedPercent: 40, resetsAtEpochMs: fiveHourResetsAt },
      weekly: { usedPercent: 10, resetsAtEpochMs: now + 86_400_000 },
      measuredAtEpochMs,
    });
    const sessionManager = makeSessionManager([
      { id: 'fresh', name: 'A', cliType: 'claude-code', quotaUsage: quota(now - 60_000) } as any,
      { id: 'stale', name: 'B', cliType: 'claude-code', quotaUsage: quota(now - 60 * 60_000) } as any,
      { id: 'reset', name: 'C', cliType: 'claude-code', quotaUsage: quota(now - 6 * 3_600_000, now - 60_000) } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const [fresh, stale, reset] = service.listSessions();
    expect(fresh.quotaUsage?.fiveHour?.usedPercent).toBe(40);
    expect(fresh.quotaUsage).not.toHaveProperty('stale');
    expect(stale.quotaUsage).toMatchObject({ stale: true, fiveHour: { usedPercent: 40 } });
    expect(reset.quotaUsage).toMatchObject({ stale: true, fiveHour: null, weekly: { usedPercent: 10 } });
  });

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

  it('flags scheduled rows only when the scheduler lookup says so', () => {
    const sessionManager = makeSessionManager([{ id: 's1', name: 'A', cliType: 'claude-code' }, { id: 's2', name: 'B', cliType: 'claude-code' }]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);
    expect(service.listSessions()[0]).not.toHaveProperty('scheduled');
    service.setScheduledSessionLookup(id => id === 's1');
    const [a, b] = service.listSessions();
    expect(a.scheduled).toBe(true);
    expect(b).not.toHaveProperty('scheduled');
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

    it('Default sends 60 for both keys and no noPromptCache', () => {
      expect(summaryFor(undefined)).toEqual({ cacheExpireMinutes: 60, cacheWarnMinutes: 60, noPromptCache: undefined });
    });

    it('Custom N sends N for both keys', () => {
      expect(summaryFor({ cacheExpireMinutes: 90 })).toEqual({ cacheExpireMinutes: 90, cacheWarnMinutes: 90, noPromptCache: undefined });
    });

    it('Off sends 0 plus noPromptCache: true', () => {
      expect(summaryFor({ cacheExpireMinutes: 0 })).toEqual({ cacheExpireMinutes: 0, cacheWarnMinutes: 0, noPromptCache: true });
    });
  });

  it('includes ComfyUI model and size choices in the session summary', () => {
    const sessionManager = makeSessionManager([{
      id: 's1', name: 'Comfy image', cliType: 'comfy', comfyUiTool: true,
      comfyUiProfiles: [{ id: 'flux', name: 'FLUX', kind: 'image', supportsImageSize: true, maxReferenceImages: 1 }],
      comfyUiImageSizes: [{ id: 'qhd-portrait', name: 'QHD Portrait', width: 1440, height: 2560 }],
    } as any]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    expect(service.getSession('s1')).toMatchObject({
      comfyUiTool: true,
      comfyUiProfiles: [{ id: 'flux', name: 'FLUX', kind: 'image', supportsImageSize: true, maxReferenceImages: 1 }],
      comfyUiImageSizes: [{ id: 'qhd-portrait', name: 'QHD Portrait', width: 1440, height: 2560 }],
    });
  });

  it('returns all sessions when no filter is provided', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', workingDir: '/repo/main' },
      { id: 's2', name: 'B', cliType: 'claude-code', workingDir: '/repo/other' },
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const result = service.listSessions();
    expect(result).toHaveLength(2);
  });

  it('filters by dirPath matching workingDir', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', workingDir: '/repo/main' },
      { id: 's2', name: 'B', cliType: 'claude-code', workingDir: '/repo/other' },
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const result = service.listSessions('/repo/main');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('s1');
  });

  it('filters by dirPath matching projectPath', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', workingDir: '/repo/worktree-a', projectPath: '/repo/main' },
      { id: 's2', name: 'B', cliType: 'claude-code', workingDir: '/repo/other' },
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const result = service.listSessions('/repo/main');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('s1');
  });

  it('filters by projectId', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', workingDir: '/repo/main', projectId: 'proj-1', projectPath: '/repo/main' },
      { id: 's2', name: 'B', cliType: 'claude-code', workingDir: '/repo/worktree-a', projectId: 'proj-1', projectPath: '/repo/main' },
      { id: 's3', name: 'C', cliType: 'claude-code', workingDir: '/repo/other', projectId: 'proj-2', projectPath: '/repo/other' },
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const result = service.listSessions(undefined, 'proj-1');
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.id).sort()).toEqual(['s1', 's2']);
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

  it('closes a prompted, working session at once and sends it nothing', async () => {
    const { sessionManager, ptyManager, service } = setupClose();

    expect(await service.closeSession('s1')).toEqual({ ok: true });

    expect(sessionManager.hasSession('s1')).toBe(false);
    expect(ptyManager.kill).toHaveBeenCalledWith('s1');
    expect(ptyManager.write).not.toHaveBeenCalled();
    expect(ptyManager.deliverText).not.toHaveBeenCalled();
  });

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

  it('still reports an unknown session', async () => {
    const sessionManager = new SessionManager();
    const ptyManager = {
      has: vi.fn(() => true),
      getTerminalTail: vi.fn(() => ({ raw: [], stripped: [] })),
      kill: vi.fn(),
    };
    const service = new HelmSessionService(
      sessionManager,
      ptyManager as any,
      makeConfigLoader() as any,
      makePlanManager() as any,
    );

    await expect(service.closeSession('missing')).rejects.toThrow('Session not found: missing');
    expect(ptyManager.kill).not.toHaveBeenCalled();
  });
});

describe('HelmSessionService context size', () => {
  it('adds compact context to session_list and retains full context in session_get', () => {
    const cliTranscriptPath = join(contextDir, 'transcript.jsonl');
    writeFileSync(cliTranscriptPath, JSON.stringify({
      type: 'assistant',
      timestamp: '2026-10-10T09:30:00Z',
      message: { role: 'assistant', content: [], usage: { input_tokens: 100_000, output_tokens: 0 } },
    }));
    const sessionManager = new SessionManager();
    sessionManager.addSession({
      id: 'context-session', name: 'Context session', cliType: 'claude', cliTranscriptPath,
    } as any, true);
    const config = {
      getCliTypeEntry: () => ({ contextWindow: 200_000 }),
      getCliTypeLabel: (cliType: string) => cliType,
    };
    const service = new HelmSessionService(
      sessionManager,
      makePtyManager() as any,
      config as any,
      makePlanManager() as any,
    );

    expect(service.getSession('context-session')?.context).toEqual({
      known: true,
      tokens: 100_000,
      window: 200_000,
      percent: 50,
      measuredAtIso: '2026-10-10T09:30:00.000Z',
      source: 'transcript',
      limits: { amber: 150_000, red: 180_000 },
      level: 'ok',
    });
    expect(service.listSessions()[0].context).toEqual({ tokens: 100_000, window: 200_000, level: 'ok' });

    sessionManager.addSession({ id: 'context-unknown', name: 'Unknown', cliType: 'claude' } as any, true);
    expect(service.listSessions().find((summary) => summary.id === 'context-unknown')).not.toHaveProperty('context');
  });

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

  it('reports the level against the CLI type manual limits', () => {
    const sessionManager = new SessionManager();
    sessionManager.addSession({ id: 'hot', name: 'Hot', cliType: 'api', apiTool: true } as any, true);
    const config = {
      getCliTypeEntry: () => ({ contextWindow: 1_000_000, contextLimits: { amber: 1_000, red: 2_000 } }),
      getCliTypeLabel: (cliType: string) => cliType,
    };
    const service = new HelmSessionService(sessionManager, makePtyManager() as any, config as any, makePlanManager() as any);
    service.setApiContextSizeLookup(() => ({ available: true, tokens: 2_500 }));

    expect(service.getSession('hot')?.context).toMatchObject({ limits: { amber: 1_000, red: 2_000 }, level: 'hot' });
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

  it('leaves the row without a context, rather than blocking, when nothing is known yet', async () => {
    const { tokens, calls, cache } = setup(2);

    expect(tokens()).toEqual([undefined, undefined]);
    expect(calls.statSync + calls.readSync).toBe(0);
    await cache.whenIdle();
    expect(tokens()).toEqual([10_000, 20_000]);
  });

  it('does no file I/O when nothing changed, however often it is polled', async () => {
    const { tokens, total, cache, paths, advance } = setup(5);
    tokens();
    await cache.whenIdle();
    const warm = total();
    for (const path of paths) rmSync(path); // the next answers cannot come from disk

    for (let i = 0; i < 100; i++) {
      advance(5);
      expect(tokens()).toEqual([10_000, 20_000, 30_000, 40_000, 50_000]);
    }
    await cache.whenIdle();
    expect(total()).toBe(warm);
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

  it('stops watching once disposed', async () => {
    const { service, tokens, cache } = setup(1);
    const touched: string[] = [];
    service.watchContext((sessionId) => touched.push(sessionId));
    service.dispose();
    tokens();
    await cache.whenIdle();
    expect(touched).toEqual([]);
  });

  it('resolves a session reference without touching the transcript', () => {
    const { service, calls } = setup(2);
    const sessionManager = (service as any).sessionManager as SessionManager;
    sessionManager.addSession({
      id: 'r1', name: 'Remote', cliType: 'claude', remote: { peerId: 'p1', sessionId: 'theirs' },
    } as any, true);

    expect(service.lookupSession('S1')).toEqual({ id: 's1', name: 'S1' });
    expect(service.lookupSession('s0')).toEqual({ id: 's0', name: 'S0' });
    expect(service.lookupSession('Remote')).toEqual({ id: 'r1', name: 'Remote', remote: { peerId: 'p1', sessionId: 'theirs' } });
    expect(service.lookupSession('nobody')).toBeNull();
    expect(calls).toEqual({ statSync: 0, readSync: 0, stat: 0, read: 0 });
  });
});

describe('HelmSessionService session times', () => {
  it('exposes createdAt/lastActiveAt as epoch ms + ISO on the summary', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', createdAt: 1700000000000, lastActiveAt: 1700000500000, activityLevel: 'inactive' } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const summary = service.getSession('s1')!;
    expect(summary.createdAtEpochMs).toBe(1700000000000);
    expect(summary.lastActiveAtEpochMs).toBe(1700000500000);
    // One form per timestamp: the ISO twins doubled every row of session_list.
    expect(summary).not.toHaveProperty('createdAtIso');
    expect(summary).not.toHaveProperty('lastActiveAtIso');
  });

  it('reports lastActiveAt as "now" while the session is active (green)', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', createdAt: 1700000000000, lastActiveAt: 1700000500000, activityLevel: 'active' } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const before = Date.now();
    const summary = service.getSession('s1')!;
    expect(summary.lastActiveAtEpochMs).toBeGreaterThanOrEqual(before);
  });

  it('falls back to createdAt when lastActiveAt is missing', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', createdAt: 1700000000000 } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    const summary = service.getSession('s1')!;
    expect(summary.lastActiveAtEpochMs).toBe(1700000000000);
  });

  // The activity dot is the phone's only honest source for session state
  // (invariant 8). Without this field a mobile client can only read `state`,
  // which is pipeline state and would render the wrong thing.
  it('exposes activityLevel on the summary so a remote client can draw the dot', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code', activityLevel: 'inactive' } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    expect(service.getSession('s1')!.activityLevel).toBe('inactive');
  });

  it('omits activityLevel when the session has never reported one', () => {
    const sessionManager = makeSessionManager([
      { id: 's1', name: 'A', cliType: 'claude-code' } as any,
    ]);
    const service = new HelmSessionService(sessionManager as any, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);

    expect(service.getSession('s1')!.activityLevel).toBeUndefined();
  });
});

describe('HelmSessionService startup choice', () => {
  it('says while a session waits on one, and drops the field once it is answered', () => {
    const sessions = new SessionManager();
    sessions.addSession({ id: 's1', name: 'A', cliType: 'claude-code', processId: 1 });
    const service = new HelmSessionService(sessions, makePtyManager() as any, makeConfigLoader() as any, makePlanManager() as any);
    sessions.updateSession('s1', { blockedOn: 'startup-prompt' });
    expect(service.getSession('s1')).toMatchObject({ blockedOn: 'startup-prompt' });
    sessions.updateSession('s1', { blockedOn: undefined });
    expect(service.getSession('s1')).not.toHaveProperty('blockedOn');
  });
});
