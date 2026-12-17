/**
 * Restart — relaunch Helm with a startup delay, keeping its launch flags.
 *
 * Extracted from main.ts so the one ordering rule that matters is testable: a sandbox holds Electron's
 * single-instance lock, and a relaunched copy that starts while the old process still owns it exits
 * silently. The lock is released BEFORE relaunch/quit.
 */

/** The argv to relaunch with: this launch's flags, minus the old startup delay and one-shot flags, plus the new delay. */
export function relaunchArgsFor(argv: readonly string[], startupDelayMs: number): string[] {
  return argv
    .slice(1)
    .filter(arg => !arg.startsWith('--startup-delay=') && arg !== '--sandbox-reseed')
    .concat([`--startup-delay=${startupDelayMs}`]);
}

/**
 * How long a quitting Helm may take before it is killed. Electron's relauncher starts the new copy only
 * once this process has exited; a main process that logs "App will quit" but never exits (seen on
 * 2026-12-17: three such zombies, one relauncher waiting forever) means Helm never comes back.
 */
export const EXIT_WATCHDOG_MS = 20_000;

/** The watchdog: a detached Node process (Electron's own binary as Node) that kills `pid` after `ms` if it is still alive. */
export function exitWatchdogCommand(execPath: string, pid: number, ms: number): { command: string; args: string[]; env: Record<string, string> } {
  // Polls instead of sleeping the whole delay: once Helm is gone the watchdog exits, so it can never
  // kill a later process that Windows gave the same PID.
  const script = `const end=Date.now()+${ms};const t=setInterval(()=>{try{process.kill(${pid},0)}catch{clearInterval(t);return}`
    + `if(Date.now()>=end){clearInterval(t);try{process.kill(${pid})}catch{}}},250)`;
  return { command: execPath, args: ['-e', script], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

export interface RestartableApp {
  releaseSingleInstanceLock(): void;
  relaunch(options: { args: string[] }): void;
  quit(): void;
}

export function restartApp(
  app: RestartableApp,
  options: { argv: readonly string[]; startupDelayMs: number; holdsSingleInstanceLock: boolean; armExitWatchdog?: () => void },
): void {
  if (options.holdsSingleInstanceLock) app.releaseSingleInstanceLock();
  app.relaunch({ args: relaunchArgsFor(options.argv, options.startupDelayMs) });
  options.armExitWatchdog?.();
  app.quit();
}
