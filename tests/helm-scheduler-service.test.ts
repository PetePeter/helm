import { describe, expect, it, vi } from 'vitest';
import { HelmSchedulerService } from '../src/mcp/services/helm-scheduler-service.js';
import type { ScheduledTask, CreateScheduledTaskParams, UpdateScheduledTaskParams } from '../src/types/scheduled-task.js';
import type { ConfigLoader, WorkingDirectory } from '../src/config/loader.js';
import type { ProjectStore, ProjectRecord } from '../src/session/project-store.js';

function makeMockScheduler() {
  const tasks = new Map<string, ScheduledTask>();
  const scheduler = {
    createTask: vi.fn((params: CreateScheduledTaskParams): ScheduledTask => {
      const task: ScheduledTask = {
        id: 'task-1',
        title: params.title,
        description: params.description,
        planIds: params.planIds,
        initialPrompt: params.initialPrompt,
        cliType: params.cliType,
        scheduledTime: params.scheduledTime,
        dirPath: params.dirPath,
        scheduleKind: params.scheduleKind,
        intervalMs: params.intervalMs,
        cronExpression: params.cronExpression,
        endDate: params.endDate,
        mode: params.mode,
        targetSessionId: params.targetSessionId,
        onFrozen: params.onFrozen,
        nextRunAt: params.scheduledTime,
        status: 'pending',
        createdAt: Date.now(),
      };
      tasks.set(task.id, task);
      return task;
    }),
    listTasks: vi.fn(() => [...tasks.values()]),
    getTask: vi.fn((id: string) => tasks.get(id) ?? null),
    updateTask: vi.fn((id: string, updates: UpdateScheduledTaskParams) => {
      const task = tasks.get(id);
      const updated = task ? { ...task, ...updates } : { id, ...updates } as unknown as ScheduledTask;
      if (task) tasks.set(id, updated);
      return updated;
    }),
    cancelTask: vi.fn((id: string) => {
      const task = tasks.get(id);
      if (task) { task.status = 'cancelled'; }
      return true;
    }),
    deleteTask: vi.fn((id: string) => tasks.delete(id)),
  };

  return scheduler;
}

/** Mock ConfigLoader that knows one working directory. */
function makeMockConfigLoader(knownPaths: string[] = ['/known/project']): ConfigLoader {
  const dirs: WorkingDirectory[] = knownPaths.map(p => ({
    path: p,
    name: p.split('/').pop()!,
    cliType: 'claude-code',
  }));
  return {
    getWorkingDirectories: vi.fn(() => dirs),
    ensureWorkingDirectory: vi.fn((path: string, name: string) => {
      const wd: WorkingDirectory = { path, name, cliType: 'claude-code' };
      dirs.push(wd);
      return wd;
    }),
  } as unknown as ConfigLoader;
}

describe('HelmSchedulerService', () => {
  // ---------------------------------------------------------------------------
  // Working-directory validation
  // ---------------------------------------------------------------------------

  it('createTask throws when dirPath is not a known working directory', () => {
    const scheduler = makeMockScheduler();
    const configLoader = makeMockConfigLoader(['/known/project']);
    const service = new HelmSchedulerService(scheduler as any, configLoader);

    expect(() =>
      service.createTask({
        title: 'Evil',
        initialPrompt: 'hack',
        cliType: 'claude-code',
        dirPath: '/unknown/random-dir',
        scheduledTime: '2026-05-04T10:00:00Z',
      }),
    ).toThrow(/Working directory is not configured in Helm/);

    expect(scheduler.createTask).not.toHaveBeenCalled();
  });

  it('createTask self-heals when dirPath belongs to a known project', () => {
    const scheduler = makeMockScheduler();
    const configLoader = makeMockConfigLoader(['/existing/dir']);
    const projectStore = {
      findByPath: vi.fn((dirPath: string) => {
        if (dirPath === '/project-alt-path') return { id: 'p1', name: 'proj', canonicalPath: '/known/project' } as ProjectRecord;
        return null;
      }),
    } as unknown as ProjectStore;
    const service = new HelmSchedulerService(scheduler as any, configLoader, projectStore);

    service.createTask({
      title: 'SelfHeal',
      initialPrompt: 'go',
      cliType: 'claude-code',
      dirPath: '/project-alt-path',
      scheduledTime: '2026-05-04T10:00:00Z',
    });

    expect(scheduler.createTask).toHaveBeenCalled();
    expect(configLoader.ensureWorkingDirectory).toHaveBeenCalledWith('/project-alt-path', 'proj');
  });

  it('updateTask throws when updating dirPath to an unknown directory', () => {
    const scheduler = makeMockScheduler();
    const configLoader = makeMockConfigLoader(['/known/project']);
    const service = new HelmSchedulerService(scheduler as any, configLoader);

    expect(() =>
      service.updateTask('task-1', {
        dirPath: '/unknown/dir',
      }),
    ).toThrow(/Working directory is not configured in Helm/);

    expect(scheduler.updateTask).not.toHaveBeenCalled();
  });

  describe('warnings for a direct task', () => {
    const HOUR = 60 * 60_000;
    const targetState = (contextLevel: 'ok' | 'warn' | 'hot' = 'ok') => () => ({ freezeAfterMs: HOUR, contextLevel });
    const direct = (inMs: number, onFrozen?: 'skip' | 'unfreeze' | 'quickCompact') => ({
      title: 'Watchdog', initialPrompt: 'poke', cliType: '', dirPath: '/tmp',
      scheduledTime: new Date(Date.now() + inMs).toISOString(),
      mode: 'direct' as const, targetSessionId: 'target', onFrozen,
    });

    it('tells the caller to hand over and quick compact when the next run lands past the freeze point', () => {
      const service = new HelmSchedulerService(makeMockScheduler() as any, undefined, undefined, targetState());

      const result = service.createTask(direct(2 * HOUR));

      expect(result.warnings).toEqual([expect.stringMatching(/handover.*session_quick_compact/s)]);
    });
  });
});
