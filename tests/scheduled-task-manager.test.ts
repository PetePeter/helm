/**
 * ScheduledTaskManager Tests
 *
 * Tests use fakes (real implementations with in-memory state) rather than mocks.
 * Test real scheduling behavior with short timeouts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { ScheduledTaskManager, MAX_TIMER_DELAY_MS, DIRECT_TASK_PTY_WAIT_MS } from '../src/session/scheduled-task-manager.js';
import { normalizeProjectPath } from '../src/session/project-identity.js';
import { saveScheduledTasks } from '../src/session/persistence.js';
import { ProjectStore } from '../src/session/project-store.js';

/** The raw directory the tests schedule into, and the shape it is stored in. */
const TEST_DIR = 'X:\\\\coding\\\\test';
const TEST_DIR_NORMALIZED = normalizeProjectPath(TEST_DIR);

/**
 * The same directory written the way a careless caller would: trailing separator
 * everywhere, plus mixed case on Windows only — case folding is a win32-only part
 * of normalizeProjectPath, so asserting it elsewhere would fail on a case-sensitive
 * filesystem for reasons that have nothing to do with the code under test.
 */
const TEST_DIR_MESSY =
  process.platform === 'win32' ? 'X:\\\\Coding\\\\TEST\\\\' : `${TEST_DIR}\\\\`;

/**
 * Scheduled-task persistence resolves to one process-wide config path — the
 * real user config dir. Reading it makes these tests depend on whatever the
 * running app happens to have scheduled, and writing it races the other suite
 * that drives a ScheduledTaskManager. Keep the store in memory.
 */
vi.mock('../src/session/persistence.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  let stored: unknown[] = [];
  return {
    ...actual,
    saveScheduledTasks: (tasks: unknown[]) => { stored = tasks; },
    loadScheduledTasks: () => ({ status: 'loaded', tasks: stored, dreamRows: [] }),
  };
});
import type { ScheduledTask, ScheduledTaskHistoryEntry, CreateScheduledTaskParams } from '../src/types/scheduled-task.js';

// ─── Fakes for dependencies ─────────────────────────────────────────────────────

class FakeSessionManager {
  private readonly projectStore = new ProjectStore();
  private sessions = new Map<string, Record<string, unknown> & { id: string; cliType: string; workingDir: string }>();
  private activeSessionId: string | null = null;

  constructor() { this.projectStore.resolveForPath(TEST_DIR); }
  getSpawnCwdContext() { return { userProfileId: '1', projectStore: this.projectStore }; }

  spawn(cliType: string, workingDir: string, env?: Record<string, string>): string {
    const id = `session-${Date.now()}`;
    this.sessions.set(id, { id, cliType, workingDir });
    return id;
  }

  hasSession(id: string) { return this.sessions.has(id); }
  updateSession(id: string, patch: Record<string, unknown>) { Object.assign(this.sessions.get(id)!, patch); }
  getSession(id: string) { return this.sessions.get(id); }
  getActiveSession() { return this.activeSessionId ? this.sessions.get(this.activeSessionId) ?? null : null; }
  addSession(session: Record<string, unknown> & { id: string; cliType: string; workingDir: string }) {
    this.sessions.set(session.id, session);
    if (!this.activeSessionId) this.activeSessionId = session.id;
  }
  setActiveSession(id: string) { this.activeSessionId = id; }
  /** Mirrors SessionManager.setSessionFrozen: a thaw restarts the prompt clock. */
  setSessionFrozen(id: string, frozen: boolean) {
    this.updateSession(id, frozen ? { frozen } : { frozen, lastPromptAt: Date.now() });
  }
  removeSession(id: string) {
    this.sessions.delete(id);
    if (this.activeSessionId === id) this.activeSessionId = null;
  }
}

class FakePtyManager extends EventEmitter {
  private writes = new Map<string, string[]>();
  private activePids = new Set<string>();

  constructor() {
    super();
  }

  async spawnCommand(
    cliType: string,
    workingDir: string,
    _env?: Record<string, string>,
  ): Promise<{ pid: number; sessionId: string }> {
    const sessionId = `pty-${Date.now()}`;
    return { pid: 1234, sessionId };
  }

