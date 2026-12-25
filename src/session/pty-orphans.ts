/**
 * Ends what still runs in a terminal whose shell ended by itself (a crash, the task manager). node-pty forgets
 * the console once the shell is gone, so closing the terminal no longer reaches the CLI. Windows only.
 */
import { logger } from '../utils/logger.js';
import type { PtyProcess } from './pty-manager.js';
import { CLOCK_SLACK_MS, runEndHelper, type BirthWindow, type TreeEndResult } from './pty-tree-end.js';

/** Nobody waits for this helper, and compiling its Windows calls alone takes over a second. */
const HELPER_TIMEOUT_MS = 20_000;

/** The shell's life, in epoch ms. Its pid was its own only in that time. */
export interface ShellLife { pid: number; born: BirthWindow; endedAt: number }
type EndOrphans = (shell: ShellLife) => Promise<TreeEndResult>;

/** The part of node-pty's private WindowsPtyAgent this relies on: called when the shell's exit is reported. */
interface ExitAgent { _$onProcessExit(exitCode: number): void }

function exitAgent(pty: object): ExitAgent | undefined {
  const agent = (pty as { _agent?: Partial<ExitAgent> })._agent;
  return typeof agent?._$onProcessExit === 'function' ? agent as ExitAgent : undefined;
}

/**
 * The link is the console, not a pid. A process started by the shell in its lifetime leads to the terminal's
 * console host, which must be this process's own child, as old as the shell. That host is held open, so its pid
 * cannot be reused, and Windows is asked through an open handle which host each process has. Only a match is
 * ended, through that same handle. A program with its own console, or none, has another host and lives on.
 */
function helperScript({ pid, born, endedAt }: ShellLife): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Helm -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
[DllImport("kernel32.dll")] public static extern bool TerminateProcess(IntPtr handle, uint code);
[DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
[DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
[DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr handle, int kind, out IntPtr value, int size, IntPtr length);
public static long Created(IntPtr handle) {
  long created, a, b, c;
  return GetProcessTimes(handle, out created, out a, out b, out c) ? created : 0;
}
// 49 = ProcessConsoleHostProcess; the two low bits are flags.
public static long ConsoleHost(IntPtr handle) {
  IntPtr value;
  return NtQueryInformationProcess(handle, 49, out value, IntPtr.Size, IntPtr.Zero) == 0 ? value.ToInt64() & ~3L : 0;
}
'@
$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
$query = 0x1000; $end = 0x101001 # query; query, terminate and wait
function StartMs($p) { ($p.CreationDate.ToUniversalTime() - $epoch).TotalMilliseconds }
# A handle to the process in this row of the list, or zero when its pid is another process by now.
function OpenSame($p) {
  $h = [Helm.Native]::OpenProcess($query, $false, [int]$p.ProcessId)
  if ($h -ne [IntPtr]::Zero -and [Math]::Abs([Helm.Native]::Created($h) - $p.CreationDate.ToFileTimeUtc()) -gt 50000) {
    $null = [Helm.Native]::CloseHandle($h); $h = [IntPtr]::Zero
  }
  $h
}
$all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate | Where-Object { $_.CreationDate })
$from = ${born.from - CLOCK_SLACK_MS}; $hostId = 0
foreach ($p in $all) {
  if ($p.ParentProcessId -ne ${pid}) { continue }
  $start = StartMs $p
  if ($start -lt $from -or $start -gt ${endedAt + CLOCK_SLACK_MS}) { continue }
  $h = OpenSame $p
  if ($h -eq [IntPtr]::Zero) { continue }
  $candidate = [Helm.Native]::ConsoleHost($h)
  $null = [Helm.Native]::CloseHandle($h)
  if ($candidate -eq 0) { continue }
  $row = $all | Where-Object { $_.ProcessId -eq $candidate } | Select-Object -First 1
  if (-not $row -or $row.ParentProcessId -ne ${process.pid}) { continue }
  $start = StartMs $row
  if ($start -lt $from -or $start -gt ${born.to + CLOCK_SLACK_MS}) { continue }
  # Never closed: this keeps the host's pid from being reused until the helper ends.
  if ((OpenSame $row) -ne [IntPtr]::Zero) { $hostId = $candidate; break }
}
$ended = @(); $failed = @()
for ($pass = 0; $hostId -ne 0 -and $pass -lt 6; $pass++) {
  $found = 0
  foreach ($process in [Diagnostics.Process]::GetProcesses()) {
    $id = $process.Id
    if ($id -eq $hostId -or $failed -contains $id) { continue }
    $h = [Helm.Native]::OpenProcess($query, $false, $id)
    if ($h -eq [IntPtr]::Zero) { continue }
    if ([Helm.Native]::ConsoleHost($h) -eq $hostId -and [Helm.Native]::WaitForSingleObject($h, 0) -ne 0) {
      $found++
      # The first handle stays open, so the pid is still this process.
      $k = [Helm.Native]::OpenProcess($end, $false, $id)
      if ($k -ne [IntPtr]::Zero -and [Helm.Native]::TerminateProcess($k, 1) -and [Helm.Native]::WaitForSingleObject($k, 1000) -eq 0) { $ended += $id }
      elseif ($k -eq [IntPtr]::Zero -or [Helm.Native]::WaitForSingleObject($k, 0) -ne 0) { $failed += $id }
      if ($k -ne [IntPtr]::Zero) { $null = [Helm.Native]::CloseHandle($k) }
    }
    $null = [Helm.Native]::CloseHandle($h)
  }
  if ($found -eq 0) { break }
}
'ended=' + ($ended -join ',')
'failed=' + ($failed -join ',')
`;
}

/** End every process on the console of a shell that has ended. Ends nothing when that console cannot be proven. */
export function endOrphans(shell: ShellLife): Promise<TreeEndResult> {
  return runEndHelper(helperScript(shell), HELPER_TIMEOUT_MS);
}

/**
 * Follow a terminal from its start, and end its orphans once when it is closed after its shell ended: by the
 * user, or by itself. A shell that ends because of the close needs nothing: the console was still reachable.
 */
export function endOrphansOnClose(pty: PtyProcess, born: BirthWindow, isQuitting: () => boolean, end: EndOrphans = endOrphans): void {
  if (process.platform !== 'win32') return;
  const agent = exitAgent(pty);
  if (!agent) {
    logger.warn('[PTY] node-pty has changed inside: a CLI whose shell ended before it may outlive its terminal');
    return;
  }
  let endedAt: number | undefined;
  let done = false;
  const report = agent._$onProcessExit.bind(agent);
  agent._$onProcessExit = (exitCode) => {
    endedAt ??= Date.now();
    report(exitCode);
  };
  const sweep = () => {
    // When Helm quits, Windows closes its consoles and everything on them.
    if (done || endedAt === undefined || isQuitting()) return;
    done = true;
    void end({ pid: pty.pid, born, endedAt }).then(({ ended, failed }) => {
      if (ended.length > 0) logger.info(`[PTY] Ended ${ended.length} process(es) left by shell ${pty.pid}`);
      if (failed.length > 0) logger.error(`[PTY] Could not end process(es) ${failed.join(', ')} left by shell ${pty.pid}`);
    }, (error: unknown) => logger.error(`[PTY] Could not look for processes left by shell ${pty.pid}: ${error}`));
  };
  let closed = false;
  const close = pty.kill.bind(pty);
  pty.kill = () => {
    closed = true;
    close();
    // Lets an exit that was already queued be reported first: that close came too late as well.
    setImmediate(sweep);
  };
  pty.onExit(() => { if (!closed) sweep(); });
}
