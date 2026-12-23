// Node's raw mode on Windows leaves the console's VT input off, and Windows then drops the bracketed-paste markers:
// a pasted line break would reach the mock as the Enter key, which no real CLI does. Node has no call for it, so a
// short PowerShell process sets the mode on the console both share.

import { spawnSync } from 'node:child_process';

const SCRIPT = `
$k = Add-Type -PassThru -Namespace MockCli -Name Kernel -MemberDefinition '
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out uint m);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, uint m);'
$input_ = $k::GetStdHandle(-10)
[uint32]$mode = 0
if ($k::GetConsoleMode($input_, [ref]$mode) -and $k::SetConsoleMode($input_, $mode -bor 0x200)) { exit 0 }
exit 1`;

/** Call after setRawMode (which resets the mode) and before reading. Throws when it fails: the mock would mislead. */
export function keepPasteMarkers() {
  if (process.platform !== 'win32' || !process.stdin.isTTY) return;
  const result = spawnSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
    { stdio: ['inherit', 'ignore', 'ignore'], timeout: 30_000 });
  if (result.status !== 0) throw new Error(`could not turn on VT input (${result.error?.message ?? `exit ${result.status}`}); pastes would arrive as keys`);
}
