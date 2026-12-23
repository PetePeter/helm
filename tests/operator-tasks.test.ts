import { describe, it, expect } from 'vitest';
import { nextCheckAt, parsePlanTask } from '../src/session/operator-tasks.js';
import type { ScheduledTask } from '../src/types/scheduled-task.js';

function timer(overrides: Partial<ScheduledTask>): ScheduledTask {
  return {
    id: 't', title: 'check', planIds: [], initialPrompt: 'check task', cliType: 'claude-code',
    scheduledTime: new Date(1000), dirPath: 'C:/op', status: 'pending', createdAt: 0,
    ...overrides,
  };
}

describe('nextCheckAt', () => {
  it('is the earliest upcoming run of a pending timer linked to the plan', () => {
    const timers = [
      timer({ id: 'a', planIds: ['p1'], nextRunAt: new Date(5000) }),
      timer({ id: 'b', planIds: ['p1'], scheduledTime: new Date(3000) }),
      timer({ id: 'c', planIds: ['p2'], nextRunAt: new Date(100) }),
      timer({ id: 'd', planIds: ['p1'], scheduleKind: 'none', scheduledTime: new Date(500) }),
    ];
    expect(nextCheckAt('p1', timers)).toBe(3000);
  });

  it('ignores cancelled, finished and disabled timers', () => {
    const timers = [
      timer({ planIds: ['p1'], status: 'cancelled' }),
      timer({ planIds: ['p1'], status: 'completed' }),
      timer({ planIds: ['p1'], enabled: false }),
    ];
    expect(nextCheckAt('p1', timers)).toBeUndefined();
  });
});

describe('parsePlanTask', () => {

  it('rejects a misspelt field or a non-string value instead of dropping it', () => {
    expect(() => parsePlanTask({ waitngOn: 'x' })).toThrow(/waitngOn is not a task field/);
    expect(() => parsePlanTask({ waitingOn: 5 })).toThrow(/must be a string/);
  });
});
