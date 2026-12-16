/**
 * After Helm relaunches, every factory manager is told so: its members' turns may have been cut
 * mid-task, and only the manager knows who to re-ping. Delivered through the scheduler's direct
 * mode — the same path as a restart self-resume — so it waits for the restored CLI to be up.
 */
import type { SessionInfo } from '../types/session.js';
import type { ScheduledTaskManager } from './scheduled-task-manager.js';
import { FACTORY_MANAGER_ROLE_ID } from './role-manager.js';

export const FACTORY_RESTART_NOTICE_DELAY_MS = 2 * 60_000;
export const FACTORY_RESTART_NOTICE =
  'Helm restarted. Check factory_status and re-ping any member that was mid-task when it went down.';

/** Schedules one notice per restored factory manager. Returns how many were scheduled. */
export function scheduleFactoryRestartNotices(
  restored: readonly SessionInfo[],
  scheduler: Pick<ScheduledTaskManager, 'createTask'>,
  now = Date.now(),
): number {
  let scheduled = 0;
  for (const session of restored) {
    if (session.factoryRoleId !== FACTORY_MANAGER_ROLE_ID || !session.workingDir) continue;
    scheduler.createTask({
      title: 'Factory restart notice',
      initialPrompt: FACTORY_RESTART_NOTICE,
      // Direct mode derives the CLI type from the target session.
      cliType: '',
      dirPath: session.workingDir,
      planIds: [],
      scheduledTime: new Date(now + FACTORY_RESTART_NOTICE_DELAY_MS),
      mode: 'direct',
      targetSessionId: session.id,
    });
    scheduled++;
  }
  return scheduled;
}
