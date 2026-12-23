/**
 * Independent start: sessions that share a plan each write their own first guess
 * before they see the others'. Seeing one theory first pulls everybody towards
 * it. Facts, dead ends, questions and ideas are never held back.
 */
import type { MemoryRecord } from '../../types/memory.js';

/** Said instead of "not found": the note exists, and this is how to get to see it. */
export const GUESS_FIRST = 'Write your own first guess (memory_create with kind "guess"), then you see the others\'.';

/** Whose guess this is or was; absent for the user's own and for notes that never were one. */
export function guesserOf(record: MemoryRecord): string | undefined {
  // Guesses from before the field existed only have their author.
  return record.guessedBySessionId ?? (record.kind === 'guess' ? record.sessionId : undefined);
}

export function mustGuessFirst(
  records: readonly MemoryRecord[],
  members: readonly string[],
  sessionId: string,
  planId: string,
): boolean {
  if (members.length < 2 || !members.includes(sessionId)) return false;
  return !records.some((record) => record.planId === planId && guesserOf(record) === sessionId);
}

/** Which records to hold back from `sessionId`. The user's own guesses are shown: they are input, not a colleague's theory. */
export function guessFilter(
  records: readonly MemoryRecord[],
  membersOf: (planId: string) => readonly string[],
  sessionId: string,
): (record: MemoryRecord) => boolean {
  const owes = new Map<string, boolean>();
  return ({ kind, planId, sessionId: author }) => {
    if (kind !== 'guess' || planId === undefined || author === undefined || author === sessionId) return false;
    if (!owes.has(planId)) owes.set(planId, mustGuessFirst(records, membersOf(planId), sessionId, planId));
    return owes.get(planId)!;
  };
}