  spawn(options: { sessionId: string }): { pid: number } {
    this.activePids.add(options.sessionId);
    this.emit('spawn', options.sessionId);
    return { pid: 1234 + options.sessionId.length };
  }

  has(sessionId: string): boolean {
    return this.activePids.has(sessionId);
  }

  deliverText(sessionId: string, text: string, options?: { withReturn?: boolean; submitSuffix?: string }): void {
    if (!this.writes.has(sessionId)) this.writes.set(sessionId, []);
    const suffix = options?.submitSuffix ?? (options?.withReturn ? '\r' : '');
    this.writes.get(sessionId)!.push(text + suffix);
  }

  async nudgeResize(_sessionId: string): Promise<void> {}

  getWrites(sessionId: string): string[] {
    return this.writes.get(sessionId) ?? [];
  }

  write(sessionId: string, data: string): void {
    if (!this.writes.has(sessionId)) this.writes.set(sessionId, []);
    this.writes.get(sessionId)!.push(data);
  }

  emitExit(sessionId: string): void {
    this.activePids.delete(sessionId);
    this.emit('exit', sessionId, 0);
  }

  kill = vi.fn();
}

class FakePlanManager extends EventEmitter {
  plans = new Map<string, { id: string; title: string; status?: string }>();

  getItem(id: string) { return this.plans.get(id); }

  /** Mirrors PlanManager.completeItem's event. */
  complete(id: string) {
    const item = this.plans.get(id)!;
    item.status = 'done';
    this.emit('plan:completed', item);
  }
}

class FakeConfigLoader {
  submitSuffixByCli = new Map<string, string>();
  envByCli = new Map<string, Array<{ name: string; value: string }>>();
  /** CLI refs that resolve to nothing, as a deleted or misspelled type would. */
  unknownCliTypes = new Set<string>();
  /** CLI refs whose display name maps to more than one type. */
  ambiguousCliTypes = new Set<string>();

  getCliTypeEntry(cliType: string) {
    return {
      env: this.envByCli.get(cliType) ?? [],
      cliType,
      displayName: cliType,
      icon: cliType,
      spawnCommand: `echo ${cliType}`,
      resumeCommand: '',
      continueCommand: '',
      command: '{rawCommand}',
      sessions: {},
      bindings: {},
      sequences: {},
      submitSuffix: this.submitSuffixByCli.get(cliType),
      stickConfig: { mode: 'cursor' },
      dpadConfig: { autoRepeat: true },
    };
  }

  /** Mirrors ConfigLoader's single resolution choke point, throw included. */
  resolveCliType(ref: string) {
    if (this.ambiguousCliTypes.has(ref)) {
      throw new Error(`Ambiguous CLI type display name: ${ref}`);
    }
    if (!ref || this.unknownCliTypes.has(ref)) return null;
    return { id: ref, config: this.getCliTypeEntry(ref) };
  }

  getWorkingDirectories() { return [{ path: 'X:\\\\coding\\\\test', name: 'test' }]; }
  getMcpConfig() { return { authToken: 'test-token', port: 47373, enabled: true }; }
  reloadActiveProfileIfChanged() {}
}

