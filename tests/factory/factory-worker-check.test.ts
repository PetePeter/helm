/** Every SM gets a Helm-owned 15-min worker check, removed when it closes; reconciled on attach. */
import { describe, expect, it, vi } from 'vitest';
import { makeFactoryHarness, spawnSm } from './factory-harness.js';
import { attachFactoryWorkerChecks, WORKER_CHECK_INTERVAL_MS, WORKER_CHECK_TITLE } from '../../src/session/factory-worker-check.js';
import type { CreateScheduledTaskParams, ScheduledTask } from '../../src/types/scheduled-task.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

/** In-memory scheduler: the three calls the check makes. */
function fakeScheduler(initial: ScheduledTask[] = []) {
  const tasks = [...initial];
  let n = 0;
  return {
    tasks,
    listTasks: () => [...tasks],
    createTask: (p: CreateScheduledTaskParams) => {
      const task = { ...p, id: `t${++n}`, status: 'pending', createdAt: 0, nextRunAt: p.scheduledTime } as unknown as ScheduledTask;
      tasks.push(task);
      return task;
    },
    deleteTask: (id: string) => {
      const i = tasks.findIndex(t => t.id === id);
      if (i >= 0) tasks.splice(i, 1);
      return i >= 0;
    },
  };
}

describe('factory worker check', () => {
  it('schedules a 30-min direct check for each SM (not FM or workers), once, and removes it when the SM closes', async () => {
    const h = makeFactoryHarness({ git: true });
    const scheduler = fakeScheduler();
    attachFactoryWorkerChecks(h.sessionManager, scheduler, () => 1_000);
    const factory = h.factories.create({ projectId: h.project.id, name: 'F', targetBranch: 'main', pushToRemote: false });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const sm = await spawnSm(h, fm.id, 'S');

    expect(scheduler.tasks).toHaveLength(1);
    expect(scheduler.tasks[0]).toMatchObject({
      title: WORKER_CHECK_TITLE, mode: 'direct', targetSessionId: sm.sessionId,
      scheduleKind: 'interval', intervalMs: WORKER_CHECK_INTERVAL_MS, scheduledTime: new Date(1_000 + WORKER_CHECK_INTERVAL_MS),
    });

    // A restart re-attaches: the live SM keeps its one check.
    attachFactoryWorkerChecks(h.sessionManager, scheduler);
    expect(scheduler.tasks).toHaveLength(1);

    h.sessionManager.removeSession(sm.sessionId, { force: true });
    expect(scheduler.tasks).toEqual([]);
  });

  it('on attach, replaces a live SM\'s check that runs on an old interval (15 min became 30)', async () => {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'F', targetBranch: 'main', pushToRemote: false });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const sm = await spawnSm(h, fm.id, 'S');
    const stale = { id: 'old', title: WORKER_CHECK_TITLE, mode: 'direct', targetSessionId: sm.sessionId, intervalMs: 15 * 60_000 } as ScheduledTask;
    const scheduler = fakeScheduler([stale]);
    attachFactoryWorkerChecks(h.sessionManager, scheduler, () => 1_000);
    expect(WORKER_CHECK_INTERVAL_MS).toBe(30 * 60_000);
    expect(scheduler.tasks).toHaveLength(1);
    expect(scheduler.tasks[0]).toMatchObject({ targetSessionId: sm.sessionId, intervalMs: WORKER_CHECK_INTERVAL_MS });
  });

  it('on attach, drops a check whose SM closed while Helm was down, and leaves user tasks alone', () => {
    const h = makeFactoryHarness();
    const orphan = { id: 'o', title: WORKER_CHECK_TITLE, mode: 'direct', targetSessionId: 'gone' } as ScheduledTask;
    const mine = { id: 'u', title: 'My task', mode: 'direct', targetSessionId: 'gone' } as ScheduledTask;
    const scheduler = fakeScheduler([orphan, mine]);
    attachFactoryWorkerChecks(h.sessionManager, scheduler);
    expect(scheduler.tasks.map(t => t.id)).toEqual(['u']);
  });
});
