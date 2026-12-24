/**
 * ScheduledTaskManager — Task scheduling system for CLI sessions with plan references.
 *
 * Manages scheduled tasks that spawn CLI sessions at specific times with
 * initial prompts and plan references. Supports persistence, timer management,
 * and execution tracking.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { saveScheduledTasks, loadScheduledTasks } from './persistence.js';
import type { ScheduledTask, ScheduledTaskFrozenPolicy, ScheduledTaskMode, ScheduledTaskStatus, ScheduledTaskHistoryEntry, ScheduledTaskScheduleKind, CreateScheduledTaskParams, UpdateScheduledTaskParams } from '../types/scheduled-task.js';
import type { ScheduledTaskHistoryManager } from './scheduled-task-history-manager.js';
import type { SessionManager } from './manager.js';
import type { PtyManager } from './pty-manager.js';
import type { PlanManager } from './plan-manager.js';
import type { ConfigLoader } from '../config/loader.js';
import { CronEngine } from '../utils/cron-engine.js';
import { spawnConfiguredSession } from './configured-session-spawn.js';
import { normalizeProjectPath } from './project-identity.js';
import { deliverPromptSequenceToSession } from './sequence-delivery.js';

const PENDING_STATUSES = new Set<ScheduledTaskStatus>(['pending', 'executing']);
const FROZEN_POLICIES: readonly string[] = ['skip', 'unfreeze', 'quickCompact'] satisfies ScheduledTaskFrozenPolicy[];

function assertFrozenPolicy(value: unknown): void {
  if (value !== undefined && !FROZEN_POLICIES.includes(value as string)) {
    throw new Error(`onFrozen must be one of ${FROZEN_POLICIES.join(', ')}`);
  }
}
const MIN_INTERVAL_MS = 60_000;
/**
 * How long a direct task waits for its target's PTY. At boot sessions are
 * restored before the renderer respawns their PTYs, so an overdue task (e.g.
 * a restart self-resume) fires into a session that is about to come back.
 */
export const DIRECT_TASK_PTY_WAIT_MS = 3 * 60_000;
/**
 * Node stores a timer delay in a signed 32-bit int; anything larger silently
 * becomes 1ms and the timer fires immediately. Long schedules must therefore
 * sleep in bounded hops and re-check the due date on each wake.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
export interface ScheduledTaskManagerOptions {
  /**
   * Helm's Quick Compact, carrying `prompt` as the handover the cleared
   * session reads back. Lives in the MCP layer, hence injected.
   */
  quickCompact?: (sessionId: string, prompt: string) => Promise<void>;
  /** Whether this startup's verified backup holds a file. Absent means no proof, so nothing retired is removed. */
  backupContains?: (path: string) => boolean;
}

export class ScheduledTaskManager extends EventEmitter {
  private tasks = new Map<string, ScheduledTask>();
  private timers = new Map<string, NodeJS.Timeout>();
  private promptCancellers = new Map<string, () => void>();
  /** Dream rows of an older version, kept on disk untouched until a backup holds them. Never run. */
  private retainedDreamRows: Record<string, unknown>[] = [];
  /** Whether the map mirrors the file. Until it does, saving would erase rows nobody has read. */
  private loaded = false;
  private running = false;
  private storeListenersAttached = false;
  private readonly onPlanCompleted = () => this.cancelFinishedWatchers();
  constructor(
    private sessionManager: SessionManager,
    private ptyManager: PtyManager,
    private planManager: PlanManager,
    private configLoader: ConfigLoader,
    private historyManager?: ScheduledTaskHistoryManager,
    private readonly options: ScheduledTaskManagerOptions = {},
    private readonly scheduledTasksFile?: string,
  ) {
    super();
    // A timer watching plans exists to follow them up; once every one is done
    // there is nothing left to check. Helm cancels it rather than trusting the
    // agent that set it to remember to.
    this.attachStoreListeners();
  }

  /**
   * Snapshot the task's setup fields at fire time and append a history entry.
   *
   * Builds an explicit object (not a live task reference) because recurring
   * tasks are reset to pending by completeOrReschedule before history records.
   */
  private recordHistory(task: ScheduledTask, outcome: ScheduledTaskHistoryEntry['outcome'], error?: string, ranAt = Date.now()): void {
    if (!this.historyManager) return;
    this.historyManager.append({
      taskId: task.id,
      title: task.title,
      ...(task.description !== undefined ? { description: task.description } : {}),
      initialPrompt: task.initialPrompt,
      cliType: task.cliType,
      ...(task.cliParams !== undefined ? { cliParams: task.cliParams } : {}),
      dirPath: task.dirPath,
      ...(task.mode !== undefined ? { mode: task.mode } : {}),
      ...(task.targetSessionId !== undefined ? { targetSessionId: task.targetSessionId } : {}),
      ...(task.scheduleKind !== undefined && task.scheduleKind !== 'none' ? { scheduleKind: task.scheduleKind } : {}),
      ...(task.intervalMs !== undefined ? { intervalMs: task.intervalMs } : {}),
      ...(task.cronExpression !== undefined ? { cronExpression: task.cronExpression } : {}),
      ...(task.endDate !== undefined ? { endDate: task.endDate } : {}),
      planIds: [...task.planIds],
      ranAt,
      outcome,
      ...(error !== undefined ? { error } : {}),
      ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
    });
  }

