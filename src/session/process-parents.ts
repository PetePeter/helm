/**
 * Which processes have a child right now. A PTY is a shell that outlives the CLI typed into it, so a
 * child under that shell is the operating system's own word that a CLI is still running there.
 */
import { execFile } from 'node:child_process';
import { logger } from '../utils/logger.js';

export const TIMEOUT_MS = 5_000;
/** Long enough for sends started together to share one snapshot (about 1.5 s of PowerShell). */
const BURST_MS = 25;

/** The parent pid of every running process. */
export function listProcessParents(timeoutMs = TIMEOUT_MS): Promise<Set<number>> {
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process -Property ParentProcessId | ForEach-Object { $_.ParentProcessId }']] as const
    : ['ps', ['-Ao', 'ppid=']] as const;
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(new Set(String(stdout).split(/\s+/).filter(Boolean).map(Number)));
    });
  });
}

/**
 * Shares snapshots, but only ones started after the caller asked: an older one proves nothing about now.
 * A list that fails, most likely on a busy machine, is tried again: one try per entry of `limitsMs`.
 */
export class ParentProbe {
  private next: Promise<ReadonlySet<number> | null> | null = null;

  constructor(
    private readonly list: (timeoutMs: number) => Promise<ReadonlySet<number>> = listProcessParents,
    private readonly burstMs = BURST_MS,
    private readonly limitsMs: readonly number[] = [TIMEOUT_MS, TIMEOUT_MS],
  ) {}

  /** Null when every try failed: what runs is unknown, which is not the same as nothing. */
  read(): Promise<ReadonlySet<number> | null> {
    this.next ??= new Promise<void>(resolve => setTimeout(resolve, this.burstMs)).then(() => {
      this.next = null;
      return this.snapshot();
    });
    return this.next;
  }

  private async snapshot(): Promise<ReadonlySet<number> | null> {
    for (const limitMs of this.limitsMs) {
      try {
        const parents = await this.list(limitMs);
        if (parents.size > 0) return parents;
        logger.warn('[ParentProbe] The process list came back empty');
      } catch (error) {
        logger.warn(`[ParentProbe] Could not list processes: ${error}`);
      }
    }
    return null;
  }
}
