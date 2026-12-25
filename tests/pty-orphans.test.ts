import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PtyManager, type PtyProcess } from '../src/session/pty-manager.js';
import { endOrphans, endOrphansOnClose } from '../src/session/pty-orphans.js';

/**
 * A CLI with a child in its console, and two programs started on purpose: one with its own console, one detached.
 * 'chatty' keeps printing, which keeps the terminal open after its shell ended. All ignore the console's close and end themselves.
 */
const CLI = `
const [dir, name, mode, role = 'cli'] = process.argv.slice(2);
process.on('SIGHUP', () => {});
setTimeout(() => process.exit(0), 50000);
const start = (as, options) => require('node:child_process').spawn(process.execPath, [__filename, dir, name, mode, as], { stdio: 'ignore', ...options });
// Not from the CLI: Node ends its undetached children with itself.
if (role === 'detached') start('own-console', { windowsHide: true });
if (role === 'cli') {
  start('child', {});
  start('detached', { detached: true, windowsHide: true });
  if (mode === 'chatty') setInterval(() => console.log('working'), 200);
}
require('node:fs').writeFileSync(require('node:path').join(dir, name + '.' + role), String(process.pid));
`;
const ROLES = ['child', 'cli', 'detached', 'own-console'];
const ON_PURPOSE = ['detached', 'own-console'];
const WAIT = { timeout: 25_000, interval: 50 };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe.runIf(process.platform === 'win32')('closing a terminal whose shell already ended (real processes)', () => {
  let manager: PtyManager | undefined;
  afterEach(async () => { await manager?.killAll(); });

  async function open(owner: Pick<PtyManager, 'spawn'>, name: string, mode: 'quiet' | 'chatty') {
    const dir = mkdtempSync(join(tmpdir(), 'helm-orphans-'));
    writeFileSync(join(dir, 'cli.cjs'), CLI);
    const shell = owner.spawn({ sessionId: name, rawCommand: `node "${join(dir, 'cli.cjs')}" "${dir}" ${name} ${mode}` }).pid;
    const pids = () => readdirSync(dir).filter(file => file.startsWith(`${name}.`))
      .map(file => [file.slice(name.length + 1), Number(readFileSync(join(dir, file), 'utf8'))] as const);
    await vi.waitFor(() => expect(pids().filter(([, pid]) => pid > 0)).toHaveLength(ROLES.length), WAIT);
    return { shell, living: () => pids().filter(([, pid]) => isAlive(pid)).map(([role]) => role).sort() };
  }

  it('ends what is left on its console, and nothing else', async () => {
    const owner = manager = new PtyManager();
    const [quiet, chatty, neighbour] = await Promise.all([
      open(owner, 'quiet', 'quiet'), open(owner, 'chatty', 'chatty'), open(owner, 'neighbour', 'quiet'),
    ]);

    // Only the shells, as a crash or the task manager would.
    process.kill(quiet.shell);
    process.kill(chatty.shell);

    // A quiet terminal closes by itself once its shell is gone.
    await vi.waitFor(() => expect(owner.has('quiet')).toBe(false), WAIT);
    await vi.waitFor(() => expect(quiet.living()).toEqual(ON_PURPOSE), { timeout: 15_000, interval: 50 });
    // The other still shows its CLI, so nobody closed it yet.
    expect(owner.has('chatty')).toBe(true);
    expect(chatty.living()).toEqual(ROLES);

    owner.kill('chatty');
    await vi.waitFor(() => expect(chatty.living()).toEqual(ON_PURPOSE), { timeout: 15_000, interval: 50 });

    await pause(500);
    expect(neighbour.living()).toEqual(ROLES);
    expect(owner.has('neighbour')).toBe(true);
  }, 90_000);

  it('ends nothing when the shell pid belonged to another time', async () => {
    const owner = manager = new PtyManager();
    const from = Date.now();
    const cli = await open(owner, 'cli', 'chatty');
    const now = Date.now();
    const longAgo = from - 3_600_000;

    // As if an earlier shell had this pid, and as if this shell had ended before the CLI came.
    const results = await Promise.all([
      endOrphans({ pid: cli.shell, born: { from: longAgo, to: longAgo + 100 }, endedAt: now }),
      endOrphans({ pid: cli.shell, born: { from: longAgo, to: longAgo + 100 }, endedAt: longAgo + 1_000 }),
    ]);

    expect(results).toEqual([{ ended: [], failed: [] }, { ended: [], failed: [] }]);
    expect(cli.living()).toEqual(ROLES);
  }, 60_000);
});

describe.runIf(process.platform === 'win32')('when to look for orphans', () => {
  function terminal(quitting = false) {
    const end = vi.fn(async () => ({ ended: [], failed: [] }));
    let exit!: () => void;
    const agent = { _$onProcessExit: vi.fn() };
    const pty = { pid: 1, _agent: agent, write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: (cb: () => void) => { exit = cb; } };
    endOrphansOnClose(pty as unknown as PtyProcess, { from: 1, to: 2 }, () => quitting, end);
    return { end, pty, shellEnds: () => agent._$onProcessExit(0), terminalExits: () => exit() };
  }

  it('looks once when the terminal exits by itself and is then closed', async () => {
    const { end, pty, shellEnds, terminalExits } = terminal();
    shellEnds();
    expect(end).not.toHaveBeenCalled();
    terminalExits();
    pty.kill();
    await pause(10);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('looks when the shell had just ended but its exit was still queued at the close', async () => {
    const { end, pty, shellEnds } = terminal();
    setImmediate(shellEnds);
    pty.kill();
    await pause(10);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('does not look after a normal close or while Helm quits', async () => {
    const normal = terminal();
    normal.pty.kill();
    await pause(10);
    normal.shellEnds();
    normal.terminalExits();
    const quitting = terminal(true);
    quitting.shellEnds();
    quitting.pty.kill();
    await pause(10);
    expect(normal.end).not.toHaveBeenCalled();
    expect(quitting.end).not.toHaveBeenCalled();
  });
});
