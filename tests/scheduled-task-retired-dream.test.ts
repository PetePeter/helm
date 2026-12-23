/**
 * What the scheduler may do to scheduled-tasks.yaml.
 *
 * Dreaming is retired. Rows an older version saved must never run, and may only
 * leave scheduled-tasks.yaml once a verified startup backup holds that file.
 * Real persistence on a temp file: the point is what is on disk afterwards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { ScheduledTaskManager } from '../src/session/scheduled-task-manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { makeTempRoot } from './helpers/temp-root.js';

// Real fs, except that one path can be made unreadable: access rights cannot be
// taken away portably, and existsSync answers false for such a path.
const denied = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    existsSync: (path: string) => path !== denied.path && real.existsSync(path),
    readFileSync: (path: string, ...rest: [never]) => {
      if (path === denied.path) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return real.readFileSync(path, ...rest);
    },
  };
});

const DIR = 'X:\\coding\\retired-dream';
const HOUR = 60 * 60_000;
const NOW = new Date(2026, 4, 4, 12, 0, 0);

class FakePty extends EventEmitter {
  spawned: string[] = [];
  spawn(options: { sessionId: string }) { this.spawned.push(options.sessionId); return { pid: 1 }; }
  has(id: string) { return this.spawned.includes(id); }
  async deliverText() {}
  write() {}
  async nudgeResize() {}
}

class FakeSessions {
  private readonly projectStore = new ProjectStore();
  readonly rows = new Map<string, Record<string, unknown>>();
  constructor() { this.projectStore.resolveForPath(DIR); }
  getSpawnCwdContext() { return { userProfileId: '1', projectStore: this.projectStore }; }
  hasSession(id: string) { return this.rows.has(id); }
  getSession(id: string) { return this.rows.get(id); }
  getActiveSession() { return null; }
  addSession(row: Record<string, unknown> & { id: string }) { this.rows.set(row.id, row); }
  updateSession(id: string, patch: Record<string, unknown>) { Object.assign(this.rows.get(id)!, patch); }
  setActiveSession() {}
  removeSession(id: string) { this.rows.delete(id); }
}

const config = {
  getCliTypeEntry: (cliType: string) => ({ env: [], cliType, displayName: cliType, spawnCommand: 'echo x', initialPrompt: [], initialPromptDelay: 10 }),
  resolveCliType(ref: string) { return ref ? { id: ref, config: this.getCliTypeEntry(ref) } : null; },
  getMcpConfig: () => ({ authToken: 'test-token', port: 47373, enabled: true }),
  reloadActiveProfileIfChanged() {},
};

const dreamRow = {
  id: 'dream-1', title: 'Memory Dreaming', planIds: [], initialPrompt: 'Prompt set in Settings', cliType: 'claude',
  // Overdue and enabled: the old version would fire this the moment it starts.
  scheduledTime: new Date(NOW.getTime() - HOUR).toISOString(), nextRunAt: new Date(NOW.getTime() - HOUR).toISOString(),
  scheduleKind: 'cron', cronExpression: '0 9 * * *', dirPath: DIR, projectId: 'p', systemKind: 'dream', enabled: true,
  userPrompt: 'My addendum', status: 'pending', createdAt: 1,
};
const failedDreamRow = { ...dreamRow, id: 'dream-2', status: 'failed' };
const ordinaryRow = {
  id: 'ordinary-1', title: 'Nightly report', planIds: [], initialPrompt: 'Write the report', cliType: 'claude',
  scheduledTime: new Date(NOW.getTime() + HOUR).toISOString(), nextRunAt: new Date(NOW.getTime() + HOUR).toISOString(),
  scheduleKind: 'once', dirPath: DIR, status: 'pending', createdAt: 1, futureField: { keep: true },
};

describe('retired dream rows in an old scheduler file', () => {
  let root: string;
  let file: string;
  let pty: FakePty;
  let sessions: FakeSessions;
  let manager: ScheduledTaskManager | undefined;

  const create = (backupContains?: (path: string) => boolean) => {
    manager = new ScheduledTaskManager(
      sessions as never, pty as never, { getItem: () => undefined } as never, config as never,
      undefined, { backupContains }, file,
    );
    return manager;
  };
  const start = (backupContains?: (path: string) => boolean) => {
    create(backupContains).start();
    return manager!;
  };
  const newTask = {
    title: 'New', planIds: [], initialPrompt: 'x', cliType: 'claude', dirPath: DIR,
    scheduledTime: new Date(NOW.getTime() + 2 * HOUR),
  };
  const onDisk = () => (YAML.parse(readFileSync(file, 'utf8')) as { tasks: Array<Record<string, unknown>> }).tasks;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    root = makeTempRoot('helm-retired-dream-');
    file = join(root, 'scheduled-tasks.yaml');
    writeFileSync(file, YAML.stringify({ tasks: [dreamRow, ordinaryRow, failedDreamRow] }));
    pty = new FakePty();
    sessions = new FakeSessions();
  });

  afterEach(() => {
    denied.path = undefined;
    manager?.stop();
    manager = undefined;
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('removes them at start when the backup holds the file, and still runs the ordinary task', async () => {
    const running = start(path => path === file);

    expect(onDisk()).toEqual([expect.objectContaining({ id: 'ordinary-1', futureField: { keep: true } })]);
    expect(running.listTasks().map(task => task.id)).toEqual(['ordinary-1']);

    await vi.advanceTimersByTimeAsync(HOUR + 1000);
    expect([...sessions.rows.values()].map(row => row.name)).toEqual(['[scheduled] Nightly report']);
  });

  it.each([
    ['there is no backup proof', undefined],
    ['the backup does not hold this file', () => false],
  ])('keeps them unchanged on disk and never runs them when %s', async (_name, proof) => {
    const running = start(proof);

    expect(running.listTasks().map(task => task.id)).toEqual(['ordinary-1']);
    expect(running.getTask('dream-1')).toBeNull();
    expect(running.updateTask('dream-1', { enabled: true })).toBeNull();
    expect(await running.runTaskNow('dream-1')).toBe(false);

    running.updateTask('ordinary-1', { title: 'Renamed' });
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    running.stop();

    expect([...sessions.rows.values()].map(row => row.name)).toEqual(['[scheduled] Renamed']);
    expect(onDisk().filter(row => row.systemKind === 'dream')).toEqual([dreamRow, failedDreamRow]);
  });

  it('removes rows kept earlier once a later start has the proof', () => {
    start().stop();
    expect(onDisk()).toHaveLength(3);

    start(() => true);
    expect(onDisk().map(row => row.id)).toEqual(['ordinary-1']);
  });

  it('leaves the file byte for byte the same when stopped without ever starting', () => {
    const before = readFileSync(file);
    create(() => true).stop();
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('keeps every saved row when a task is created before start', () => {
    create().createTask(newTask);
    manager!.stop();
    expect(onDisk().map(row => row.title)).toEqual(['Nightly report', 'New', 'Memory Dreaming', 'Memory Dreaming']);
  });

  it.each([
    ['a duplicate key', () => `${YAML.stringify({ tasks: [dreamRow, ordinaryRow] })}    title: Second title\n`],
    ['no task list', () => 'tasks: not-a-list\n'],
  ])('never writes over a file it could not read: %s', (_name, content) => {
    writeFileSync(file, content());
    const before = readFileSync(file);

    const running = start(() => true);
    expect(running.listTasks()).toEqual([]);
    // Accepting it would lose the task silently at the next restart.
    expect(() => running.createTask(newTask)).toThrow(/scheduled-tasks\.yaml/);
    running.stop();

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(sessions.rows.size).toBe(0);
  });

  it.each(['before start', 'after start'])('leaves the file alone when one saved row cannot be restored: %s', when => {
    const { nextRunAt: _next, cronExpression: _cron, ...rest } = ordinaryRow as Record<string, unknown>;
    const broken = { ...rest, id: 'broken-1', scheduleKind: 'cron' };
    // The valid rows around it are what a partial load would erase.
    writeFileSync(file, YAML.stringify({ tasks: [{ ...ordinaryRow, id: 'ordinary-0' }, broken, ordinaryRow, dreamRow] }));
    const before = readFileSync(file);

    const running = create(() => true);
    if (when === 'after start') running.start();
    expect(() => running.createTask(newTask)).toThrow(/scheduled-tasks\.yaml/);
    expect(() => running.createTask(newTask)).toThrow(/scheduled-tasks\.yaml/);
    expect(running.listTasks()).toEqual([]);
    running.stop();

    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it.each([
    ['a pending row without scheduledTime', { ...ordinaryRow, id: 'broken-1', scheduledTime: undefined }],
    ['an executing row without scheduledTime', { ...ordinaryRow, id: 'broken-1', status: 'executing', scheduledTime: undefined }],
    ['an invalid scheduledTime', { ...ordinaryRow, id: 'broken-1', scheduledTime: 'next tuesday' }],
    ['an invalid nextRunAt', { ...ordinaryRow, id: 'broken-1', nextRunAt: 'soon' }],
    ['an invalid endDate', { ...ordinaryRow, id: 'broken-1', endDate: 'never' }],
    ['a list entry that is not a task', 'just text'],
  ])('runs nothing and leaves the file alone beside a due task: %s', async (_name, broken) => {
    const past = new Date(NOW.getTime() - HOUR).toISOString();
    const dueRow = { ...ordinaryRow, id: 'due-1', scheduledTime: past, nextRunAt: past };
    writeFileSync(file, YAML.stringify({ tasks: [dueRow, broken] }));
    const before = readFileSync(file);

    const running = start(() => true);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(() => running.createTask(newTask)).toThrow(/scheduled-tasks\.yaml/);
    running.stop();

    expect(sessions.rows.size).toBe(0);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it.each(['completed', 'failed', 'cancelled'])('is not stopped by a bad date on a %s row', status => {
    writeFileSync(file, YAML.stringify({ tasks: [
      ordinaryRow,
      { ...ordinaryRow, id: 'old-1', status, scheduledTime: undefined },
      { ...ordinaryRow, id: 'old-2', status, scheduledTime: 'next tuesday' },
    ] }));
    start().createTask(newTask);
    expect(onDisk().map(row => row.title)).toEqual(['Nightly report', 'New']);
  });

  it('does not take a file it may not read for a missing one', () => {
    const before = readFileSync(file);
    denied.path = file;
    const running = start(() => true);
    expect(() => running.createTask(newTask)).toThrow(/EACCES/);
    running.stop();

    denied.path = undefined;
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('works again after the unreadable file is repaired', () => {
    writeFileSync(file, 'tasks: not-a-list\n');
    const running = start();
    writeFileSync(file, YAML.stringify({ tasks: [ordinaryRow] }));

    running.createTask(newTask);
    running.stop();
    expect(onDisk().map(row => row.title)).toEqual(['Nightly report', 'New']);
  });

  it('starts empty and saves normally when there is no file yet', () => {
    rmSync(file);
    start().createTask(newTask);
    expect(onDisk().map(row => row.title)).toEqual(['New']);
  });
});
