/**
 * The part of a plan a huddle worker was given, as an open note that worker has taken, so the notebook
 * shows who does what. A question and not a fact: an assignment is no knowledge to keep once the plan closes.
 */
import type { MemoryManager } from '../memory-manager.js';
import type { NotePool, PoolItem } from './note-pool.js';

export const PART_TEXT_MAX = 300;
/** Also how a session's part is found again; its author is the worker itself. */
const PART_PREFIX = 'Part: ';

export interface Notebook {
  memory: MemoryManager;
  pool: NotePool;
}

/** The open question of the plan that a part answers, or a refusal: called before anything is made for the worker. */
export function questionForPart(notebook: Notebook | null, planId: string, noteId: string): PoolItem {
  const note = notebook?.pool.poolOf(planId).find((open) => open.id === noteId);
  if (note?.kind !== 'question' || note.tldr.startsWith(PART_PREFIX)) throw new Error(`partNoteId ${noteId} is not an open question in this plan's notebook. Leave it out when the part answers none.`);
  if (note.taken && note.taken.sessionId !== note.sessionId) throw new Error(`"${note.taken.name}" is already working on the question ${noteId}: give the new worker another part.`);
  return note;
}

/**
 * The session must already be on the plan: that is what puts the note there. With the question the part
 * answers, that one is set aside, so the same work is not open twice.
 */
export function noteTakenPart({ memory, pool }: Notebook, sessionId: string, part: string, givenBy: string, question?: PoolItem): void {
  const answers = question ? ` It answers the question: ${question.tldr}` : '';
  const note = memory.createForSession(sessionId, { kind: 'question', tldr: `${PART_PREFIX}${part}`, content: `Given by ${givenBy} when this worker joined the huddle. Leave these files to it.${answers}` });
  pool.take(sessionId, note.id);
  if (question) memory.setDormant(question.id, true);
}

/** The part is merged: set it aside, or it would return to the pool as open work when its worker closes. */
export function settlePart({ memory }: Notebook, sessionId: string): void {
  for (const note of memory.listRecords()) {
    if (note.sessionId === sessionId && note.kind === 'question' && note.tldr.startsWith(PART_PREFIX)) memory.setDormant(note.id, true);
  }
}
