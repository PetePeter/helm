/**
 * Restart inside a sandbox. The sandbox holds Electron's single-instance lock; a relaunched copy that starts
 * while the old process still owns it exits silently. The lock must be released BEFORE relaunch/quit.
 */
import { describe, expect, it } from 'vitest';
import { exitWatchdogCommand, relaunchArgsFor, restartApp } from '../../src/electron/restart.js';

function fakeApp() {
  const calls: string[] = [];
  return {
    calls,
    releaseSingleInstanceLock: () => { calls.push('release'); },
    relaunch: (options: { args: string[] }) => { calls.push(`relaunch:${options.args.join(' ')}`); },
    quit: () => { calls.push('quit'); },
  };
}

describe('restartApp', () => {
  it('a sandbox releases its single-instance lock first, then relaunches, then quits', () => {
    const app = fakeApp();
    restartApp(app, { argv: ['electron.exe', '.', '--sandbox=C:\\box'], startupDelayMs: 3000, holdsSingleInstanceLock: true });
    expect(app.calls).toEqual(['release', 'relaunch:. --sandbox=C:\\box --startup-delay=3000', 'quit']);
  });

  it('the real app, which takes no lock, never calls release', () => {
    const app = fakeApp();
    restartApp(app, { argv: ['Helm.exe'], startupDelayMs: 3000, holdsSingleInstanceLock: false });
    expect(app.calls).toEqual(['relaunch:--startup-delay=3000', 'quit']);
  });
});

describe('exit watchdog', () => {
  it('arms after relaunch and before quit', () => {
    const app = fakeApp();
    restartApp(app, { argv: ['Helm.exe'], startupDelayMs: 3000, holdsSingleInstanceLock: false, armExitWatchdog: () => app.calls.push('watchdog') });
    expect(app.calls).toEqual(['relaunch:--startup-delay=3000', 'watchdog', 'quit']);
  });

  it('kills a Helm that is still alive after the delay, and ignores one that already exited', async () => {
    const { spawnSync, spawn } = await import('node:child_process');
    const victim = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore' });
    const exited = new Promise<number | null>(resolve => victim.on('exit', code => resolve(code)));
    const { command, args, env } = exitWatchdogCommand(process.execPath, victim.pid!, 100);
    expect(spawnSync(command, args, { env: { ...process.env, ...env } }).status).toBe(0);
    await exited;
    const started = Date.now();
    const quick = exitWatchdogCommand(process.execPath, victim.pid!, 30_000);
    expect(spawnSync(quick.command, quick.args, { env: { ...process.env, ...quick.env } }).status).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000); // the victim is gone: the watchdog exits instead of waiting 30 s
    const gone = exitWatchdogCommand(process.execPath, victim.pid!, 10);
    expect(spawnSync(gone.command, gone.args, { env: { ...process.env, ...gone.env } }).status).toBe(0);
  });
});

describe('relaunchArgsFor', () => {
  it('drops the old startup delay and a one-shot --sandbox-reseed, keeps everything else', () => {
    expect(relaunchArgsFor(
      ['electron.exe', '.', '--sandbox=C:\\box', '--sandbox-seed', '--sandbox-reseed', '--startup-delay=10'],
      3000,
    )).toEqual(['.', '--sandbox=C:\\box', '--sandbox-seed', '--startup-delay=3000']);
  });
});
