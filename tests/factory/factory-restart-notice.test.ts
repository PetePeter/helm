import { describe, expect, it } from 'vitest';
import {
  FACTORY_RESTART_NOTICE,
  FACTORY_RESTART_NOTICE_DELAY_MS,
  scheduleFactoryRestartNotices,
} from '../../src/session/factory-restart-notice.js';
import type { CreateScheduledTaskParams } from '../../src/types/scheduled-task.js';
import type { SessionInfo } from '../../src/types/session.js';

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id, name: id, cliType: 'codex', processId: 0, workingDir: 'X:/repo', ...extra }) as SessionInfo;

function recordingScheduler() {
  const created: CreateScheduledTaskParams[] = [];
  return { created, createTask: (p: CreateScheduledTaskParams) => { created.push(p); return { id: String(created.length) } as never; } };
}

describe('scheduleFactoryRestartNotices', () => {
  it('tells each restored factory manager, and nobody else, once its CLI has had time to start', () => {
    const scheduler = recordingScheduler();
    const now = Date.UTC(2026, 11, 17, 8);
    const count = scheduleFactoryRestartNotices([
      session('fm1', { factoryId: 'f1', factoryRoleId: 'factory-manager' }),
      session('fm2', { factoryId: 'f2', factoryRoleId: 'factory-manager' }),
      session('sm', { factoryId: 'f1', factoryRoleId: 'sequence-manager' }),
      session('worker', { factoryId: 'f1', factoryRoleId: 'worker' }),
      session('plain'),
    ], scheduler, now);

    expect(count).toBe(2);
    expect(scheduler.created.map(t => t.targetSessionId)).toEqual(['fm1', 'fm2']);
    for (const task of scheduler.created) {
      expect(task).toMatchObject({ mode: 'direct', initialPrompt: FACTORY_RESTART_NOTICE, dirPath: 'X:/repo' });
      expect(new Date(task.scheduledTime!).getTime()).toBe(now + FACTORY_RESTART_NOTICE_DELAY_MS);
    }
  });

  it('skips a factory manager with no working directory to schedule in', () => {
    const scheduler = recordingScheduler();
    expect(scheduleFactoryRestartNotices([session('fm', { factoryRoleId: 'factory-manager', workingDir: '' })], scheduler)).toBe(0);
  });
});
