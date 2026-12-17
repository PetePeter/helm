/**
 * Every sequence manager gets a Helm-owned scheduled task that pings it every 30 minutes to check
 * on its workers: a worker left waiting on a confirmation stalls the whole sequence otherwise.
 * Made when an SM appears, removed when it goes; reconciled at attach so a restart neither
 * duplicates nor orphans one. Keep-warm is separate and unchanged.
 */
import type { CreateScheduledTaskParams, ScheduledTask } from '../types/scheduled-task.js';
import type { SessionInfo } from '../types/session.js';
import { SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';
import { logger } from '../utils/logger.js';

/** 30 min (was 15): each check re-sends the manager's whole context; the user chose half as many. */
export const WORKER_CHECK_INTERVAL_MS = 30 * 60_000;
/** Marks the task as Helm's: only these are created and removed here. */
export const WORKER_CHECK_TITLE = 'Factory: check workers';
export const WORKER_CHECK_PROMPT =
  'Scheduled worker check (Helm). Check each of your workers now with one factory_status (or session_get per worker), not repeated terminal reads: one waiting on a confirmation, idle with work left, or past its ETA is stalling the sequence. Unblock it (answer, nudge, or respawn) or escalate to your factory manager. If all are moving, do nothing and say nothing.';

type Scheduler = {
  listTasks(): ScheduledTask[];
  createTask(params: CreateScheduledTaskParams): ScheduledTask;
  deleteTask(id: string): boolean;
};

type Sessions = {
  getAllSessions(): SessionInfo[];
  on?(event: 'session:added' | 'session:updated' | 'session:removed', listener: (event: { session?: SessionInfo } & Partial<SessionInfo>) => void): unknown;
};

function isWorkerCheck(task: ScheduledTask): boolean {
  return task.title === WORKER_CHECK_TITLE && task.mode === 'direct' && !!task.targetSessionId;
}

function ensureCheck(scheduler: Scheduler, session: SessionInfo, now: number): void {
  if (session.factoryRoleId !== SEQUENCE_MANAGER_ROLE_ID || !session.workingDir) return;
  const existing = scheduler.listTasks().filter(task => isWorkerCheck(task) && task.targetSessionId === session.id);
  // A check made on an older interval is replaced, so a change of interval reaches SMs already running.
  for (const task of existing) if (task.intervalMs !== WORKER_CHECK_INTERVAL_MS) scheduler.deleteTask(task.id);
  if (existing.some(task => task.intervalMs === WORKER_CHECK_INTERVAL_MS)) return;
  try {
    scheduler.createTask({
      title: WORKER_CHECK_TITLE,
      description: `Every 30 min for ${session.name}; removed when it closes.`,
      planIds: [],
      initialPrompt: WORKER_CHECK_PROMPT,
      cliType: session.cliType,
      scheduledTime: new Date(now + WORKER_CHECK_INTERVAL_MS),
      scheduleKind: 'interval',
      intervalMs: WORKER_CHECK_INTERVAL_MS,
      dirPath: session.workingDir,
      mode: 'direct',
      targetSessionId: session.id,
    });
  } catch (error) {
    logger.warn(`[FactoryWorkerCheck] could not schedule the worker check for ${session.name}: ${error}`);
  }
}

function removeChecks(scheduler: Scheduler, keep: (sessionId: string) => boolean): void {
  for (const task of scheduler.listTasks()) {
    if (isWorkerCheck(task) && !keep(task.targetSessionId!)) scheduler.deleteTask(task.id);
  }
}

/** Wire the checks to the session lifecycle and reconcile what is live now. */
export function attachFactoryWorkerChecks(sessions: Sessions, scheduler: Scheduler, now: () => number = Date.now): void {
  const ids = new Set(sessions.getAllSessions().map(session => session.id));
  removeChecks(scheduler, id => ids.has(id));
  for (const session of sessions.getAllSessions()) ensureCheck(scheduler, session, now());
  // The role lands with the spawn or just after it (an update), so both are watched; ensureCheck is idempotent.
  const seen = (event: { session?: SessionInfo } & Partial<SessionInfo>) => {
    const session = (event.session ?? event) as SessionInfo;
    if (session?.id) ensureCheck(scheduler, session, now());
  };
  sessions.on?.('session:added', seen);
  sessions.on?.('session:updated', seen);
  sessions.on?.('session:removed', event => {
    const gone = (event.session ?? event) as SessionInfo;
    if (gone?.id) removeChecks(scheduler, id => id !== gone.id);
  });
}