  /**
   * Resolve and validate the CLI type a task will run under, at create/update
   * time rather than at fire time — a schedule that cannot possibly run should
   * fail the person setting it up, not silently fail at 3am.
   *
   * Spawn tasks store the canonical uuid. Direct tasks inherit their target
   * session's type, so the caller need not supply one at all.
   */
  private resolveTaskCliType(
    mode: ScheduledTaskMode | undefined,
    cliType: string | undefined,
    targetSessionId: string | undefined,
  ): string {
    if (mode === 'direct') {
      if (!targetSessionId?.trim()) {
        throw new Error('Direct-mode scheduled tasks require a targetSessionId');
      }
      const session = this.sessionManager.getSession(targetSessionId);
      if (!session) {
        throw new Error(`Target session not found: ${targetSessionId}`);
      }
      return session.cliType ?? '';
    }

    const ref = cliType?.trim();
    if (!ref) throw new Error('Spawn-mode scheduled tasks require a cliType');
    // resolveCliType throws on an ambiguous display name — let that surface.
    const resolved = this.configLoader.resolveCliType(ref);
    if (!resolved) throw new Error(`Unknown CLI type: ${ref}`);
    return resolved.id;
  }

  /**
   * Best-effort canonicalisation for tasks loaded from disk. A legacy entry that
   * no longer resolves (deleted or ambiguous CLI type) is left untouched so a
   * single bad task cannot break startup; it fails loudly when it next fires.
   */
  private canonicalCliTypeOrKeep(cliType: string): string {
    try {
      return this.configLoader.resolveCliType(cliType)?.id ?? cliType;
    } catch {
      return cliType;
    }
  }

  /** Create a new scheduled task. */
  createTask(params: CreateScheduledTaskParams): ScheduledTask {
    if ((params.scheduleKind as string | undefined) === 'none') {
      throw new Error('New scheduled tasks require a schedule');
    }
    assertFrozenPolicy(params.onFrozen);
    const now = Date.now();
    const cliType = this.resolveTaskCliType(params.mode, params.cliType, params.targetSessionId);
    const scheduleKind = params.scheduleKind ?? 'once';
    const nextRunAt = this.computeInitialNextRunAt(scheduleKind, params.scheduledTime, params.cronExpression, params.endDate);
    this.requireLoaded();
    const task: ScheduledTask = {
      id: randomUUID(),
      title: params.title,
      description: params.description,
      planIds: params.planIds,
      initialPrompt: params.initialPrompt,
      cliType,
      cliParams: params.cliParams,
      scheduledTime: params.scheduledTime,
      scheduleKind,
      ...(params.intervalMs !== undefined ? { intervalMs: params.intervalMs } : {}),
      ...(params.cronExpression !== undefined ? { cronExpression: params.cronExpression } : {}),
      ...(params.endDate !== undefined ? { endDate: params.endDate } : {}),
      nextRunAt,
      // Stored normalized so it compares equal to a session's workingDir, which
      // SessionManager also stores normalized.
      dirPath: normalizeProjectPath(params.dirPath),
      mode: params.mode,
      targetSessionId: params.targetSessionId,
      ...(params.onFrozen !== undefined ? { onFrozen: params.onFrozen } : {}),
      status: 'pending',
      createdAt: now,
    };

    this.tasks.set(task.id, task);
    this.saveTasks();
    this.scheduleTask(task);
    this.emit('task:changed', task);
    logger.info(`[ScheduledTaskManager] Created task "${task.title}" (${task.id}) for ${task.scheduledTime.toISOString()}`);
    return task;
  }

  /** Get all tasks. */
  listTasks(): ScheduledTask[] {
    return [...this.tasks.values()];
  }

  /** Get a task by ID. */
  getTask(id: string): ScheduledTask | null {
    return this.tasks.get(id) ?? null;
  }

