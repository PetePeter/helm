/**
 * Who holds a path open, for an error a user can act on ("vite (pid 1234)" beats "EBUSY").
 * Windows only, best effort: an empty list means nothing was found, never that nothing holds it.
 *
 * Two probes in one PowerShell call: the Restart Manager for processes with a handle on `file`
 * (it cannot see directory handles or a process's working directory), and processes whose
 * command line or executable names `dir` (a dev server or watcher started in the worktree).
 * Paths reach PowerShell through the environment, never through the script text.
 */
import { execFile } from 'node:child_process';

const PROBE_TIMEOUT_MS = 20_000;

const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$found = @()
if ($env:HELM_LOCK_FILE) {
  Add-Type -TypeDefinition @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class HelmRm {
  [StructLayout(LayoutKind.Sequential)] struct UP { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME T; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PI {
    public UP P; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string N;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string S;
    public int AppType; public uint Status; public uint Ts; [MarshalAs(UnmanagedType.Bool)] public bool R; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, StringBuilder k);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nf, string[] f, uint na, UP[] a, uint ns, string[] s);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint need, ref uint n, [In, Out] PI[] info, ref uint reasons);
  public static string[] Who(string path) {
    var r = new List<string>(); uint h;
    if (RmStartSession(out h, 0, new StringBuilder(64)) != 0) return r.ToArray();
    try {
      if (RmRegisterResources(h, 1, new[] { path }, 0, null, 0, null) != 0) return r.ToArray();
      uint need = 0, n = 0, reasons = 0;
      if (RmGetList(h, out need, ref n, null, ref reasons) == 234 && need > 0) {
        var info = new PI[need]; n = need;
        if (RmGetList(h, out need, ref n, info, ref reasons) == 0)
          for (int i = 0; i < n; i++) r.Add(info[i].N + " (pid " + info[i].P.Pid + ")");
      }
    } finally { RmEndSession(h); }
    return r.ToArray();
  }
}
'@
  $found += [HelmRm]::Who($env:HELM_LOCK_FILE)
}
if ($env:HELM_LOCK_DIR) {
  $d = $env:HELM_LOCK_DIR.ToLower()
  $found += Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and (($_.CommandLine -and $_.CommandLine.ToLower().Contains($d)) -or ($_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($d)))
  } | ForEach-Object { "$($_.Name) (pid $($_.ProcessId))" }
}
$found | Sort-Object -Unique
`;

/** Processes holding `file` open or running from/naming `dir`, e.g. ["node.exe (pid 4242)"]. */
export function lockingProcesses(target: { file?: string; dir?: string }): Promise<string[]> {
  if (process.platform !== 'win32' || (!target.file && !target.dir)) return Promise.resolve([]);
  return new Promise(resolvePromise => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT], {
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, HELM_LOCK_FILE: target.file ?? '', HELM_LOCK_DIR: target.dir ?? '' },
    }, (error, stdout) => {
      if (error && !stdout) return resolvePromise([]);
      resolvePromise(String(stdout).split(/\r?\n/).map(line => line.trim()).filter(Boolean));
    });
  });
}
