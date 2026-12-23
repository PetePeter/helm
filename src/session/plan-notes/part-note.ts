/**
 * The part of a plan a huddle worker was given, as an open note that worker has taken, so the notebook
 * shows who does what. A question and not a fact: an assignment is no knowledge to keep once the plan closes.
 */
import type { MemoryManager } from '../memory-manager.js';
import type { NotePool } from './note-pool.js';

export const PART_TEXT_MAX = 300;
/** Also how a session's part is found again; its author is the worker itself. */
const PART_PREFIX = 'Part: ';

export interface Notebook {
  memory: MemoryManager;
  pool: NotePool;
}

/** The session must already be on the plan: that is what puts the note there. */
export function noteTakenPart({ memory, pool }: Notebook, sessionId: string, part: string, givenBy: string): void {
  const note = memory.createForSession(sessionId, { kind: 'question', tldr: `${PART_PREFIX}${part}`, content: `Given by ${givenBy} when this worker joined the huddle. Leave these files to it.` });
  pool.take(sessionId, note.id);
}

/** The part is merged: set it aside, or it would return to the pool as open work when its worker closes. */
export function settlePart({ memory }: Notebook, sessionId: string): void {
  for (const note of memory.listRecords()) {
    if (note.sessionId === sessionId && note.kind === 'question' && note.tldr.startsWith(PART_PREFIX)) memory.setDormant(note.id, true);
  }
}