  /** Update a pending scheduled task and reschedule its timer. */
  updateTask(id: string, updates: UpdateScheduledTaskParams): ScheduledTask | null {
    const task = this.tasks.get(id);
    if (!task || (task.status !== 'pending' && task.status !== 'failed')) return null;
    const reviving = task.status === 'failed';
    assertFrozenPolicy(updates.onFrozen);

    const currentScheduleKind = task.scheduleKind ?? 'once';
    const nextScheduleKind = updates.scheduleKind ?? currentScheduleKind;
    const isRescheduling = currentScheduleKind === 'none' && nextScheduleKind !== 'none';
    if (nextScheduleKind === 'none') {
      const includesScheduleDetails = updates.scheduledTime !== undefined
        || updates.intervalMs !== undefined
        || Object.prototype.hasOwnProperty.call(updates, 'cronExpression')
        || Object.prototype.hasOwnProperty.call(updates, 'endDate');
      if (includesScheduleDetails) {
        throw new Error('Choose a schedule kind before providing schedule details');
      }
    }
    if (isRescheduling) {
      if (!updates.scheduledTime) {
        throw new Error('Rescheduling an unscheduled task requires a new scheduledTime');
      }
      if (!Number.isFinite(updates.scheduledTime.getTime()) || updates.scheduledTime.getTime() <= Date.now()) {
        throw new Error('scheduledTime must be in the future when rescheduling an unscheduled task');
      }
      if (nextScheduleKind === 'interval'
        && (!Number.isFinite(updates.intervalMs) || (updates.intervalMs ?? 0) < MIN_INTERVAL_MS)) {
        throw new Error('Rescheduling an unscheduled task as an interval requires intervalMs of at least 60000');
      }
      if (nextScheduleKind === 'cron' && !updates.cronExpression?.trim()) {
        throw new Error('Rescheduling an unscheduled task as cron requires cronExpression');
      }
    }
    // Validate against the post-merge shape before mutating, so a rejected
    // update leaves the task exactly as it was.
    const mode = updates.mode ?? task.mode;
    const targetSessionId = Object.prototype.hasOwnProperty.call(updates, 'targetSessionId')
      ? updates.targetSessionId
      : task.targetSessionId;
    const requestedCliType = updates.cliType ?? task.cliType;
    const cliType = nextScheduleKind === 'none'
      ? requestedCliType
      : this.resolveTaskCliType(mode, requestedCliType, targetSessionId);

    // A one-shot whose time has passed would fire the instant it is revived.
    const revivedRunAt = updates.scheduledTime ?? task.scheduledTime;
    if (reviving && nextScheduleKind === 'once' && revivedRunAt.getTime() <= Date.now()) {
      throw new Error('Reviving a failed one-shot task requires a future scheduledTime');
    }

    if (reviving) {
      task.status = 'pending';
      delete task.completedAt;
      delete task.error;
    }
    if (updates.title !== undefined) task.title = updates.title;
    if (Object.prototype.hasOwnProperty.call(updates, 'description')) task.description = updates.description;
    if (updates.planIds !== undefined) task.planIds = updates.planIds;
    if (updates.initialPrompt !== undefined) task.initialPrompt = updates.initialPrompt;
    task.cliType = cliType;
    if (Object.prototype.hasOwnProperty.call(updates, 'cliParams')) task.cliParams = updates.cliParams;
    if (updates.scheduledTime !== undefined) task.scheduledTime = updates.scheduledTime;
    if (updates.scheduleKind !== undefined) task.scheduleKind = updates.scheduleKind;
    if (Object.prototype.hasOwnProperty.call(updates, 'intervalMs')) task.intervalMs = updates.intervalMs;
    if (Object.prototype.hasOwnProperty.call(updates, 'cronExpression')) task.cronExpression = updates.cronExpression;
    if (Object.prototype.hasOwnProperty.call(updates, 'endDate')) task.endDate = updates.endDate;
    if (updates.dirPath !== undefined) task.dirPath = normalizeProjectPath(updates.dirPath);
    if (updates.mode !== undefined) task.mode = updates.mode;
    if (Object.prototype.hasOwnProperty.call(updates, 'targetSessionId')) task.targetSessionId = updates.targetSessionId;
    if (updates.onFrozen !== undefined) task.onFrozen = updates.onFrozen;
    if (updates.enabled !== undefined) task.enabled = updates.enabled;
    // Only a change to the schedule may move the next run. Recomputing on every
    // patch pushed a daily task out another whole day per edit — three prompt
    // tweaks used to mean three days of silence.
    const scheduleChanged = updates.scheduledTime !== undefined
      || updates.scheduleKind !== undefined
      || Object.prototype.hasOwnProperty.call(updates, 'cronExpression')
      || Object.prototype.hasOwnProperty.call(updates, 'endDate');
    if (nextScheduleKind === 'none') {
      delete task.intervalMs;
      delete task.cronExpression;
      delete task.endDate;
      delete task.nextRunAt;
    } else if (scheduleChanged || !task.nextRunAt) {
      task.nextRunAt = this.computeInitialNextRunAt(nextScheduleKind, task.scheduledTime, task.cronExpression, task.endDate);
    } else if (reviving && nextScheduleKind === 'interval' && task.nextRunAt.getTime() <= Date.now()) {
      // A revived interval resumes one interval from now, not in a burst.
      task.nextRunAt = new Date(Date.now() + (task.intervalMs ?? MIN_INTERVAL_MS));
      task.scheduledTime = task.nextRunAt;
    }

    this.saveTasks();
    if (task.enabled === false || task.scheduleKind === 'none') this.clearTimer(task.id);
    else this.scheduleTask(task);
    this.emit('task:changed', task);
    logger.info(`[ScheduledTaskManager] Updated task "${task.title}" (${id})`);
    return task;
  }

