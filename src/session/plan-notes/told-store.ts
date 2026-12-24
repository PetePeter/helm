import { readFileSync } from 'node:fs';
import { CoalescedFlusher } from '../coalesced-flusher.js';
import { atomicWriteFile, atomicWriteFileSync, isRecord, isString } from '../persistence-utils.js';
import { logger } from '../../utils/logger.js';

/** What one session has in its context: the plans whose list it got, and each note in the version it was told. */
export interface ToldState {
  plans: string[];
  notes: Record<string, string>;
  /** Notes that only counted in "5 more" of a cut list: marked as told, but never seen. */
  cut?: string[];
  /** Per project file the notes the session knows about, see `file-notes.ts`. */
  files?: Record<string, string[]>;
}

/**
 * What every session was already told, in a file of its own: on the session
 * record it would grow sessions.yaml and every session update sent to the
 * windows. Losing it only means telling a session again, so nothing here throws
 * and nothing waits for the disk.
 */
export class ToldStore {
  private readonly sessions = new Map<string, ToldState>();
  private pending = false;
  private readonly flusher: CoalescedFlusher;

  constructor(private readonly filePath: string) {
    this.load();
    this.flusher = new CoalescedFlusher({
      hasPending: () => this.pending,
      flush: () => this.write(),
      flushSync: () => this.writeSync(),
    }, { coalesceMs: 500, label: 'PlanNotes' });
  }

  get(sessionId: string): ToldState {
    return this.sessions.get(sessionId) ?? { plans: [], notes: {} };
  }

  set(sessionId: string, state: ToldState): void {
    this.sessions.set(sessionId, state);
    this.pending = true;
    this.flusher.schedule();
  }

  /**
   * The session no longer has it in its context. Written at once: a restart that
   * still found the old state would keep the notes from the session for good.
   */
  forget(sessionId: string): void {
    if (!this.sessions.delete(sessionId)) return;
    this.pending = true;
    this.flusher.scheduleSoon();
  }

  /** Drop every session that is gone, so the file can not grow for ever. */
  keepOnly(sessionIds: ReadonlySet<string>): void {
    for (const id of [...this.sessions.keys()]) if (!sessionIds.has(id)) this.forget(id);
  }

  flushNow(): Promise<void> {
    return this.flusher.flushNow();
  }

  dispose(): void {
    this.flusher.dispose();
    if (this.pending && !this.flusher.busy) this.writeSync();
  }

  private load(): void {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      const sessions = isRecord(parsed) && isRecord(parsed.sessions) ? parsed.sessions : {};
      for (const [id, value] of Object.entries(sessions)) {
        if (!isRecord(value) || !Array.isArray(value.plans) || !isRecord(value.notes)) continue;
        this.sessions.set(id, {
          plans: value.plans.filter(isString),
          notes: Object.fromEntries(Object.entries(value.notes).filter((entry): entry is [string, string] => isString(entry[1]))),
          ...(Array.isArray(value.cut) ? { cut: value.cut.filter(isString) } : {}),
          ...(isRecord(value.files) ? {
            files: Object.fromEntries(Object.entries(value.files)
              .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
              .map(([file, notes]) => [file, notes.filter(isString)])),
          } : {}),
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`[PlanNotes] Could not read what sessions were told, telling them again: ${String(error)}`);
      }
    }
  }

  private serialize(): string {
    return `${JSON.stringify({ version: 1, sessions: Object.fromEntries(this.sessions) })}\n`;
  }

  private async write(): Promise<boolean> {
    // Cleared before the write, so a change made while it runs is still pending after it.
    this.pending = false;
    try {
      await atomicWriteFile(this.filePath, this.serialize());
      return true;
    } catch (error) {
      this.pending = true;
      logger.warn(`[PlanNotes] Could not save what sessions were told: ${String(error)}`);
      return false;
    }
  }

  private writeSync(): boolean {
    try {
      atomicWriteFileSync(this.filePath, this.serialize());
      this.pending = false;
      return true;
    } catch (error) {
      logger.warn(`[PlanNotes] Could not save what sessions were told: ${String(error)}`);
      return false;
    }
  }
}
