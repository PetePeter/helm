import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PtyManager } from '../src/session/pty-manager.js';
import { guardPidKill } from '../src/session/pty-safe-kill.js';
import { logger } from '../src/utils/logger.js';

/** A CLI with one child in its console. 'stubborn' ones ignore the console's close. Each ends itself. */
const CLI = `
const [dir, name, mode, role = 'cli'] = process.argv.slice(2);
if (mode === 'stubborn') process.on('SIGHUP', () => {});
setTimeout(() => process.exit(0), 40000);
if (role === 'cli') require('node:child_process').spawn(process.execPath, [__filename, dir, name, mode, 'child'], { stdio: 'ignore' });
require('node:fs').writeFileSync(require('node:path').join(dir, name + '.' + role), String(process.pid));
`;
const WAIT = { timeout: 25_000, interval: 50 };
/** node-pty's own wait for the process list is 5 s. */
const PAST_LATE_KILL_MS = 6_500;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe.runIf(process.platform === 'win32')('closing a terminal (real processes)', () => {
  let manager: PtyManager | undefined;
  afterEach(async () => { vi.restoreAllMocks(); await manager?.killAll(); });

  /** A bare shell with the CLI typed into it later: Helm's own tree ending for fresh sessions stays out of it. */
  async function open(owner: PtyManager, dir: string, name: string, mode: 'polite' | 'stubborn') {
    const shell = owner.spawn({ sessionId: name }).pid;
    owner.write(name, `node "${join(dir, 'cli.cjs')}" "${dir}" ${name} ${mode}\r`);
    const pids = () => readdirSync(dir).filter(file => file.startsWith(`${name}.`)).map(file => Number(readFileSync(join(dir, file), 'utf8')));
    await vi.waitFor(() => expect(pids().filter(pid => pid > 0)).toHaveLength(2), WAIT);
    return [shell, ...pids()];
  }

  it('kills nothing by pid after a normal close, ends a CLI that ignores the close, and leaves another session alone', async () => {
    const owner = manager = new PtyManager();
    const dir = mkdtempSync(join(tmpdir(), 'helm-safe-kill-'));
    writeFileSync(join(dir, 'cli.cjs'), CLI);
    const [polite, stubborn, neighbour] = await Promise.all([
      open(owner, dir, 'polite', 'polite'), open(owner, dir, 'stubborn', 'stubborn'), open(owner, dir, 'neighbour', 'polite'),
    ]);
    const kill = vi.spyOn(process, 'kill');
    const killed = () => kill.mock.calls.filter(([, signal]) => signal !== 0).map(([pid]) => pid);

    owner.kill('polite');
    owner.kill('stubborn');
    // Below the 5 s Windows gives a process that ignores the close.
    await vi.waitFor(() => expect([...polite, ...stubborn].filter(isAlive)).toEqual([]), { timeout: 4_000, interval: 50 });
    await pause(PAST_LATE_KILL_MS);

    expect(killed()).toEqual(expect.arrayContaining(stubborn));
    expect(killed().filter(pid => polite.includes(pid))).toEqual([]);
    expect(neighbour.every(isAlive)).toBe(true);
  }, 45_000);

  it('a quit waits until a CLI that ignores the close is ended, well below its limit', async () => {
    const owner = manager = new PtyManager();
    const dir = mkdtempSync(join(tmpdir(), 'helm-safe-kill-'));
    writeFileSync(join(dir, 'cli.cjs'), CLI);
    const pids = await open(owner, dir, 'stubborn', 'stubborn');
    const warn = vi.spyOn(logger, 'warn');

    owner.beginShutdown();
    await owner.killAll();

    expect(pids.filter(isAlive)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  }, 45_000);
});

describe.runIf(process.platform === 'win32')('guardPidKill', () => {
  const SHELL = 100;
  const terminal = (list: () => Promise<number[]>) => ({ _agent: { innerPid: SHELL, exitCode: undefined as number | undefined, _getConsoleProcessList: list } });
  afterEach(() => { vi.restoreAllMocks(); });

  it('passes the list on only while the shell lives and is on it', async () => {
    const living = terminal(async () => [SHELL, 7]);
    guardPidKill(living);
    expect(await living._agent._getConsoleProcessList()).toEqual([SHELL, 7]);

    const foreign = terminal(async () => [7, 8]);
    guardPidKill(foreign);
    expect(await foreign._agent._getConsoleProcessList()).toEqual([]);
  });

  it('drops a list that comes after the exit, also when the exit is still queued', async () => {
    const late = terminal(async () => [SHELL]);
    guardPidKill(late);
    const list = late._agent._getConsoleProcessList();
    setImmediate(() => { late._agent.exitCode = 0; });
    // Queued before the guard's own turn, as node-pty's exit callback would be.
    expect(await list).toEqual([]);
  });

  it('gives an empty list when the helper fails', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const failing: Array<() => Promise<number[]>> = [async () => { throw new Error('no helper'); }, () => { throw new Error('no fork'); }];
    for (const list of failing) {
      const broken = terminal(list);
      guardPidKill(broken);
      expect(await broken._agent._getConsoleProcessList()).toEqual([]);
    }
  });

  it('warns once and leaves the terminal usable when node-pty has changed inside', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    for (const pty of [{}, { _agent: {} }, { _agent: { innerPid: SHELL, exitCode: undefined } }]) guardPidKill(pty);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
