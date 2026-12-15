/**
 * ONE sandbox at a time, and never the real Helm. The decision logic is pure; the process scan and
 * `stop` are exercised against REAL child processes (a stand-in whose command line carries
 * --sandbox=<dir>, and a decoy whose pid is on file but which is not a sandbox).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain ESM script, no types
import {
  commandLineMatchesSandbox, decideLaunch, extractSandboxDir, findRunningSandboxes, inspectSandbox, liveSandboxPid,
  parseSandboxProcesses, stop,
} from '../../scripts/sandbox.mjs';

const REAL_HELM = '2380\telectron.exe\t"X:\\coding\\gamepad-cli-hub\\node_modules\\electron\\dist\\electron.exe" X:\\coding\\gamepad-cli-hub --user-data-dir=C:\\Users\\u\\AppData\\Roaming\\Helm --disable-gpu-sandbox --no-sandbox';
const SANDBOX_E2E = '3504\telectron.exe\tx:\\repo\\node_modules\\electron\\dist\\electron.exe x:\\repo --sandbox=C:\\Users\\u\\AppData\\Local\\helm-sandbox\\e2e --sandbox-name=e2e';

describe('which processes count as a sandbox', () => {
  it('keys on the exact --sandbox=<dir> flag, never on the word "sandbox" (the real Helm carries --disable-gpu-sandbox)', () => {
    expect(parseSandboxProcesses([REAL_HELM])).toEqual([]);
    expect(parseSandboxProcesses([REAL_HELM, SANDBOX_E2E])).toEqual([
      { pid: 3504, dir: 'C:\\Users\\u\\AppData\\Local\\helm-sandbox\\e2e' },
    ]);
  });

  it('ignores helper processes and anything that is not the Electron/Helm binary (e.g. the powershell doing the scan)', () => {
    const scanner = '99\tpowershell.exe\tpowershell -Command Get-CimInstance ... -match \'--sandbox=\'';
    const renderer = '3600\telectron.exe\telectron.exe --type=renderer --disable-gpu-sandbox';
    expect(parseSandboxProcesses([scanner, renderer, 'garbage line', ''])).toEqual([]);
  });

  it('reads every way a dir with spaces reaches a command line', () => {
    // Node/Windows quote the WHOLE argument; a hand-written launcher may quote just the value.
    expect(extractSandboxDir('x.exe repo "--sandbox=C:\\Users\\John Smith\\box" --sandbox-name=ux')).toBe('C:\\Users\\John Smith\\box');
    expect(extractSandboxDir('"C:\\Program Files\\Helm\\Helm.exe" --sandbox="D:\\my boxes\\ux"')).toBe('D:\\my boxes\\ux');
    expect(extractSandboxDir('x.exe --sandbox=C:\\plain\\box --sandbox-name=n')).toBe('C:\\plain\\box');
    expect(extractSandboxDir('x.exe --disable-gpu-sandbox --no-sandbox')).toBeNull();
    expect(extractSandboxDir('')).toBeNull();
  });

  it('parses a whole-argument-quoted row', () => {
    const row = '7\tHelm.exe\t"C:\\Program Files\\Helm\\Helm.exe" "--sandbox=D:\\my boxes\\ux"';
    expect(parseSandboxProcesses([row])).toEqual([{ pid: 7, dir: 'D:\\my boxes\\ux' }]);
    expect(commandLineMatchesSandbox('x "--sandbox=D:\\my boxes\\ux"', 'd:/my boxes/UX')).toBe(true);
    expect(commandLineMatchesSandbox('x "--sandbox=D:\\my boxes\\ux"', 'D:\\my')).toBe(false);
  });
});

describe('launch guard', () => {
  const e2e = { pid: 3504, dir: 'C:\\Users\\u\\AppData\\Local\\helm-sandbox\\e2e' };

  it('starts when nothing is running', () => {
    expect(decideLaunch([], 'C:\\box')).toEqual({ action: 'start' });
  });

  it('reuses the sandbox already running in the same dir (case and slash insensitive), never starting a second', () => {
    expect(decideLaunch([e2e], 'c:/users/u/appdata/local/helm-sandbox/E2E')).toEqual({ action: 'reuse', pid: 3504 });
  });

  it('refuses while a DIFFERENT sandbox is up, naming it and the way out', () => {
    const decision = decideLaunch([e2e], 'C:\\Users\\u\\AppData\\Local\\helm-sandbox\\drive');
    expect(decision).toMatchObject({ action: 'refuse', pid: 3504 });
    expect(decision.error).toMatch(/already running/);
    expect(decision.error).toMatch(/use stop first/);
    expect(decision.error).toContain('helm-sandbox\\e2e');
  });
});

describe('against real processes', () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) { try { child.kill(); } catch { /* gone */ } }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A real long-lived process; `node -e … -- <args>` puts the args on its command line. */
  function spawnIdle(args: string[]): ChildProcess {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { stdio: 'ignore', windowsHide: true });
    children.push(child);
    return child;
  }
  function sandboxDirWith(pid: number): string {
    const dir = mkdtempSync(join(tmpdir(), 'helm-sandbox-guard-proc-'));
    dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sandbox.pid'), JSON.stringify({ pid }));
    return dir;
  }
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid: number) => { for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 100)); return !alive(pid); };

  it('finds a running sandbox from its live command line, and the guard then reuses / refuses', async () => {
    const dir = sandboxDirWith(0);
    const child = spawnIdle([`--sandbox=${dir}`]);
    await new Promise(r => setTimeout(r, 500));

    const running = findRunningSandboxes({ names: ['node'] });
    expect(running).toContainEqual({ pid: child.pid, dir });
    expect(decideLaunch(running, dir)).toEqual({ action: 'reuse', pid: child.pid });
    expect(decideLaunch(running, join(dir, 'elsewhere')).action).toBe('refuse');
  }, 30_000);

  it('stop kills the recorded sandbox process and leaves none behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-sandbox-stop-'));
    dirs.push(dir);
    const child = spawnIdle([`--sandbox=${dir}`]);
    writeFileSync(join(dir, 'sandbox.pid'), JSON.stringify({ pid: child.pid }));
    await new Promise(r => setTimeout(r, 500));
    expect(liveSandboxPid(dir)).toBe(child.pid);

    await stop({ flags: { dir } });

    expect(await gone(child.pid!)).toBe(true);
    expect(findRunningSandboxes({ names: ['node'] }).filter((entry: { pid: number }) => entry.pid === child.pid)).toEqual([]);
    expect(existsSync(join(dir, 'sandbox.pid'))).toBe(false);
  }, 30_000);

  it('NEVER signals a process that is alive but is not this sandbox (a recycled pid, or the real Helm)', async () => {
    const decoy = spawnIdle(['no-sandbox-flag-here']);
    const dir = sandboxDirWith(decoy.pid!);
    await new Promise(r => setTimeout(r, 500));

    expect(liveSandboxPid(dir)).toBeNull();
    await stop({ flags: { dir } });

    expect(alive(decoy.pid!)).toBe(true);
    expect(existsSync(join(dir, 'sandbox.pid'))).toBe(false); // only the stale record is dropped
  }, 30_000);

  /** A sandbox dir whose path contains a space, as under C:\\Users\\John Smith. */
  function spacedSandboxDir(): string {
    const parent = mkdtempSync(join(tmpdir(), 'helm-sandbox-space-'));
    dirs.push(parent);
    const dir = join(parent, 'John Smith', 'box');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('finds, matches and stops a REAL sandbox whose dir contains a space (the OS quotes the whole argument)', async () => {
    const dir = spacedSandboxDir();
    const child = spawnIdle([`--sandbox=${dir}`]);
    writeFileSync(join(dir, 'sandbox.pid'), JSON.stringify({ pid: child.pid }));
    await new Promise(r => setTimeout(r, 500));

    expect(findRunningSandboxes({ names: ['node'] })).toContainEqual({ pid: child.pid, dir });
    expect(liveSandboxPid(dir)).toBe(child.pid);
    expect(inspectSandbox(dir)).toMatchObject({ state: 'ours', pid: child.pid });

    expect(await stop({ flags: { dir } })).toBe(0);
    expect(await gone(child.pid!)).toBe(true);
    expect(existsSync(join(dir, 'sandbox.pid'))).toBe(false);
  }, 30_000);

  it('never deletes the records of a LIVE sandbox it cannot positively identify', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-sandbox-unknown-'));
    dirs.push(dir);
    const child = spawnIdle([`--sandbox=${dir}`]);
    writeFileSync(join(dir, 'sandbox.pid'), JSON.stringify({ pid: child.pid }));
    await new Promise(r => setTimeout(r, 500));

    // The OS gave no command line (access denied, tool missing): unknown is not "not ours".
    expect(inspectSandbox(dir, { commandLineOf: () => '' }).state).toBe('unknown');
    expect(await stop({ flags: { dir } }, { commandLineOf: () => '' })).toBe(1);

    expect(alive(child.pid!)).toBe(true);
    expect(existsSync(join(dir, 'sandbox.pid'))).toBe(true);
  }, 30_000);

  it('keeps the records when the process survives the kill', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-sandbox-survivor-'));
    dirs.push(dir);
    const child = spawnIdle([`--sandbox=${dir}`]);
    writeFileSync(join(dir, 'sandbox.pid'), JSON.stringify({ pid: child.pid }));
    await new Promise(r => setTimeout(r, 500));

    expect(await stop({ flags: { dir } }, { kill: async () => {} })).toBe(1);

    expect(alive(child.pid!)).toBe(true);
    expect(existsSync(join(dir, 'sandbox.pid'))).toBe(true);
  }, 30_000);

  it('will not mistake another sandbox for this one: a pid on file whose command line names a different dir survives', async () => {
    const otherDir = mkdtempSync(join(tmpdir(), 'helm-sandbox-other-'));
    dirs.push(otherDir);
    const other = spawnIdle([`--sandbox=${otherDir}`]);
    const myDir = sandboxDirWith(other.pid!);
    await new Promise(r => setTimeout(r, 500));

    await stop({ flags: { dir: myDir } });

    expect(alive(other.pid!)).toBe(true);
  }, 30_000);
});
