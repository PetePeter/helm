/**
 * How long a session may keep an open note. The clock is on the note itself, as
 * dates: it survives a restart, and time while Helm is off counts.
 */
import type { MemoryEvidence, MemoryRecord, NoteTake } from '../../types/memory.js';

const MINUTE_MS = 60_000;

export interface NotePoolLimits {
  /** The holder is reminded after this long without new evidence. */
  warnMinutes: number;
  /** The note goes back to the pool after this long without new evidence. */
  releaseMinutes: number;
}

export const DEFAULT_NOTE_POOL_LIMITS: Readonly<NotePoolLimits> = { warnMinutes: 20, releaseMinutes: 30 };
export const NOTE_POOL_MAX_MINUTES = 1_440;

/** Returned this often without new evidence, a note goes to the lead instead of round again. */
export const STUCK_AFTER_RETURNS = 3;

export function areNotePoolLimits(value: unknown): value is NotePoolLimits {
  if (typeof value !== 'object' || value === null) return false;
  const { warnMinutes, releaseMinutes } = value as NotePoolLimits;
  return Number.isInteger(warnMinutes) && Number.isInteger(releaseMinutes)
    && warnMinutes >= 1 && warnMinutes < releaseMinutes && releaseMinutes <= NOTE_POOL_MAX_MINUTES;
}

const clockStart = (taken: NoteTake): number => Math.max(taken.at, taken.evidenceAt ?? 0);

export function warnsAt(taken: NoteTake, limits: NotePoolLimits): number {
  return clockStart(taken) + limits.warnMinutes * MINUTE_MS;
}

export function releasesAt(taken: NoteTake, limits: NotePoolLimits): number {
  return clockStart(taken) + limits.releaseMinutes * MINUTE_MS;
}

export function minutesLeft(taken: NoteTake, limits: NotePoolLimits, now: number): number {
  return minutesUntil(releasesAt(taken, limits), now);
}

export function minutesUntil(at: number, now: number): number {
  return Math.max(0, Math.ceil((at - now) / MINUTE_MS));
}

/** Another quote or source than the note had. Rewording the note itself is no evidence, and neither is sending the same again. */
export function isNewEvidence(before: MemoryEvidence | undefined, after: MemoryEvidence): boolean {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
  return !before || flat(before.quote) !== flat(after.quote) || flat(before.source) !== flat(after.source);
}

/** The work leads somewhere: a full new clock, and the empty returns are forgotten. */
export function restartClock(record: MemoryRecord, at: number): void {
  delete record.emptyReturns;
  delete record.stuck;
  if (!record.taken) return;
  record.taken.evidenceAt = at;
  delete record.taken.warnedAt;
}

/** The holder gives the note up or is gone, or Helm takes it back. */
export function endTake(record: MemoryRecord, at: number): void {
  const { taken } = record;
  if (!taken) return;
  delete record.taken;
  if (taken.evidenceAt !== undefined) return;
  record.emptyReturns = (record.emptyReturns ?? 0) + 1;
  if (record.emptyReturns >= STUCK_AFTER_RETURNS) {
    record.stuck = { by: taken.sessionId, at, ...(taken.lead ? { lead: taken.lead } : {}) };
  }
}
