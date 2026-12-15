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

export interface RestartableApp {
  releaseSingleInstanceLock(): void;
  relaunch(options: { args: string[] }): void;
  quit(): void;
}

export function restartApp(
  app: RestartableApp,
  options: { argv: readonly string[]; startupDelayMs: number; holdsSingleInstanceLock: boolean },
): void {
  if (options.holdsSingleInstanceLock) app.releaseSingleInstanceLock();
  app.relaunch({ args: relaunchArgsFor(options.argv, options.startupDelayMs) });
  app.quit();
}
