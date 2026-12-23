/**
 * The pool: the open notes of a plan (questions, guesses, ideas), each worked on
 * by one session at a time. Nobody hands them out; a session takes one, and
 * settles it or puts it back with what it tried.
 *
 * A take is checked and saved in one synchronous step in the main process, so
 * two sessions can never both get the same note.
 */
import { isCheckedKind, isOpenKind } from '../memory-kind-policy.js';
import type { MemoryManager } from '../memory-manager.js';
import type { MemoryKind, MemoryRecord, NoteTake } from '../../types/memory.js';
import { GUESS_FIRST } from './independent-start.js';

export const TRIED_TEXT_MAX = 1_000;

export interface NoteHolder extends NoteTake {
  name: string;
}

export interface PoolItem {
  id: string;
  kind: MemoryKind;
  tldr: string;
  /** Who wrote it; absent for the user. */
  sessionId?: string;
  createdAt: number;
  taken?: NoteHolder;
  triedCount: number;
}

export type TakeResult =
  | { taken: true; note: MemoryRecord }
  | {
    taken: false;
    /** `held`: another session has it. `busy`: the caller already has another note. */
    reason: 'held' | 'busy';
    holder: NoteHolder;
    /** The note the caller has to finish first. */
    holding?: string;
    free: PoolItem[];
    hint?: string;
  };

export class NotePool {
  constructor(
    private readonly memory: MemoryManager,
    private readonly membersOf: (planId: string) => readonly string[],
    private readonly nameOf: (sessionId: string) => string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every open note of a plan, free or taken. With a session, without the guesses held back from it. */
  poolOf(planId: string, forSessionId?: string): PoolItem[] {
    return this.openNotes(planId)
      .filter((note) => forSessionId === undefined || !this.memory.isHeldBack(forSessionId, note.id))
      .map((note) => ({
        id: note.id,
        kind: note.kind!,
        tldr: note.tldr,
        ...(note.sessionId ? { sessionId: note.sessionId } : {}),
        createdAt: note.createdAt,
        ...(note.taken ? { taken: this.holderOf(note.taken) } : {}),
        triedCount: note.tried?.length ?? 0,
      }));
  }

  /** The same note details, with the holder's name for a session to read. */
  named<T extends { taken?: NoteTake }>(note: T): T {
    return note.taken ? { ...note, taken: this.holderOf(note.taken) } : note;
  }

  /** Taking your own note again changes nothing, the time least of all. */
  take(sessionId: string, id: string): TakeResult {
    const note = this.memory.getRecord(id);
    if (!note) throw new Error(`Memory not found: ${id}`);
    const { planId } = note;
    if (!planId) throw new Error('This note is not on a plan, so it is not in a pool.');
    if (!this.membersOf(planId).includes(sessionId)) {
      throw new Error(`Only sessions on its plan can take a note. Join it first: session_plan_claim {"planId": "${planId}"}`);
    }
    if (this.memory.isHeldBack(sessionId, id)) throw new Error(GUESS_FIRST);
    if (!this.openNotes(planId).some((open) => open.id === id)) throw new Error(`Nothing left to find out: ${closedBecause(note)}.`);

    if (note.taken?.sessionId === sessionId) return { taken: true, note };
    if (note.taken) return this.refuse(sessionId, planId, 'held', note.taken);
    const other = this.memory.listRecords().find((record) => record.taken?.sessionId === sessionId);
    if (other) return { ...this.refuse(sessionId, planId, 'busy', other.taken!), holding: other.id };

    this.memory.changePool([id], (record) => { record.taken = { sessionId, at: this.now() }; }, sessionId);
    return { taken: true, note: this.memory.getRecord(id)! };
  }

  /** Give a note back for anyone to take, with what was tried so nobody repeats it. */
  putBack(sessionId: string, id: string, tried: string): MemoryRecord {
    this.requireHeld(sessionId, id);
    const text = tried.trim();
    if (!text) throw new Error('Say what you tried and saw, for example tried: "Killed the socket by hand: no change"');
    if (text.length > TRIED_TEXT_MAX) throw new Error(`tried is ${text.length} characters; at most ${TRIED_TEXT_MAX}. Shorten it and try again.`);
    this.memory.changePool([id], (record) => {
      delete record.taken;
      record.tried = [...record.tried ?? [], { text, sessionId, at: this.now() }];
    }, sessionId);
    return this.memory.getRecord(id)!;
  }

  /** Settle a note with a checked one. It is open again should that note go, or no longer be checked. */
  answer(sessionId: string, id: string, factId: string): MemoryRecord {
    const note = this.requireHeld(sessionId, id);
    const fact = this.memory.getRecord(factId);
    if (!fact || fact.projectId !== note.projectId || !isCheckedKind(fact.kind)) {
      throw new Error('answeredBy must be the id of a fact or deadend in this project. Write it first with memory_create.');
    }
    this.memory.changePool([id], (record, state) => {
      delete record.taken;
      record.answeredBy = factId;
      if (!state.edges.some((edge) => edge.fromId === factId && edge.toId === id)) {
        state.edges.push({ fromId: factId, toId: id, type: 'supports' });
      }
    }, sessionId);
    return this.memory.getRecord(id)!;
  }

  /** Free every note whose holder is no longer on its plan. Returns what was freed. */
  returnAbandoned(): string[] {
    const ids = this.memory.listRecords()
      .filter(({ taken, planId }) => taken && !(planId && this.membersOf(planId).includes(taken.sessionId)))
      .map((record) => record.id);
    if (ids.length > 0) this.memory.changePool(ids, (record) => { delete record.taken; });
    return ids;
  }

  private refuse(sessionId: string, planId: string, reason: 'held' | 'busy', taken: NoteTake): TakeResult & { taken: false } {
    const hidden = this.openNotes(planId).some((note) => this.memory.isHeldBack(sessionId, note.id));
    return {
      taken: false,
      reason,
      holder: this.holderOf(taken),
      free: this.poolOf(planId, sessionId).filter((item) => !item.taken),
      ...(hidden ? { hint: GUESS_FIRST } : {}),
    };
  }

  private requireHeld(sessionId: string, id: string): MemoryRecord {
    const note = this.memory.getRecord(id);
    if (note?.taken?.sessionId !== sessionId) throw new Error('You do not have this note. Take it first with memory_take.');
    return note;
  }

  private holderOf(taken: NoteTake): NoteHolder {
    return { ...taken, name: this.nameOf(taken.sessionId) ?? taken.sessionId };
  }

  private openNotes(planId: string): MemoryRecord[] {
    return this.memory.listRecords().filter((record) => record.planId === planId && record.dormantSince === undefined
      && isOpenKind(record.kind) && !record.answeredBy);
  }
}

function closedBecause(note: MemoryRecord): string {
  if (isOpenKind(note.kind)) return note.dormantSince !== undefined ? 'it was set aside, memory_get wakes it' : 'it is answered';
  return note.kind ? `it is a ${note.kind}` : 'it has no kind';
}
