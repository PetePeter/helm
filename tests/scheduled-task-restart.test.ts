/**
 * A scheduled run that is still open when Helm goes down.
 *
 * P-3138: every open run was reset to pending at the next start and, being overdue, sent its prompt again.
 * Real scheduler, spawn and delivery path, terminal layer and YAML files; only the shell process is fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { ScheduledTaskManager } from '../src/session/scheduled-task-manager.js';
import { ScheduledTaskHistoryManager } from '../src/session/scheduled-task-history-manager.js';
import { SessionManager } from '../src/session/manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { PtyManager, type PtyProcess } from '../src/session/pty-manager.js';
import type { CreateScheduledTaskParams } from '../src/types/scheduled-task.js';
import { makeTempRoot } from './helpers/temp-root.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date(2026, 4, 4, 12, 0, 0);
const PROMPT = 'Write the report';

const config = {
  getCliTypeEntry: (cliType: string) => ({ env: [], displayName: cliType, spawnCommand: 'mock-cli', initialPrompt: [], initialPromptDelay: 10 }),
  resolveCliType(ref: string) { return ref ? { id: ref, config: this.getCliTypeEntry(ref) } : null; },
  getMcpConfig: () => ({ authToken: 'test-token', port: 47373, enabled: true }),
  reloadActiveProfileIfChanged() {},
};

class FakeShell implements PtyProcess {
  pid = 4321;
  written = '';
  private exit?: (event: { exitCode: number }) => void;
  private data?: (output: string) => void;
  onData(callback: (output: string) => void): void { this.data = callback; }
  onExit(callback: (event: { exitCode: number }) => void): void { this.exit = callback; }
  /** Answers each Enter, or delivery verification sends the prompt again. */
  write(data: string): void { this.written += data; if (data.includes('\r')) this.data?.('working\r\n'); }
  resize(): void {}
  kill(): void { this.exit?.({ exitCode: 0 }); }
}

