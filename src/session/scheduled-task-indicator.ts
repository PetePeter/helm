/**
 * Which scheduled task marks a session row with the "scheduled" clock.
 *
 * WHY shared: the desktop row (renderer) and the phone row (session summary)
 * must agree on one rule, so it lives here as a pure function both import.
 */
import type { ScheduledTask } from '../types/scheduled-task.js';

/** The nearest upcoming direct task per target session. */
export function nearestScheduledTaskBySession(
  tasks: readonly ScheduledTask[],
): Map<string, { task: ScheduledTask; nextRunAt: Date }> {
  const nearest = new Map<string, { task: ScheduledTask; nextRunAt: Date }>();
  for (const task of tasks) {
    const sessionId = task.targetSessionId;
    if (task.status !== 'pending' || task.mode !== 'direct' || !sessionId
      || task.scheduleKind === 'none' || task.enabled === false) continue;

    const nextRunAt = new Date(task.nextRunAt ?? task.scheduledTime);
    if (!Number.isFinite(nextRunAt.getTime())) continue;
    const current = nearest.get(sessionId);
    if (!current || nextRunAt.getTime() < current.nextRunAt.getTime()) {
      nearest.set(sessionId, { task, nextRunAt });
    }
  }
  return nearest;
}

/** Session ids that currently show the scheduled clock. */
export function scheduledSessionIds(tasks: readonly ScheduledTask[]): Set<string> {
  return new Set(nearestScheduledTaskBySession(tasks).keys());
}
