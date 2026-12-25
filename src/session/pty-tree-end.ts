/**
 * Ends everything a CLI started when its session goes right after its start (a failed spawn, a quick
 * close). Closing the terminal alone does not: node-pty queues input AND kill until the first output, so
 * an early kill first starts the CLI, and a CLI that is just starting misses the console's close.
 * Windows only; elsewhere, and for an older session, the terminal is closed as always.
 */
import { execFile } from 'node:child_process';
import { logger } from '../utils/logger.js';
import type { PtyProcess } from './pty-manager.js';

/** Past this age a close is the user's normal one, which leaves programs the session started on purpose. */
const FRESH_MS = 60_000;
/** Below the 10 s a restart waits for the old terminal's exit (session-restart.ts). */
const HELPER_TIMEOUT_MS = 6_000;
/** Slack between this process's clock reading and the start time Windows records. */
export const CLOCK_SLACK_MS = 50;

/** When the shell was created, in epoch ms: with its pid, this identifies it. */
export interface BirthWindow { from: number; to: number }
export interface TreeEndResult { ended: number[]; failed: number[] }
type EndDescendants = (shellPid: number, born: BirthWindow) => Promise<TreeEndResult>;

/**
 * A pid alone proves nothing, Windows reuses it. So a process counts only when its parent is already
 * verified and it is not older than that parent, and it is ended through a handle opened before its
 * start time is compared. The handles stay open to the end: until then none of these pids can be reused.
 * The shell stays: closing its terminal ends it and frees the console.
 */
function helperScript(shellPid: number, born: BirthWindow): string {
  return `
$ErrorActionPreference = 'Stop'
$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
$held = @{}; $ended = @(); $failed = @()
for ($pass = 0; $pass -lt 6; $pass++) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate | Where-Object { $_.CreationDate })
  $found = @()
  do {
    $before = $held.Count
    foreach ($p in $all) {
      $id = [int]$p.ProcessId
      if ($held.ContainsKey($id)) { continue }
      $start = $p.CreationDate.ToUniversalTime()
      if ($id -eq ${shellPid}) {
        $ms = ($start - $epoch).TotalMilliseconds
        if ($ms -lt ${born.from - CLOCK_SLACK_MS} -or $ms -gt ${born.to + CLOCK_SLACK_MS}) { continue }
      } else {
        $parent = $held[[int]$p.ParentProcessId]
        if (-not $parent -or $start -lt $parent.start) { continue }
      }
      try {
        $process = [Diagnostics.Process]::GetProcessById($id)
        $null = $process.Handle
        if ([Math]::Abs(($process.StartTime.ToUniversalTime() - $start).TotalMilliseconds) -gt 5) { continue }
      } catch {
        if (Get-Process -Id $id -ErrorAction SilentlyContinue) { $failed += $id }
        continue
      }
      $held[$id] = @{ start = $start; process = $process }
      if ($id -ne ${shellPid}) { $found += $id }
    }
  } while ($held.Count -gt $before)
  if (-not $held.ContainsKey(${shellPid})) { throw 'no shell with this pid and start time' }
  if ($found.Count -eq 0) { break }
  foreach ($id in $found) {
    try { $held[$id].process.Kill(); $ended += $id }
    catch { if (-not $held[$id].process.HasExited) { $failed += $id } }
  }
}
'ended=' + ($ended -join ',')
'failed=' + (($failed | Select-Object -Unique) -join ',')
`;
}

/** Run a helper script that prints the pids it ended and could not end. */
export function runEndHelper(script: string, timeoutMs: number): Promise<TreeEndResult> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(error.killed ? `timed out after ${timeoutMs} ms` : stderr.trim() || error.message));
          return;
        }
        const pids = (label: string) => (new RegExp(`^${label}=(.*)$`, 'm').exec(stdout)?.[1] ?? '').split(',').map(Number).filter(Boolean);
        resolve({ ended: pids('ended'), failed: pids('failed') });
      });
  });
}

/** End every process below this shell. Rejects, having ended nothing, when the shell cannot be identified. */
export function endDescendants(shellPid: number, born: BirthWindow): Promise<TreeEndResult> {
  return runEndHelper(helperScript(shellPid, born), HELPER_TIMEOUT_MS);
}

/** The terminals Helm typed a command into, from their start to their end. */
export class FreshPtyTrees {
  private readonly watched = new WeakMap<PtyProcess, { born: BirthWindow; typed: boolean }>();
  /** Terminals whose helper is still running. */
  private readonly ending = new Set<PtyProcess>();

  constructor(private readonly end: EndDescendants = endDescendants) {}

  /**
   * Hold this terminal's input here until its first output, which is when node-pty would pass it on
   * anyway: a kill before that drops it, so the CLI never starts. Call before the first write.
   */
  watch(pty: PtyProcess, born: BirthWindow): void {
    if (process.platform !== 'win32') return;
    const state = { born, typed: false };
    this.watched.set(pty, state);
    const write = pty.write.bind(pty);
    const close = pty.kill.bind(pty);
    let held: string[] | null = [];
    let closed = false;
    pty.write = (data) => {
      if (held) held.push(data);
      else if (!closed) write(data);
    };
    pty.kill = () => {
      closed = true;
      held = null;
      close();
    };
    pty.onData(() => {
      if (!held) return;
      const input = held;
      held = null;
      state.typed = input.length > 0;
      for (const data of input) write(data);
    });
  }

  /** Close a terminal; for a fresh one, everything it started ends first. Never blocks. */
  kill(pty: PtyProcess): void {
    if (this.ending.has(pty)) return;
    const state = this.watched.get(pty);
    // Below a shell that has ended nothing can be verified; pty-orphans.ts takes over on the close.
    const shellEnded = (pty as { _agent?: { exitCode?: number } })._agent?.exitCode !== undefined;
    if (!state?.typed || shellEnded || Date.now() - state.born.to > FRESH_MS) {
      pty.kill();
      return;
    }
    this.ending.add(pty);
    void this.end(pty.pid, state.born).then(
      ({ ended, failed }) => {
        logger.info(`[PtyTree] Ended ${ended.length} process(es) below shell ${pty.pid}`);
        if (failed.length > 0) logger.error(`[PtyTree] Could not end process(es) ${failed.join(', ')} below shell ${pty.pid}`);
      },
      (error: unknown) => logger.error(`[PtyTree] Could not end the processes below shell ${pty.pid}, closing its terminal only: ${error}`),
    ).then(() => this.close(pty));
  }

  /** App quit: a terminal still waiting for its helper closes now. No-op for any other. */
  closeNow(pty: PtyProcess): void {
    this.close(pty);
  }

  private close(pty: PtyProcess): void {
    if (!this.ending.delete(pty)) return;
    try { pty.kill(); }
    catch (error) { logger.error(`[PtyTree] Could not close the terminal of shell ${pty.pid}: ${error}`); }
  }
}