/** In-memory history manager fake — captures appends without touching disk. */
class FakeHistoryManager extends EventEmitter {
  entries: ScheduledTaskHistoryEntry[] = [];
  append(entry: Omit<ScheduledTaskHistoryEntry, 'id'>): ScheduledTaskHistoryEntry {
    const created = { id: `h-${this.entries.length}`, ...entry } as ScheduledTaskHistoryEntry;
    this.entries.unshift(created);
    this.emit('history:changed');
    return created;
  }
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('ScheduledTaskManager', () => {
  let manager: ScheduledTaskManager;
  let sessionManager: FakeSessionManager;
  let ptyManager: FakePtyManager;
  let planManager: FakePlanManager;
  let configLoader: FakeConfigLoader;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionManager = new FakeSessionManager();
    ptyManager = new FakePtyManager();
    planManager = new FakePlanManager();
    configLoader = new FakeConfigLoader();
    manager = new ScheduledTaskManager(
      sessionManager as any,
      ptyManager as any,
      planManager as any,
      configLoader as any,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    manager.stop();
    saveScheduledTasks([]);
  });

  describe('when a linked plan completes', () => {
    const timer = (planIds: string[]): CreateScheduledTaskParams => ({
      title: 'Check', planIds, initialPrompt: 'check task', cliType: 'claude-code',
      scheduledTime: new Date(Date.now() + 60_000), scheduleKind: 'interval', intervalMs: 60_000,
      dirPath: 'X:\\coding\\test',
    });

    it('keeps a timer that still watches an open plan', () => {
      planManager.plans.set('p1', { id: 'p1', title: 'a' });
      planManager.plans.set('p2', { id: 'p2', title: 'b' });
      const { id } = manager.createTask(timer(['p1', 'p2']));

      planManager.complete('p1');

      expect(manager.getTask(id)?.status).toBe('pending');
    });
  });

  describe('createTask()', () => {

    it('rejects an unknown cliType instead of persisting a task that cannot run', () => {
      configLoader.unknownCliTypes.add('deleted-cli');

      expect(() => manager.createTask({
        title: 'Doomed',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'deleted-cli',
        scheduledTime: new Date(Date.now() + 10000),
        dirPath: TEST_DIR,
      })).toThrow(/Unknown CLI type/);

      expect(manager.listTasks()).toHaveLength(0);
    });
  });

  describe('edits and manual runs leave the schedule alone', () => {
    const daily = () => manager.createTask({
      title: 'Daily', planIds: [], initialPrompt: 'Tidy up', cliType: 'claude-code',
      scheduledTime: new Date(Date.now() + 60_000), scheduleKind: 'cron', cronExpression: '0 9 * * *', dirPath: TEST_DIR,
    });

    it('keeps nextRunAt when only the prompt, CLI or enabled state changes', () => {
      const task = daily();
      const before = task.nextRunAt!.getTime();

      manager.updateTask(task.id, { initialPrompt: 'Tidy up more' });
      manager.updateTask(task.id, { enabled: false });
      manager.updateTask(task.id, { cliType: 'codex' });
      manager.updateTask(task.id, { enabled: true });

      expect(manager.getTask(task.id)!.nextRunAt!.getTime()).toBe(before);
    });

    it('runs now as an extra occurrence', async () => {
      const task = daily();
      const before = task.nextRunAt!.getTime();

      expect(await manager.runTaskNow(task.id)).toBe(true);

      expect(manager.getTask(task.id)).toMatchObject({ status: 'executing', sessionId: expect.any(String) });
      expect(manager.getTask(task.id)!.nextRunAt!.getTime()).toBe(before);
      expect(await manager.runTaskNow('no-such-task')).toBe(false);
    });
  });

  describe('updateTask()', () => {

    it('keeps a task unscheduled across restart until a fresh future schedule is provided', async () => {
      const oldDue = new Date(Date.now() + 60_000);
      const task = manager.createTask({
        title: 'Recurring task',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: oldDue,
        scheduleKind: 'interval',
        intervalMs: 60_000,
        dirPath: TEST_DIR,
      });
      manager.start();

      const unscheduled = manager.updateTask(task.id, { scheduleKind: 'none' });
      expect(unscheduled).toMatchObject({
        status: 'pending',
        scheduleKind: 'none',
      });
      expect(unscheduled).not.toHaveProperty('intervalMs');
      expect(unscheduled).not.toHaveProperty('cronExpression');
      expect(unscheduled).not.toHaveProperty('endDate');
      expect(unscheduled).not.toHaveProperty('nextRunAt');

      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.getTask(task.id)?.status).toBe('pending');

      manager.stop();
      manager = new ScheduledTaskManager(
        sessionManager as any,
        ptyManager as any,
        planManager as any,
        configLoader as any,
      );
      manager.start();

      expect(manager.getTask(task.id)).toMatchObject({ status: 'pending', scheduleKind: 'none' });
      expect(manager.getTask(task.id)).not.toHaveProperty('nextRunAt');
      expect(() => manager.updateTask(task.id, { scheduleKind: 'once' })).toThrow(/scheduledTime/i);
      expect(() => manager.updateTask(task.id, {
        scheduleKind: 'once',
        scheduledTime: new Date(Date.now() - 1),
      })).toThrow(/future/i);
      expect(manager.getTask(task.id)?.scheduleKind).toBe('none');

      const freshDue = new Date(Date.now() + 10_000);
      manager.updateTask(task.id, { scheduleKind: 'once', scheduledTime: freshDue });
      expect(manager.getTask(task.id)?.nextRunAt).toEqual(freshDue);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(manager.getTask(task.id)?.status).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await vi.runOnlyPendingTimersAsync();
      const executing = manager.getTask(task.id);
      expect(executing?.status).toBe('executing');
      ptyManager.emitExit(executing!.sessionId!);
      expect(manager.getTask(task.id)?.status).toBe('completed');
    });
  });

