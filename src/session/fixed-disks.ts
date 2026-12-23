/** Which local fixed disks this PC has (docs/pc-stats.md). */

import { execFile } from 'node:child_process';

const LOOKUP_TIMEOUT_MS = 20_000;
/** System.IO.DriveType.Fixed */
const DRIVE_TYPE_FIXED = '3';
const LIST_DRIVES = "[System.IO.DriveInfo]::GetDrives() | ForEach-Object { '{0} {1}' -f $_.Name, [int]$_.DriveType }";

/** Lines like `C:\ 3`: drive and its type. Everything that is not fixed is left out. */
export function parseFixedDisks(output: string): string[] {
  return output.split(/\r?\n/)
    .map(line => /^([A-Z]:)\\ (\d+)$/i.exec(line.trim()))
    .filter(match => match?.[2] === DRIVE_TYPE_FIXED)
    .map(match => match![1].toUpperCase())
    .sort();
}

/**
 * Node does not know the drive type, so Windows is asked through one hidden process.
 * Rejects when the answer has no disk at all: that is a failed lookup, not a PC without one.
 */
export async function listFixedDisks(): Promise<string[]> {
  if (process.platform !== 'win32') return ['/'];
  const output = await new Promise<string>((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST_DRIVES],
      { windowsHide: true, timeout: LOOKUP_TIMEOUT_MS },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  const disks = parseFixedDisks(output);
  if (disks.length === 0) throw new Error('the drive lookup returned no fixed disk');
  return disks;
}
