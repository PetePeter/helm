import { readFileSync } from 'node:fs';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import type { ScheduledTask } from '../types/scheduled-task.js';
import { atomicWriteFileSync, isRecord, isString } from './persistence-utils.js';

export function saveScheduledTasks(
  tasks: ScheduledTask[],
  filePath?: string,
  /** Raw rows this version does not use but may not drop yet. */
  retainedRows: readonly Record<string, unknown>[] = [],
): void {
  if (!filePath) return;
  try {
    const data = {
      tasks: [...tasks.map(t => ({
        ...t,
        scheduledTime: t.scheduledTime.toISOString(),
        ...(t.nextRunAt ? { nextRunAt: t.nextRunAt.toISOString() } : {}),
        ...(t.endDate ? { endDate: t.endDate.toISOString() } : {}),
      })), ...retainedRows],
    };
    atomicWriteFileSync(filePath, YAML.stringify(data));
  } catch (err) {
    logger.error(`Failed to save scheduled tasks: ${err}`);
  }
}

/** `failed` is not "no tasks": the file has content that could not be read, so it must not be overwritten. */
export type ScheduledTasksLoadResult =
  | {
      status: 'absent' | 'loaded';
      tasks: ScheduledTask[];
      /** Rows of the retired Dreaming feature, exactly as stored. */
      dreamRows: Record<string, unknown>[];
    }
  | { status: 'failed'; error: string };

export function loadScheduledTasks(filePath?: string): ScheduledTasksLoadResult {
  const absent: ScheduledTasksLoadResult = { status: 'absent', tasks: [], dreamRows: [] };
  if (!filePath) return absent;
  try {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (err) {
      // Only this code means "no file". existsSync also says no when access is denied.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return absent;
      throw err;
    }
    const parsed = YAML.parse(text) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) throw new Error('it has no task list');
    const rows = parsed.tasks as unknown[];
    if (!rows.every(isRecord)) throw new Error('its task list has an entry that is not a task');
    rows.forEach(assertRestorableDates);
    return {
      status: 'loaded',
      dreamRows: rows.filter(isRetiredDreamRow),
      tasks: rows
        .filter(task => !isRetiredDreamRow(task) && isString(task.scheduledTime))
        .map(task => ({
          ...(task as any),
          scheduledTime: new Date(task.scheduledTime as string),
          ...(typeof task.nextRunAt === 'string' ? { nextRunAt: new Date(task.nextRunAt) } : {}),
          ...(typeof task.endDate === 'string' ? { endDate: new Date(task.endDate) } : {}),
        })),
    };
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/** A live task with a date we cannot read would be dropped, or break every later save. */
function assertRestorableDates(task: Record<string, unknown>): void {
  if (isRetiredDreamRow(task) || (task.status !== 'pending' && task.status !== 'executing')) return;
  for (const field of ['scheduledTime', 'nextRunAt', 'endDate']) {
    const value = task[field];
    if (value == null && field !== 'scheduledTime') continue;
    if (!isString(value) || Number.isNaN(Date.parse(value))) {
      throw new Error(`task ${String(task.id)} has a missing or invalid ${field}`);
    }
  }
}

function isRetiredDreamRow(task: Record<string, unknown>): boolean {
  return task.systemKind === 'dream';
}