  /**
   * Fire a pending task right now as an extra, manual occurrence.
   *
   * The schedule is deliberately untouched: nextRunAt is restored after the
   * run starts, so "run now" never doubles as "postpone". A disabled task can
   * still be run on demand — the toggle governs the timer, not the button.
   */
  async runTaskNow(id: string): Promise<boolean> {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'pending' || task.scheduleKind === 'none') return false;

    const nextRunAt = task.nextRunAt;
    const scheduledTime = task.scheduledTime;
    logger.info(`[ScheduledTaskManager] Manual run of task "${task.title}" (${id})`);
    await this.executeTask(task, { force: true });

    // A one-shot task that ran to completion has legitimately finished; only
    // restore the schedule of a task that is still on the books.
    if (task.status === 'pending' || task.status === 'executing') {
      task.nextRunAt = nextRunAt;
      task.scheduledTime = scheduledTime;
      this.saveTasks();
      this.scheduleTask(task);
    }
    return true;
  }

  private cancelFinishedWatchers(): void {
    for (const task of this.tasks.values()) {
      if (task.status !== 'pending' || task.planIds.length === 0) continue;
      if (task.planIds.every((id) => this.planManager.getItem(id)?.status === 'done')) this.cancelTask(task.id);
    }
  }

  /** Cancel a pending task. Returns false if task already executing. */
  cancelTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.status !== 'pending') return false;

    this.clearTimer(id);
    task.status = 'cancelled';
    task.completedAt = Date.now();

    this.saveTasks();
    this.emit('task:changed', task);
    logger.info(`[ScheduledTaskManager] Cancelled task "${task.title}" (${id})`);
    return true;
  }

  /** Delete a task and cancel any pending timer. Returns false if already executing. */
  deleteTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.status === 'executing') return false;

    this.clearTimer(id);
    this.tasks.delete(id);
    this.saveTasks();
    this.emit('task:deleted', id);
    logger.info(`[ScheduledTaskManager] Deleted task "${task.title}" (${id})`);
    return true;
  }

  /** Start the manager: load pending tasks and restore timers. */
  start(): void {
    this.attachStoreListeners();
    this.running = true;
    this.loadTasks();
    this.activateLoadedTasks();
  }

  /** A task accepted while the file is unreadable could never be saved, so refuse it instead. */
  private requireLoaded(): void {
    if (this.loaded) return;
    const error = this.loadTasks();
    if (error) throw new Error(`Cannot add a scheduled task: ${this.scheduledTasksFile} could not be read (${error}). Repair or move the file, then try again.`);
    if (this.running) this.activateLoadedTasks();
  }

  /** Fill the map from disk. Returns why the file could not be read, if it could not. */
  private loadTasks(): string | undefined {
    this.tasks.clear();
    this.retainedDreamRows = [];
    this.loaded = false;
    const result = loadScheduledTasks(this.scheduledTasksFile);
    if (result.status === 'failed') return this.reportLoadFailure(result.error);
    // Restored in full before anything is published: saving a partial map would
    // erase the rows after the one that could not be restored.
    let restored: Map<string, ScheduledTask>;
    try {
      restored = this.restoreTasks(result.tasks);
    } catch (err) {
      return this.reportLoadFailure(err instanceof Error ? err.message : String(err));
    }
    // Dreaming is retired: its rows never become tasks, and leave the file only
    // when this startup's verified backup holds it.
    const { dreamRows } = result;
    const removeDreamRows = dreamRows.length > 0 && !!this.scheduledTasksFile
      && this.options.backupContains?.(this.scheduledTasksFile) === true;
    this.retainedDreamRows = removeDreamRows ? [] : dreamRows;
    for (const [id, task] of restored) this.tasks.set(id, task);
    this.loaded = true;

    logger.info(`[ScheduledTaskManager] Loaded ${this.tasks.size} task(s) from disk`);
    if (removeDreamRows) {
      logger.info(`[ScheduledTaskManager] Removing ${dreamRows.length} retired dream task(s)`);
      this.saveTasks();
    }
    return undefined;
  }

  private reportLoadFailure(error: string): string {
    logger.error(`[ScheduledTaskManager] ${this.scheduledTasksFile} could not be read, so no scheduled task runs and the file is left as it is: ${error}`);
    return error;
  }

  /** Throws on a row that cannot be restored. */
  private restoreTasks(rows: ScheduledTask[]): Map<string, ScheduledTask> {
    const restored = new Map<string, ScheduledTask>();
    for (const task of rows) {
      // Only restore tasks that were still pending
      if (PENDING_STATUSES.has(task.status)) {
        task.scheduleKind ??= 'once';
        // Tasks written before dirPath normalization / the cliType UUID
        // migration are healed here, once, instead of every comparison site.
        if (task.dirPath) task.dirPath = normalizeProjectPath(task.dirPath);
        if (task.mode !== 'direct' && task.cliType) {
          task.cliType = this.canonicalCliTypeOrKeep(task.cliType);
        }
        if (task.scheduleKind === 'none') {
          delete task.intervalMs;
          delete task.cronExpression;
          delete task.endDate;
          delete task.nextRunAt;
        } else {
          task.nextRunAt ??= this.computeInitialNextRunAt(task.scheduleKind, task.scheduledTime, task.cronExpression, task.endDate);
        }
        restored.set(task.id, task);
      }
    }
    return restored;
  }

  private activateLoadedTasks(): void {
    const open = [...this.tasks.values()].filter(task => task.status === 'executing');
    for (const task of open) this.settleOpenRun(task);
    if (open.length > 0) this.saveTasks();
    for (const task of open) this.emit('task:changed', task);

    // Schedule all pending tasks
    const now = Date.now();
    for (const task of this.tasks.values()) {
      if (task.status === 'pending' && task.enabled !== false && task.scheduleKind !== 'none') {
        if (this.getNextRunTime(task).getTime() <= now) {
          // Past scheduled time - execute immediately
          void this.executeTask(task);
        } else {
          this.scheduleTask(task);
        }
      }
    }
  }

  /**
   * Helm went down while this run was open. A prompt that went out must not go out again, so that run is
   * over; an interrupted one is retried. The restored session lives on as an ordinary session.
   */
  private settleOpenRun(task: ScheduledTask): void {
    const run = task.run?.sessionId === task.sessionId ? task.run : undefined;
    // A direct task leaves 'executing' in the same step as its delivery, so here it was interrupted.
    if (task.mode === 'direct' || (run && run.deliveredAt === undefined)) {
      task.status = 'pending';
      logger.info(`[ScheduledTaskManager] Task "${task.title}" (${task.id}) was interrupted before its prompt was delivered; it runs again`);
      return;
    }

    if (run) {
      this.recordHistory(task, 'done', undefined, run.deliveredAt);
      logger.info(`[ScheduledTaskManager] Task "${task.title}" (${task.id}) was delivered before the restart; it does not run again`);
    } else {
      // Saved by a Helm that kept no mark. The prompt follows the spawn within seconds while the session
      // can stay open for days, so a retry would almost always repeat work.
      const reason = 'Delivery unknown: Helm was updated while this run was open';
      this.recordHistory(task, 'unknown', reason, task.lastRunAt);
      logger.warn(`[ScheduledTaskManager] Task "${task.title}" (${task.id}) does not run again. ${reason}`);
    }

    const recurring = task.scheduleKind === 'interval' || task.scheduleKind === 'cron';
    if (recurring && this.getNextRunTime(task).getTime() > Date.now()) {
      // A manual run leaves the schedule alone.
      task.status = 'pending';
    } else {
      this.completeOrReschedule(task);
    }
    task.sessionId = undefined;
  }

  /** Saved at once: from here on a restart must not send this prompt again. */
  private markRunDelivered(task: ScheduledTask, sessionId: string): void {
    if (task.status !== 'executing' || task.run?.sessionId !== sessionId) return;
    task.run.deliveredAt = Date.now();
    this.saveTasks();
  }

  /** Stop the manager: cancel all timers and save state. */
  stop(): void {
    this.running = false;
    for (const id of this.timers.keys()) {
      this.clearTimer(id);
    }
    this.saveTasks();
    this.detachStoreListeners();
    logger.info('[ScheduledTaskManager] Stopped');
  }

  private attachStoreListeners(): void {
    if (this.storeListenersAttached) return;
    this.planManager.on?.('plan:completed', this.onPlanCompleted);
    this.storeListenersAttached = true;
  }

  private detachStoreListeners(): void {
    if (!this.storeListenersAttached) return;
    this.planManager.off?.('plan:completed', this.onPlanCompleted);
    this.storeListenersAttached = false;
  }

  /**
   * Schedule a task by setting a timeout, capped at the maximum delay Node can
   * hold. A task further out than the cap wakes early, finds itself not yet due
   * and re-arms, so it executes exactly once — at its real due time.
   */
  private scheduleTask(task: ScheduledTask): void {
    if (task.status !== 'pending' || task.enabled === false || task.scheduleKind === 'none') return;

    this.clearTimer(task.id);

    const remaining = Math.max(0, this.getNextRunTime(task).getTime() - Date.now());
    const delay = Math.min(remaining, MAX_TIMER_DELAY_MS);

    const timer = setTimeout(() => {
      this.timers.delete(task.id);
      if (Date.now() >= this.getNextRunTime(task).getTime()) {
        void this.executeTask(task);
      } else {
        this.scheduleTask(task);
      }
    }, delay);

    this.timers.set(task.id, timer);
    logger.debug(
      `[ScheduledTaskManager] Scheduled task "${task.title}" (${task.id}) in ${delay}ms` +
      (delay < remaining ? ` (partial wake; ${remaining}ms until due)` : ''),
    );
  }

  /** Execute a scheduled task: spawn CLI or send to existing session, set working plan, deliver prompt. */
  private async executeTask(task: ScheduledTask, options?: { force?: boolean }): Promise<void> {
    this.clearTimer(task.id);

    if (task.status !== 'pending' || task.scheduleKind === 'none' || (task.enabled === false && !options?.force)) {
      logger.warn(`[ScheduledTaskManager] Skipping execution of task ${task.id} - status is ${task.status}`);
      return;
    }

    logger.info(`[ScheduledTaskManager] Executing task "${task.title}" (${task.id}) mode=${task.mode ?? 'spawn'}`);

    if (task.mode === 'direct') {
      await this.executeDirectTask(task);
    } else {
      await this.executeSpawnTask(task);
    }
  }

  /** Direct mode: send prompt to an existing session. */
  private async executeDirectTask(task: ScheduledTask): Promise<void> {
    try {
      // Validated at create time, but a task persisted before that existed —
      // or whose target has since closed — must still fail cleanly here.
      const targetId = task.targetSessionId;
      if (!targetId) {
        throw new Error('Target session ID is missing');
      }
      const session = this.sessionManager.getSession(targetId);
      if (!session) {
        throw new Error(`Target session ${targetId} not found`);
      }
      if (!(await this.waitForPty(targetId))) {
        throw new Error(`Target session ${targetId} PTY is not running`);
      }
      const frozenPolicy = session.frozen ? task.onFrozen ?? 'skip' : undefined;
      if (frozenPolicy === 'skip') {
        // The freeze is a cost guard the user set (or Helm set for them):
        // a timer is no reason to break it, nor to stop the schedule.
        this.recordHistory(task, 'skipped', `Session "${session.name}" is frozen`);
        this.completeOrReschedule(task);
        this.saveTasks();
        this.emit('task:changed', task);
        logger.info(`[ScheduledTaskManager] Direct task "${task.title}" skipped: session ${targetId} is frozen`);
        return;
      }

      task.status = 'executing';
      task.sessionId = targetId;
      this.saveTasks();
      this.emit('task:changed', task);

      this.startWorkingPlan(task, targetId);

      const prompt = this.buildTaskPrompt(task);
      if (frozenPolicy === 'quickCompact') {
        if (!this.options.quickCompact) throw new Error('Quick Compact is not available');
        await this.options.quickCompact(targetId, prompt);
      } else {
        if (frozenPolicy === 'unfreeze') this.sessionManager.setSessionFrozen(targetId, false);
        if (prompt.length > 0) await this.deliverScheduledPrompt(targetId, prompt);
      }

      task.lastRunAt = Date.now();
      this.recordHistory(task, 'done');
      this.completeOrReschedule(task);
      this.saveTasks();
      this.emit('task:changed', task);
      logger.info(`[ScheduledTaskManager] Direct task "${task.title}" sent to session ${targetId}`);

    } catch (err) {
      logger.error(`[ScheduledTaskManager] Failed to execute direct task "${task.title}": ${err}`);
      const error = err instanceof Error ? err.message : String(err);
      task.error = error;
      this.recordHistory(task, 'failed', error);
      if (task.scheduleKind === 'interval' || task.scheduleKind === 'cron') {
        // One bad run must not end a repeating task: the next occurrence may
        // well succeed. The error stays visible until then.
        this.completeOrReschedule(task);
        if (task.status === 'pending') task.error = error;
      } else {
        task.status = 'failed';
        task.completedAt = Date.now();
      }
      this.saveTasks();
      this.emit('task:changed', task);
    }
  }

  /** Resolve true once the session has a PTY, false if none appears in time. */
  private waitForPty(sessionId: string): Promise<boolean> {
    if (this.ptyManager.has(sessionId)) return Promise.resolve(true);
    logger.info(`[ScheduledTaskManager] Waiting for PTY of session ${sessionId}`);
    return new Promise((resolve) => {
      const onSpawn = (spawnedId: string) => {
        if (spawnedId !== sessionId) return;
        finish(true);
      };
      const timer = setTimeout(() => finish(false), DIRECT_TASK_PTY_WAIT_MS);
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        this.ptyManager.off('spawn', onSpawn);
        resolve(ready);
      };
      this.ptyManager.on('spawn', onSpawn);
    });
  }

  /** Spawn mode: create a new PTY session and deliver prompt. */
  private async executeSpawnTask(task: ScheduledTask): Promise<void> {
    let exitListener: ((sessionId: string) => void) | null = null;
    const sessionId = randomUUID();
    try {
      const previousActiveSessionId = this.sessionManager.getActiveSession()?.id ?? null;

      this.configLoader.reloadActiveProfileIfChanged();
      // A task's stored cliType may predate the UUID migration, or be a display
      // name the user picked in the scheduler UI — resolve it through the one
      // choke point so a renamed CLI type still spawns the right thing.
      const cli = this.configLoader.resolveCliType(task.cliType);
      if (!cli) {
        throw new Error(`Unknown CLI type: ${task.cliType}`);
      }

      exitListener = (exitedSessionId: string) => {
        if (exitedSessionId !== sessionId) return;
        this.ptyManager.off('exit', exitListener!);
        this.finishScheduledRun(task, sessionId);
      };
      this.ptyManager.on('exit', exitListener);

      const prompt = this.buildTaskPrompt(task);
      // The scheduler spawns through the same path as every other session, so
      // per-CLI env, the spawn/resume command chain, submit suffixes and
      // activity-dot seeding all behave identically here.
      spawnConfiguredSession({
        ptyManager: this.ptyManager,
        sessionManager: this.sessionManager,
        configLoader: this.configLoader,
        sessionId,
        cliType: cli.id,
        sessionName: `[scheduled] ${task.title}`,
        cwd: task.dirPath,
        extraArgs: task.cliParams,
        // Delivered as contextText — the same mechanism a user-created session
        // uses for its initial prompt. Handing the prompt to the spawn helper
        // means the helper owns delivery, including its own fallback when a CLI
        // has no init sequence; the scheduler no longer depends on a completion
        // callback it cannot guarantee will fire.
        ...(prompt.length > 0 ? { contextText: prompt } : {}),
        // Scheduled runs are background work, exactly as direct mode is.
        contextDeliveryContext: 'background' as const,
        onContextSubmitted: () => this.markRunDelivered(task, sessionId),
        onPromptCancel: (cancel) => this.promptCancellers.set(sessionId, cancel),
        fallbackCompleteDelayMs: cli.config.initialPromptDelay ?? 2000,
      });

      if (previousActiveSessionId && this.sessionManager.getSession(previousActiveSessionId)) {
        this.sessionManager.setActiveSession(previousActiveSessionId);
      }
      task.status = 'executing';
      task.sessionId = sessionId;
      // Without a prompt, starting the session was the whole job.
      task.run = { sessionId, ...(prompt.length === 0 ? { deliveredAt: Date.now() } : {}) };
      this.saveTasks();
      this.emit('task:changed', task);

      this.startWorkingPlan(task, sessionId);

      task.lastRunAt = Date.now();
      this.saveTasks();
      this.emit('task:changed', task);
      logger.info(`[ScheduledTaskManager] Task "${task.title}" running in background session ${sessionId}`);

    } catch (err) {
      if (exitListener) {
        this.ptyManager.off('exit', exitListener);
      }
      logger.error(`[ScheduledTaskManager] Failed to execute task "${task.title}" (${task.id}): ${err}`);
      task.status = 'failed';
      task.error = err instanceof Error ? err.message : String(err);
      task.completedAt = Date.now();

      this.recordHistory(task, 'failed', task.error);
      this.saveTasks();
      this.emit('task:changed', task);
    }
  }

  /** The task prompt, with plan references appended when the task carries any. */
  private buildTaskPrompt(task: ScheduledTask): string {
    if (task.planIds.length === 0) return task.initialPrompt;
    const planRefs = task.planIds.map(id => `- ${id}`).join('\n');
    return `${task.initialPrompt}\n\nPlan references:\n${planRefs}`;
  }

  /** Move the task's first plan into 'coding' as the session's working plan. */
  private startWorkingPlan(task: ScheduledTask, sessionId: string): void {
    const firstPlanId = task.planIds[0];
    if (!firstPlanId || !this.planManager) return;
    if (!this.planManager.getItem(firstPlanId)) return;
    this.planManager.setState(firstPlanId, 'coding', '');
    logger.info(`[ScheduledTaskManager] Set working plan ${firstPlanId} for session ${sessionId}`);
  }

  /** Clear the timer for a task if it exists. */
  private clearTimer(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
  }

  /** Save all tasks to disk. */
  private saveTasks(): void {
    if (!this.loaded) return;
    const tasksToSave = this.listTasks().filter(t => PENDING_STATUSES.has(t.status) || t.status === 'cancelled');
    saveScheduledTasks(tasksToSave, this.scheduledTasksFile, this.retainedDreamRows);
  }

  private getNextRunTime(task: ScheduledTask): Date {
    return task.nextRunAt ?? task.scheduledTime;
  }

  private computeInitialNextRunAt(
    scheduleKind: ScheduledTaskScheduleKind,
    scheduledTime: Date,
    cronExpression?: string,
    endDate?: Date,
  ): Date {
    if (scheduleKind !== 'cron') return scheduledTime;
    if (!cronExpression?.trim()) {
      throw new Error('Cron schedules require cronExpression');
    }
    const nextRunAt = CronEngine.nextRunTimeBeforeDate(cronExpression, scheduledTime, endDate);
    if (!nextRunAt) {
      throw new Error('Cron schedule has no next run before endDate');
    }
    return nextRunAt;
  }

  private completeOrReschedule(task: ScheduledTask): void {
    if (task.scheduleKind === 'interval') {
      const intervalMs = task.intervalMs ?? 0;
      if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
        task.status = 'failed';
        task.error = 'Interval schedules must be at least 1 minute';
        task.completedAt = Date.now();
        return;
      }
      const nextRunAt = new Date(Date.now() + intervalMs);
      task.status = 'pending';
      task.scheduledTime = nextRunAt;
      task.nextRunAt = nextRunAt;
      task.sessionId = undefined;
      task.error = undefined;
      this.scheduleTask(task);
      return;
    }
    if (task.scheduleKind === 'cron') {
      if (!task.cronExpression?.trim()) {
        task.status = 'failed';
        task.error = 'Cron schedules require cronExpression';
        task.completedAt = Date.now();
        return;
      }
      const nextRunAt = CronEngine.nextRunTimeBeforeDate(task.cronExpression, new Date(), task.endDate);
      if (!nextRunAt) {
        task.status = 'completed';
        task.completedAt = Date.now();
        task.sessionId = undefined;
        return;
      }
      task.status = 'pending';
      task.scheduledTime = nextRunAt;
      task.nextRunAt = nextRunAt;
      task.sessionId = undefined;
      task.error = undefined;
      this.scheduleTask(task);
      return;
    }
    task.status = 'completed';
    task.completedAt = Date.now();
  }

  private finishScheduledRun(task: ScheduledTask, sessionId: string): void {
    const cancel = this.promptCancellers.get(sessionId);
    if (cancel) { cancel(); this.promptCancellers.delete(sessionId); }
    // Snapshot before completeOrReschedule resets a recurring task to pending
    // and before sessionId is cleared below.
    this.recordHistory(task, 'done');
    this.completeOrReschedule(task);
    if (task.sessionId === sessionId && task.status !== 'pending') {
      task.sessionId = undefined;
    }
    try {
      if (this.sessionManager.getSession(sessionId)) {
        this.sessionManager.removeSession(sessionId, { force: true });
      }
    } catch (error) {
      logger.warn(`[ScheduledTaskManager] Failed to remove scheduled session ${sessionId}: ${error}`);
    }
    this.saveTasks();
    this.emit('task:changed', task);
    logger.info(`[ScheduledTaskManager] Task "${task.title}" finished in background session ${sessionId}`);
  }

  private async deliverScheduledPrompt(sessionId: string, prompt: string): Promise<void> {
    await deliverPromptSequenceToSession({
      sessionId,
      text: prompt,
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      deliveryContext: 'background',
    });
  }
}
