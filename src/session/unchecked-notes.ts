/**
 * Notes nobody ever checked, most of them older than note kinds. They are settled
 * one by one by the sessions that come across them: confirmed, corrected, or
 * marked wrong. A wrong note leaves recall but is kept, with the reason and who
 * said so, and can be put back.
 */
import { NOTE_TEXT_MAX, RING_ME_PREFIX, storedKind } from './memory-kind-policy.js';
import type { NoteWriter } from './memory-kind-policy.js';
import { UNCHECKED_KIND, readKind, type MemoryReadKind, type MemoryRecord } from '../types/memory.js';

/** Goes out with a note's full text, so it stays short. */
export const SETTLE_QUESTION = 'Unchecked. Only if it matters to your work now, settle it with memory_update: '
  + 'kind "fact" + evidence, or the corrected text + kind, or wrong: "why". '
  + 'A preference or rule of the user: follow it; only the user\'s own words confirm or drop it.';

type Checkable = Pick<MemoryRecord, 'tldr' | 'agentRun' | 'summary'> & { kind?: MemoryReadKind; wrong?: unknown };

/** Whether somebody should still check it. Results of a run, summaries and watches claim nothing to check. */
export function needsCheck(note: Checkable): boolean {
  return readKind(note) === UNCHECKED_KIND && !note.wrong && !note.agentRun && !note.summary
    && !note.tldr.startsWith(RING_ME_PREFIX);
}

/** Each session is asked once per note, at its first read. Whoever wrote it said all it knew. */
export function shouldAsk(note: MemoryRecord, sessionId: string): boolean {
  return needsCheck(note) && note.sessionId !== sessionId
    && note.lastRecallSessionId !== sessionId && !note.recallSessionIds?.includes(sessionId);
}

/** Mark a note wrong, or with an empty reason put it back. Changes `record`; its text, links and dates stay. */
export function applyWrong(record: MemoryRecord, reason: string, writer: NoteWriter): void {
  const text = reason.trim();
  if (!text) {
    delete record.wrong;
    return;
  }
  if (record.wrong) throw new Error('This note is marked wrong already. Pass wrong: "" to put it back.');
  if (storedKind(record) !== undefined) {
    throw new Error('Only an unchecked note can be marked wrong. Correct this one instead: kind "guess" with the new text, '
      + 'kind "deadend" with a scope, or the new text with new evidence.');
  }
  if (text.length > NOTE_TEXT_MAX) {
    throw new Error(`wrong is ${text.length} characters; at most ${NOTE_TEXT_MAX}. Shorten it and try again.`);
  }
  record.wrong = {
    reason: text,
    at: writer.at,
    ...(writer.sessionId ? { sessionId: writer.sessionId } : {}),
    ...(writer.planId ? { planId: writer.planId } : {}),
  };
}
