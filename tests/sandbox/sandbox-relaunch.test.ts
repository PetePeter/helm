/**
 * Restart inside a sandbox. The sandbox holds Electron's single-instance lock; a relaunched copy that starts
 * while the old process still owns it exits silently. The lock must be released BEFORE relaunch/quit.
 */
import { describe, expect, it } from 'vitest';
import { relaunchArgsFor, restartApp } from '../../src/electron/restart.js';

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

describe('relaunchArgsFor', () => {
  it('drops the old startup delay and a one-shot --sandbox-reseed, keeps everything else', () => {
    expect(relaunchArgsFor(
      ['electron.exe', '.', '--sandbox=C:\\box', '--sandbox-seed', '--sandbox-reseed', '--startup-delay=10'],
      3000,
    )).toEqual(['.', '--sandbox=C:\\box', '--sandbox-seed', '--startup-delay=3000']);
  });
});
