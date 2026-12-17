import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnConfiguredSession } from '../src/session/configured-session-spawn.js';
import { SessionManager } from '../src/session/manager.js';
import { PtyManager, type PtyFactory, type PtyProcess } from '../src/session/pty-manager.js';
import { ProjectStore } from '../src/session/project-store.js';

/** node-pty edge: a process whose exit the test triggers. */
class FakePty implements PtyProcess {
  pid = 1000;
  private exitCallbacks: Array<(e: { exitCode: number }) => void> = [];
  commandLine = '';
  onData(): void {}
  onExit(callback: (e: { exitCode: number }) => void): void { this.exitCallbacks.push(callback); }
  write(data: string): void { this.commandLine += data; }
  resize(): void {}
  kill(): void {}
  exit(exitCode: number): void { for (const cb of this.exitCallbacks) cb({ exitCode }); }
}

const NAME = '11111111-2222-4333-8444-555555555555';
const configLoader = {
  resolveCliType: () => ({
    id: 'claude',
    config: { name: 'Claude', spawnCommand: 'claude --session-id {cliSessionName}', resumeCommand: 'claude --resume={cliThreadId}' },
  }),
  getCliTypeEntry: () => undefined,
};

describe('resume fallback to a fresh spawn', () => {
  let ptys: FakePty[];
  let ptyManager: PtyManager;
  let sessionManager: SessionManager;
  let exits: string[];
  let recovered: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    ptys = [];
    exits = [];
    recovered = [];
    const factory: PtyFactory = {
      spawn: () => { const p = new FakePty(); ptys.push(p); return p; },
    };
    ptyManager = new PtyManager(factory);
    ptyManager.on('exit', (id: string) => exits.push(id));
    ptyManager.on('exit-recovered', (id: string) => recovered.push(id));
    const projectStore = new ProjectStore();
    projectStore.resolveForPath(process.cwd());
    sessionManager = new SessionManager({ userProfileId: '1', sessionsFile: join(tmpdir(), `helm-resume-fallback-${process.pid}.yaml`), projectStore });
  });

  afterEach(() => { vi.useRealTimers(); });

  const spawn = (resume: boolean) => spawnConfiguredSession({
    ptyManager,
    sessionManager,
    configLoader: configLoader as never,
    sessionId: 'sess-1',
    cliType: 'claude',
    ...(resume ? { resumeSessionName: NAME, resumeThreadId: 'thread-old' } : {}),
  });

  it('respawns a fast-failing resume once with the fresh chain and the same cliSessionName', () => {
    spawn(true);
    expect(ptys[0].commandLine).toContain('--resume=thread-old');

    vi.advanceTimersByTime(1000);
    ptys[0].exit(1);

    expect(ptys).toHaveLength(2);
    expect(ptys[1].commandLine).toContain(`--session-id ${NAME}`);
    expect(exits).toEqual([]);
    expect(recovered).toEqual(['sess-1']);
    expect(ptyManager.has('sess-1')).toBe(true);
    const row = sessionManager.getSession('sess-1');
    expect(row?.cliSessionName).toBe(NAME);
    expect(row?.cliThreadId).toBeUndefined();
  });

  it('pushes the fresh process id to the renderer through session:updated', () => {
    spawn(true);
    const updates: Array<{ id: string; processId?: number }> = [];
    sessionManager.on('session:updated', (e: { id: string; processId?: number }) => updates.push(e));
    ptys.push = function (p: FakePty) { p.pid = 2002; return Array.prototype.push.call(this, p); };

    ptys[0].exit(1);

    expect(updates.at(-1)).toMatchObject({ id: 'sess-1', processId: 2002 });
  });

  it('gives up after the fresh retry also fails fast', () => {
    spawn(true);
    ptys[0].exit(1);
    ptys[1].exit(1);

    expect(ptys).toHaveLength(2);
    expect(exits).toEqual(['sess-1']);
  });

  it('leaves a resume that exits after the fast window alone', () => {
    spawn(true);
    vi.advanceTimersByTime(6000);
    ptys[0].exit(1);

    expect(ptys).toHaveLength(1);
    expect(exits).toEqual(['sess-1']);
  });

  it('leaves a clean resume exit alone', () => {
    spawn(true);
    ptys[0].exit(0);

    expect(ptys).toHaveLength(1);
    expect(exits).toEqual(['sess-1']);
  });

  it('never retries a fresh spawn that fails fast', () => {
    spawn(false);
    ptys[0].exit(1);

    expect(ptys).toHaveLength(1);
    expect(exits).toEqual(['sess-1']);
  });

  it('keeps the row\'s factory role limits on the fresh retry of a restart resume', () => {
    // A restart resume names no role itself; the role comes from the stored row.
    sessionManager.addSession({ id: 'sess-1', name: 'Codex', cliType: 'codex', processId: 1, cliSessionName: NAME, factoryRoleId: 'reviewer' });
    sessionManager.setRoleResolver((id) => ({ id, name: 'Reviewer', skills: [], write: 'none', canSpawn: false, brief: '' }));
    const codexLoader = {
      resolveCliType: () => ({
        id: 'codex',
        config: { name: 'Codex', spawnCommand: 'codex --name {cliSessionName}', resumeCommand: 'codex resume {cliThreadId}' },
      }),
      getCliTypeEntry: () => undefined,
    };
    spawnConfiguredSession({
      ptyManager, sessionManager, configLoader: codexLoader as never, sessionId: 'sess-1', cliType: 'codex',
      resumeSessionName: NAME, resumeThreadId: 'thread-old',
    });
    expect(ptys[0].commandLine).toContain('sandbox_mode="danger-full-access"');

    ptys[0].exit(1);

    expect(ptys).toHaveLength(2);
    expect(ptys[1].commandLine).toContain('sandbox_mode="danger-full-access"');
  });

  it('does not retry a resume the user killed', () => {
    spawn(true);
    ptyManager.kill('sess-1');
    ptys[0].exit(1);

    expect(ptys).toHaveLength(1);
  });
});