describe('a scheduled run still open when Helm restarts', () => {
  let root: string;
  let tasksFile: string;
  let historyFile: string;
  let running: { quit: () => void } | undefined;

  /** One Helm process: everything in memory is new, only the files carry over. */
  const startHelm = (options: { holdDelivery?: boolean; writable?: boolean; targetSession?: string } = {}) => {
    const shells: FakeShell[] = [];
    const pty = new PtyManager({ spawn: () => { const shell = new FakeShell(); shells.push(shell); return shell; } });
    if (options.holdDelivery) pty.setDeliveryGate(() => new Promise(() => {}));
    if (options.writable === false) pty.setWriteGate(() => false);
    const projectStore = new ProjectStore();
    projectStore.resolveForPath(root);
    const sessions = new SessionManager({ userProfileId: '1', sessionsFile: join(root, 'sessions.yaml'), projectStore });
    if (options.targetSession) {
      sessions.addSession({ id: options.targetSession, name: 'target', cliType: 'mock', processId: 1, workingDir: root } as never);
      pty.spawn({ sessionId: options.targetSession, cwd: root });
    }
    const history = new ScheduledTaskHistoryManager(Date.now, historyFile);
    const scheduler = new ScheduledTaskManager(
      sessions, pty, { getItem: () => undefined } as never, config as never, history, {}, tasksFile,
    );
    scheduler.start();
    const helm = {
      scheduler,
      history,
      prompts: () => shells.reduce((total, shell) => total + shell.written.split(PROMPT).length - 1, 0),
      spawns: () => shells.length,
      quit: () => { pty.beginShutdown(); scheduler.stop(); void pty.killAll(); running = undefined; },
    };
    running = helm;
    return helm;
  };

  const settle = () => vi.advanceTimersByTimeAsync(30_000);
  const savedRows = () => (YAML.parse(readFileSync(tasksFile, 'utf8')) as { tasks: Record<string, any>[] }).tasks;
  const task = (extra: Partial<CreateScheduledTaskParams> = {}): CreateScheduledTaskParams => ({
    title: 'Report', planIds: [], initialPrompt: PROMPT, cliType: 'mock', dirPath: root,
    scheduledTime: new Date(Date.now() + MINUTE), ...extra,
  });

  beforeEach(() => {
    root = makeTempRoot('scheduled-restart-');
    tasksFile = join(root, 'scheduled-tasks.yaml');
    historyFile = join(root, 'history.yaml');
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    running?.quit();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('sends a one-shot once, also after two restarts', async () => {
    const first = startHelm();
    const { id } = first.scheduler.createTask(task());
    await vi.advanceTimersByTimeAsync(MINUTE + 30_000);
    expect(first.prompts()).toBe(1);
    expect(first.scheduler.getTask(id)?.status).toBe('executing');
    first.quit();

    const second = startHelm();
    await settle();
    expect(second.spawns()).toBe(0);
    expect(second.scheduler.getTask(id)?.status).toBe('completed');
    second.quit();

    const third = startHelm();
    await settle();
    expect(third.spawns()).toBe(0);
    expect(third.history.list().map(entry => entry.outcome)).toEqual(['done']);
    // When it ran, not when Helm came back.
    expect(third.history.list()[0].ranAt).toBeLessThan(NOW.getTime() + MINUTE + 10_000);
  });

  it('does not run a one-shot at its due time when it was started by hand before the restart', async () => {
    const first = startHelm();
    const { id } = first.scheduler.createTask(task({ scheduledTime: new Date(Date.now() + HOUR) }));
    await first.scheduler.runTaskNow(id);
    await settle();
    expect(first.prompts()).toBe(1);
    first.quit();

    const second = startHelm();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(second.spawns()).toBe(0);
  });

  it.each([
    ['held behind a start-up question', { holdDelivery: true }],
    ['refused by the terminal', { writable: false }],
  ])('retries once when the prompt was still %s', async (_case, blocked) => {
    const first = startHelm(blocked);
    first.scheduler.createTask(task());
    await vi.advanceTimersByTimeAsync(MINUTE + 30_000);
    expect(first.spawns()).toBe(1);
    expect(first.prompts()).toBe(0);
    first.quit();

    const second = startHelm();
    await settle();
    expect(second.prompts()).toBe(1);
    second.quit();

    const third = startHelm();
    await settle();
    expect(third.spawns()).toBe(0);
  });

  it('counts a prompt sent in parts as delivered only after its last part', async () => {
    const first = startHelm();
    first.scheduler.createTask(task({ initialPrompt: `${PROMPT}{Enter}{Wait 60000}second part` }));
    await vi.advanceTimersByTimeAsync(MINUTE + 30_000);
    expect(first.prompts()).toBe(1);
    expect(savedRows()[0].run.deliveredAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(savedRows()[0].run.deliveredAt).toEqual(expect.any(Number));
  });

  it.each([
    ['interval', { scheduleKind: 'interval', intervalMs: HOUR }, HOUR],
    ['cron', { scheduleKind: 'cron', cronExpression: '1 * * * *', scheduledTime: NOW }, HOUR],
  ] as const)('gives a delivered %s task no extra run, and runs it at its next time', async (_kind, schedule, period) => {
    const first = startHelm();
    const { id } = first.scheduler.createTask(task(schedule));
    await vi.advanceTimersByTimeAsync(MINUTE + 30_000);
    expect(first.prompts()).toBe(1);
    first.quit();

    const second = startHelm();
    await settle();
    expect(second.spawns()).toBe(0);
    const next = second.scheduler.getTask(id)!;
    expect(next.status).toBe('pending');
    expect(next.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    await vi.advanceTimersByTimeAsync(period);
    expect(second.prompts()).toBe(1);
  });

  it('keeps the next run of a repeating task that was started by hand', async () => {
    const due = NOW.getTime() + 5 * HOUR;
    const first = startHelm();
    const { id } = first.scheduler.createTask(task({ scheduleKind: 'interval', intervalMs: HOUR, scheduledTime: new Date(due) }));
    await first.scheduler.runTaskNow(id);
    await settle();
    first.quit();

    const second = startHelm();
    await settle();
    expect(second.spawns()).toBe(0);
    expect(second.scheduler.getTask(id)).toMatchObject({ status: 'pending', nextRunAt: new Date(due) });
  });

  it('does not repeat an open run saved by an older Helm, and records that its delivery is unknown', async () => {
    const past = new Date(NOW.getTime() - HOUR).toISOString();
    const row = {
      planIds: [], initialPrompt: PROMPT, cliType: 'mock', dirPath: root, scheduledTime: past, nextRunAt: past,
      status: 'executing', createdAt: 1, lastRunAt: NOW.getTime() - HOUR, futureField: { keep: true },
    };
    writeFileSync(tasksFile, YAML.stringify({ tasks: [
      { ...row, id: 'once', title: 'once', scheduleKind: 'once', sessionId: 's1' },
      // A mark from an earlier run says nothing about this one.
      { ...row, id: 'hourly', title: 'hourly', scheduleKind: 'interval', intervalMs: HOUR, sessionId: 's2', run: { sessionId: 'earlier' } },
    ] }));

    const helm = startHelm();
    await settle();
    expect(helm.spawns()).toBe(0);
    expect(helm.history.list().map(entry => [entry.title, entry.outcome]).sort()).toEqual([['hourly', 'unknown'], ['once', 'unknown']]);
    expect(savedRows()).toEqual([expect.objectContaining({ id: 'hourly', status: 'pending', futureField: { keep: true } })]);
  });

  it('retries an interrupted task that targets an existing session', async () => {
    const past = new Date(NOW.getTime() - HOUR).toISOString();
    writeFileSync(tasksFile, YAML.stringify({ tasks: [{
      id: 'direct', title: 'direct', planIds: [], initialPrompt: PROMPT, cliType: 'mock', dirPath: root, scheduleKind: 'once',
      scheduledTime: past, nextRunAt: past, status: 'executing', createdAt: 1, mode: 'direct', targetSessionId: 'target', sessionId: 'target',
    }] }));

    const helm = startHelm({ targetSession: 'target' });
    await settle();
    expect(helm.prompts()).toBe(1);
    expect(helm.scheduler.getTask('direct')?.status).toBe('completed');
  });
});
