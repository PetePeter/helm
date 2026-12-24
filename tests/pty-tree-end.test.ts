import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn as spawnProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnConfiguredSession } from '../src/session/configured-session-spawn.js';
import { SessionManager } from '../src/session/manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { PtyManager } from '../src/session/pty-manager.js';

/** A stand-in CLI: it starts a child in its console, one with its own console and a detached one. Each ends itself. */
const FAKE_CLI = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [dir, role] = process.argv.slice(2);
writeFileSync(join(dir, role + '.pid'), String(process.pid));
setTimeout(() => process.exit(0), 45000);
if (role === 'cli') {
  const child = (name, options) => spawn(process.execPath, [__filename, dir, name], { stdio: 'ignore', ...options });
  child('same-console', {});
  child('own-console', { windowsHide: true });
  child('detached', { detached: true, windowsHide: true });
}
`;
const ROLES = 4;
const WAIT = { timeout: 25_000, interval: 50 };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function fakeCli() {
  const dir = mkdtempSync(join(tmpdir(), 'helm-tree-'));
  const script = join(dir, 'cli.cjs');
  writeFileSync(script, FAKE_CLI);
  const pids = () => readdirSync(dir).filter(name => name.endsWith('.pid')).map(name => Number(readFileSync(join(dir, name), 'utf8')));
  return {
    dir,
    rawCommand: `node "${script}" "${dir}" cli`,
    started: () => existsSync(join(dir, 'cli.pid')),
    pids,
    living: () => pids().filter(isAlive),
    allUp: () => vi.waitFor(() => expect(pids().filter(pid => pid > 0)).toHaveLength(ROLES), WAIT),
  };
}

describe.runIf(process.platform === 'win32')('ending a session right after its start (real processes)', () => {
  const managers: PtyManager[] = [];
  const newManager = () => {
    const manager = new PtyManager();
    managers.push(manager);
    return manager;
  };
  const exitOf = (manager: PtyManager) => new Promise<void>(resolve => { manager.once('exit', () => resolve()); });
  afterEach(() => { for (const manager of managers.splice(0)) void manager.killAll(); });

  it('a spawn that fails at registration never starts its CLI', async () => {
    const manager = newManager();
    const cli = fakeCli();
    const projectStore = new ProjectStore();
    projectStore.resolveForPath(process.cwd());
    const sessionManager = new SessionManager({ userProfileId: '1', sessionsFile: '', projectStore });
    sessionManager.on('session:added', () => { throw new Error('registration failed'); });
    const exited = exitOf(manager);

    expect(() => spawnConfiguredSession({
      ptyManager: manager, sessionManager, cliType: 'fake', cwd: process.cwd(),
      command: 'node', args: [join(cli.dir, 'cli.cjs'), cli.dir, 'cli'],
    })).toThrow('registration failed');

    await exited;
    await pause(2_000);
    expect(cli.started()).toBe(false);
  }, 40_000);

  it.each(['the first output', 'the CLI is up', 'its children are up'])('a kill once %s leaves no process behind', async (moment) => {
    const manager = newManager();
    const cli = fakeCli();
    const firstOutput = new Promise<void>(resolve => { manager.once('data', () => resolve()); });
    manager.spawn({ sessionId: 's1', rawCommand: cli.rawCommand, cwd: cli.dir });
    const exited = exitOf(manager);
    if (moment === 'the first output') await firstOutput;
    else if (moment === 'the CLI is up') await vi.waitFor(() => expect(cli.started()).toBe(true), WAIT);
    else await cli.allUp();

    manager.kill('s1');

    await exited;
    await pause(1_000);
    expect(cli.living()).toEqual([]);
  }, 60_000);

  it('leaves other sessions, unrelated processes and a restart under the same id alone', async () => {
    const manager = newManager();
    const [old, restarted, other] = [fakeCli(), fakeCli(), fakeCli()];
    const unrelated = spawnProcess(process.execPath, [join(other.dir, 'cli.cjs'), other.dir, 'unrelated'], { stdio: 'ignore' });
    const exits: string[] = [];
    manager.on('exit', id => exits.push(id));
    manager.spawn({ sessionId: 's1', rawCommand: old.rawCommand, cwd: old.dir });
    manager.spawn({ sessionId: 's2', rawCommand: other.rawCommand, cwd: other.dir });
    await old.allUp();

    manager.kill('s1');
    manager.spawn({ sessionId: 's1', rawCommand: restarted.rawCommand, cwd: restarted.dir });

    await vi.waitFor(() => expect(old.living()).toEqual([]), WAIT);
    await restarted.allUp();
    await pause(2_000); // the old terminal's late exit has landed by now
    expect(restarted.living()).toHaveLength(ROLES);
    expect(other.living()).toHaveLength(ROLES + 1);
    expect(unrelated.exitCode).toBeNull();
    expect(manager.has('s1')).toBe(true);
    expect(exits).toEqual([]);
  }, 90_000);

  it('ends nothing below a shell whose start time does not match', async () => {
    const { endDescendants } = await import('../src/session/pty-tree-end.js');
    const cli = fakeCli();
    const parent = spawnProcess(process.execPath, [join(cli.dir, 'cli.cjs'), cli.dir, 'cli'], { stdio: 'ignore' });
    await cli.allUp();
    const longAgo = Date.now() - 3_600_000;

    await expect(endDescendants(parent.pid!, { from: longAgo, to: longAgo + 1_000 })).rejects.toThrow('start time');

    expect(cli.living()).toHaveLength(ROLES);
  }, 40_000);
});

describe.runIf(process.platform === 'win32')('FreshPtyTrees', () => {
  async function setup() {
    const { FreshPtyTrees } = await import('../src/session/pty-tree-end.js');
    let finish!: () => void;
    const end = vi.fn(() => new Promise<{ ended: number[]; failed: number[] }>(resolve => { finish = () => resolve({ ended: [], failed: [] }); }));
    const trees = new FreshPtyTrees(end);
    const kill = vi.fn();
    let output!: (data: string) => void;
    const pty = { pid: 1, write: vi.fn(), resize: vi.fn(), kill, onData: (cb: (data: string) => void) => { output = cb; }, onExit: vi.fn() };
    trees.watch(pty, { from: Date.now(), to: Date.now() });
    pty.write('cli\r');
    output('prompt');
    return { trees, end, kill, pty, finish: () => finish() };
  }

  it('runs one helper however often the terminal is killed, then closes the terminal once', async () => {
    const { trees, end, kill, pty, finish } = await setup();
    trees.kill(pty);
    trees.kill(pty);
    expect(end).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(kill).toHaveBeenCalledTimes(1));
  });

  it('app quit closes the terminal at once instead of waiting for the helper', async () => {
    const { trees, kill, pty, finish } = await setup();
    trees.kill(pty);
    trees.closeNow(pty);
    expect(kill).toHaveBeenCalledTimes(1);
    finish();
    await pause(10);
    expect(kill).toHaveBeenCalledTimes(1);
  });
});