  describe('scheduleTask()', () => {

    it('should not fire a task scheduled beyond the 32-bit timer limit until it is due', async () => {
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      const params: CreateScheduledTaskParams = {
        title: 'Distant Task',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() + thirtyDays),
        dirPath: 'X:\\\\coding\\\\test',
      };

      const task = manager.createTask(params);
      manager.start();

      // A raw setTimeout of 30 days is clamped to 1ms by Node, so this is the
      // window where the bug fired the task ~30 days early.
      await vi.advanceTimersByTimeAsync(1000);
      expect(manager.getTask(task.id)?.status).toBe('pending');

      // Cross the bounded wake: the timer fires, finds the task not yet due, re-arms.
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(manager.getTask(task.id)?.status).toBe('pending');

      // Reach the real due time — exactly one execution.
      await vi.advanceTimersByTimeAsync(thirtyDays - MAX_TIMER_DELAY_MS);
      const executing = manager.getTask(task.id);
      expect(executing?.status).toBe('executing');
      ptyManager.emitExit(executing!.sessionId!);
      expect(manager.getTask(task.id)?.status).toBe('completed');
    });

    it('should never fire a distant task that was cancelled during a bounded wake', () => {
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      const task = manager.createTask({
        title: 'Distant Cancelled Task',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() + thirtyDays),
        dirPath: 'X:\\\\coding\\\\test',
      });
      manager.start();

      vi.advanceTimersByTime(MAX_TIMER_DELAY_MS);
      expect(manager.cancelTask(task.id)).toBe(true);

      vi.advanceTimersByTime(thirtyDays);
      expect(manager.getTask(task.id)?.status).toBe('cancelled');
    });
  });

  describe('start()', () => {

    it('should preserve cron fields when loading pending tasks from persistence', () => {
      manager.createTask({
        title: 'Persisted Cron',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(2026, 4, 4, 8, 0, 0),
        scheduleKind: 'cron',
        cronExpression: '0 9 * * 1-5',
        endDate: new Date(2026, 11, 31, 23, 59, 59),
        dirPath: 'X:\\\\coding\\\\test',
      });
      manager.stop();

      const newManager = new ScheduledTaskManager(
        sessionManager as any,
        ptyManager as any,
        planManager as any,
        configLoader as any,
      );
      newManager.start();

      const loaded = newManager.listTasks()[0];
      expect(loaded.scheduleKind).toBe('cron');
      expect(loaded.cronExpression).toBe('0 9 * * 1-5');
      expect(loaded.endDate).toBeInstanceOf(Date);
      expect(loaded.nextRunAt).toBeInstanceOf(Date);

      newManager.stop();
    });

    it('heals a legacy task whose dirPath and cliType predate normalization', () => {
      // Written straight to the store in the pre-migration shape, bypassing
      // createTask — that is exactly how these tasks exist on disk today.
      saveScheduledTasks([{
        id: 'legacy-1',
        title: 'Legacy',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'Claude Code',
        scheduledTime: new Date(Date.now() + 10000),
        scheduleKind: 'once',
        dirPath: TEST_DIR_MESSY,
        status: 'pending',
        createdAt: Date.now(),
      } as ScheduledTask]);

      const newManager = new ScheduledTaskManager(
        sessionManager as any,
        ptyManager as any,
        planManager as any,
        configLoader as any,
      );
      newManager.start();

      const loaded = newManager.listTasks()[0];
      expect(loaded.dirPath).toBe(TEST_DIR_NORMALIZED);
      expect(loaded.cliType).toBe('Claude Code'); // resolved id; the fake echoes the ref back

      newManager.stop();
    });

    it('keeps a legacy task loadable when its CLI type no longer resolves', () => {
      configLoader.unknownCliTypes.add('deleted-cli');
      saveScheduledTasks([{
        id: 'legacy-2',
        title: 'Legacy Broken',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'deleted-cli',
        scheduledTime: new Date(Date.now() + 10000),
        scheduleKind: 'once',
        dirPath: TEST_DIR,
        status: 'pending',
        createdAt: Date.now(),
      } as ScheduledTask]);

      const newManager = new ScheduledTaskManager(
        sessionManager as any,
        ptyManager as any,
        planManager as any,
        configLoader as any,
      );
      newManager.start();

      expect(newManager.listTasks()).toHaveLength(1);
      expect(newManager.listTasks()[0].cliType).toBe('deleted-cli');

      newManager.stop();
    });

    it('should execute tasks with past scheduledTime immediately', async () => {
      const params: CreateScheduledTaskParams = {
        title: 'Past Task',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() - 5000),
        dirPath: 'X:\\\\coding\\\\test',
      };

      manager.createTask(params);
      manager.start();
      await vi.runOnlyPendingTimersAsync();

      const executing = manager.getTask(manager.listTasks()[0].id);
      expect(executing?.status).toBe('executing');
      ptyManager.emitExit(executing!.sessionId!);
      expect(manager.getTask(executing!.id)?.status).toBe('completed');
    });
  });

  describe('executeTask()', () => {

    it('should complete one-shot tasks and close the background session', async () => {
      const params: CreateScheduledTaskParams = {
        title: 'Test',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() - 1000),
        dirPath: 'X:\\\\coding\\\\test',
      };

      const task = manager.createTask(params);
      manager.start();

      await vi.runOnlyPendingTimersAsync();

      const updated = manager.getTask(task.id);
      expect(updated?.status).toBe('executing');
      expect(updated?.sessionId).toBeTruthy();
      ptyManager.emitExit(updated!.sessionId!);
      expect(manager.getTask(task.id)?.status).toBe('completed');
      expect(sessionManager.getSession(updated!.sessionId!)).toBeUndefined();
      expect(ptyManager.kill).not.toHaveBeenCalled();
    });

    it('should reschedule cron tasks after execution', async () => {
      vi.setSystemTime(new Date(2026, 4, 4, 8, 59, 0));
      const task = manager.createTask({
        title: 'Cron Report',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(2026, 4, 4, 8, 59, 0),
        scheduleKind: 'cron',
        cronExpression: '0 9 * * 1-5',
        dirPath: 'X:\\\\coding\\\\test',
      });

      expect(task.nextRunAt?.getHours()).toBe(9);
      expect(task.nextRunAt?.getMinutes()).toBe(0);
      manager.start();
      vi.advanceTimersByTime(61_000);
      await vi.runOnlyPendingTimersAsync();

      const running = manager.getTask(task.id);
      expect(running?.status).toBe('executing');
      vi.setSystemTime(new Date(2026, 4, 4, 9, 1, 0));
      ptyManager.emitExit(running!.sessionId!);
      const updated = manager.getTask(task.id);
      expect(updated?.status).toBe('pending');
      expect(updated?.nextRunAt?.getDate()).toBe(5);
      expect(updated?.nextRunAt?.getHours()).toBe(9);
      expect(updated?.nextRunAt?.getMinutes()).toBe(0);
    });

    it('should complete cron tasks when the next run is past endDate', async () => {
      vi.setSystemTime(new Date(2026, 4, 4, 8, 59, 0));
      const task = manager.createTask({
        title: 'Cron Ends',
        planIds: [],
        initialPrompt: 'Test',
        cliType: 'claude-code',
        scheduledTime: new Date(2026, 4, 4, 8, 59, 0),
        scheduleKind: 'cron',
        cronExpression: '0 9 * * *',
        endDate: new Date(2026, 4, 4, 9, 30, 0),
        dirPath: 'X:\\\\coding\\\\test',
      });

      manager.start();
      vi.advanceTimersByTime(61_000);
      await vi.runOnlyPendingTimersAsync();

      const running = manager.getTask(task.id);
      expect(running?.status).toBe('executing');
      vi.setSystemTime(new Date(2026, 4, 4, 9, 1, 0));
      ptyManager.emitExit(running!.sessionId!);
      const completed = manager.getTask(task.id);
      expect(completed?.status).toBe('completed');
      expect(completed?.sessionId).toBeUndefined();
    });
  });

  describe('direct mode', () => {

    it('still fails at fire time when the target session dies after creation', async () => {
      const targetId = 'session-dies-later';
      sessionManager.addSession({ id: targetId, cliType: 'claude-code', workingDir: TEST_DIR });
      ptyManager.spawn({ sessionId: targetId });

      manager.createTask({
        title: 'Dies Later',
        planIds: [],
        initialPrompt: 'hello',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() - 1000),
        dirPath: TEST_DIR,
        mode: 'direct',
        targetSessionId: targetId,
      });
      sessionManager.removeSession(targetId);

      manager.start();
      await vi.runOnlyPendingTimersAsync();

      const failed = manager.listTasks()[0];
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('not found');
    });

    it('parses scheduler sequence tokens before applying the target CLI submit suffix', async () => {
      const targetId = 'session-direct-sequence';
      sessionManager.addSession({ id: targetId, cliType: 'claude-code', workingDir: 'X:\\\\coding\\\\test' });
      ptyManager.spawn({ sessionId: targetId });
      configLoader.submitSuffixByCli.set('claude-code', '\\r\\n');

      manager.createTask({
        title: 'Sequence Prompt',
        planIds: [],
        initialPrompt: 'hello{Enter}there{Space}',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() - 1000),
        dirPath: 'X:\\\\coding\\\\test',
        mode: 'direct',
        targetSessionId: targetId,
      });

      manager.start();
      await vi.runOnlyPendingTimersAsync();

      expect(ptyManager.getWrites(targetId)).toEqual(['hello', '\r\n', 'there', ' ']);
    });
  });

  describe('history recording', () => {
    let history: FakeHistoryManager;
    let historyManager: ScheduledTaskManager;

    beforeEach(() => {
      history = new FakeHistoryManager();
      historyManager = new ScheduledTaskManager(
        sessionManager as any,
        ptyManager as any,
        planManager as any,
        configLoader as any,
        history as any,
      );
    });

    afterEach(() => {
      historyManager.stop();
      saveScheduledTasks([]);
    });

    it('appends one done entry (with setup fields, no stdout) when a spawn task completes', async () => {
      historyManager.createTask({
        title: 'Spawn Run',
        planIds: ['plan-a'],
        initialPrompt: 'do the thing',
        cliType: 'claude-code',
        scheduledTime: new Date(Date.now() - 1000),
        dirPath: 'X:\\\\coding\\\\test',
      });
      historyManager.start();
      await vi.runOnlyPendingTimersAsync();

      const running = historyManager.listTasks()[0];
      ptyManager.emitExit(running.sessionId!);

      expect(history.entries).toHaveLength(1);
      const entry = history.entries[0];
      expect(entry.outcome).toBe('done');
      expect(entry.title).toBe('Spawn Run');
      expect(entry.initialPrompt).toBe('do the thing');
      expect(entry.cliType).toBe('claude-code');
      expect(entry.dirPath).toBe(TEST_DIR_NORMALIZED);
      expect(entry.planIds).toEqual(['plan-a']);
      expect(entry.ranAt).toBeGreaterThan(0);
      expect(entry).not.toHaveProperty('stdout');
    });
  });

  describe('a direct task whose target is frozen', () => {
    const targetId = 'session-frozen-target';
    let history: FakeHistoryManager;
    let compacts: Array<{ sessionId: string; prompt: string }>;
    let frozenManager: ScheduledTaskManager;

    beforeEach(() => {
      history = new FakeHistoryManager();
      compacts = [];
      frozenManager = new ScheduledTaskManager(
        sessionManager as any, ptyManager as any, planManager as any, configLoader as any, history as any,
        { quickCompact: async (sessionId, prompt) => { compacts.push({ sessionId, prompt }); sessionManager.setSessionFrozen(sessionId, false); } },
      );
      sessionManager.addSession({ id: targetId, cliType: 'claude-code', workingDir: TEST_DIR, frozen: true });
      ptyManager.spawn({ sessionId: targetId });
    });

    afterEach(() => {
      frozenManager.stop();
      saveScheduledTasks([]);
    });

    const watchdog = (extra: Partial<CreateScheduledTaskParams> = {}): CreateScheduledTaskParams => ({
      title: 'Watchdog', planIds: [], initialPrompt: 'poke', cliType: 'claude-code',
      scheduledTime: new Date(Date.now() - 1000), scheduleKind: 'interval', intervalMs: 15 * 60_000,
      dirPath: TEST_DIR, mode: 'direct', targetSessionId: targetId, ...extra,
    });

    async function fire(params: CreateScheduledTaskParams) {
      const { id } = frozenManager.createTask(params);
      frozenManager.start();
      // Long enough for delivery, well short of the next 15-minute run.
      await vi.advanceTimersByTimeAsync(5_000);
      return frozenManager.getTask(id)!;
    }

    it('skips the run by default, leaves the session frozen and keeps the interval going', async () => {
      const task = await fire(watchdog());

      expect(task.status).toBe('pending');
      expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
      expect(history.entries[0].outcome).toBe('skipped');
      expect(sessionManager.getSession(targetId)?.frozen).toBe(true);
      expect(ptyManager.getWrites(targetId)).toEqual([]);
    });

    it('unfreezes the session and delivers the prompt when onFrozen is unfreeze', async () => {
      const task = await fire(watchdog({ onFrozen: 'unfreeze' }));

      expect(sessionManager.getSession(targetId)?.frozen).toBe(false);
      expect(ptyManager.getWrites(targetId)).toEqual(expect.arrayContaining([expect.stringContaining('poke')]));
      expect(history.entries[0].outcome).toBe('done');
      expect(task.status).toBe('pending');
    });

    it('records a failed quick compact but keeps a recurring task scheduled', async () => {
      frozenManager.stop();
      frozenManager = new ScheduledTaskManager(
        sessionManager as any, ptyManager as any, planManager as any, configLoader as any, history as any,
        { quickCompact: async () => { throw new Error('No CLI transcript recorded'); } },
      );
      const task = await fire(watchdog({ onFrozen: 'quickCompact' }));

      expect(history.entries[0].outcome).toBe('failed');
      expect(history.entries[0].error).toContain('No CLI transcript');
      expect(task.status).toBe('pending');
      expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('failure recovery', () => {
    const targetId = 'session-failing-target';

    beforeEach(() => {
      sessionManager.addSession({ id: targetId, cliType: 'claude-code', workingDir: TEST_DIR });
    });

    const direct = (extra: Partial<CreateScheduledTaskParams> = {}): CreateScheduledTaskParams => ({
      title: 'Poke', planIds: [], initialPrompt: 'poke', cliType: 'claude-code',
      scheduledTime: new Date(Date.now() - 1000), dirPath: TEST_DIR, mode: 'direct', targetSessionId: targetId, ...extra,
    });

    it('keeps an interval task alive when one run fails, showing the last error', async () => {
      const { id } = manager.createTask(direct({ scheduleKind: 'interval', intervalMs: 60_000 }));
      manager.start();
      await vi.advanceTimersByTimeAsync(DIRECT_TASK_PTY_WAIT_MS);

      const task = manager.getTask(id)!;
      expect(task.status).toBe('pending');
      expect(task.error).toContain('PTY is not running');
      expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    });

    it('delivers an overdue task once the target PTY is respawned after boot', async () => {
      const { id } = manager.createTask(direct());
      manager.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(manager.getTask(id)!.status).toBe('pending');

      ptyManager.spawn({ sessionId: targetId });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(manager.getTask(id)!.status).toBe('completed');
      expect(ptyManager.getWrites(targetId).join('')).toContain('poke');
    });

    it('revives a failed task through updateTask', async () => {
      const { id } = manager.createTask(direct());
      manager.start();
      await vi.advanceTimersByTimeAsync(DIRECT_TASK_PTY_WAIT_MS);
      const at = new Date(Date.now() + 10 * 60_000);

      const revived = manager.updateTask(id, { scheduledTime: at, scheduleKind: 'interval', intervalMs: 60_000 });

      expect(revived?.status).toBe('pending');
      expect(revived?.error).toBeUndefined();
      expect(revived?.nextRunAt?.getTime()).toBe(at.getTime());
    });
  });
});
