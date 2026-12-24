/**
 * Which plan notes a session is still to be told.
 *
 * A session that joins a plan, or lost its context, is due the whole list; after
 * that only news: a checked note that is new or changed, a new question, and an
 * open note that was taken, put back or answered. A session that still owes its
 * own first guess is asked for it, and gets the others' guesses after. One that
 * has guessed is told the first guess of each colleague who guesses later, but
 * no further ones. Asking what is due changes nothing. The caller reports what really went out, so a note that did
 * not fit in one hook is still due at the next.
 */
import { isCheckedKind, isOpenKind } from '../memory-kind-policy.js';
import type { MemoryWrite } from '../memory-manager.js';
import { readKind, type MemoryRecord, type NoteTake } from '../../types/memory.js';
import { logger } from '../../utils/logger.js';
import { guesserOf } from './independent-start.js';
import { byImportance, fitLines, renderNoteLine, type NoteLine } from './note-lines.js';
import type { ToldState, ToldStore } from './told-store.js';

export interface NotePlan {
  id: string;
  humanId?: string;
}

export interface NoteFeedDeps {
  /** Every open plan the session is a member of. */
  plansOf(sessionId: string): NotePlan[];
  /** The plan's notes this session may read, without the ones set aside. */
  notesOf(sessionId: string, planId: string): MemoryRecord[];
  getNote(id: string): MemoryRecord | null;
  nameOf(sessionId: string): string | undefined;
  minutesLeft(taken: NoteTake): number;
  /** Whether the session has to write its own first guess on this plan. */
  mustGuessFirst(sessionId: string, planId: string): boolean;
  /** Whether the note is a guess the session may not see yet. */
  isHeldBack(sessionId: string, noteId: string): boolean;
}

type DueNote = NoteLine & { updatedAt: number; version: string };

export interface DueNotes {
  mode: 'list' | 'news';
  plans: NotePlan[];
  notes: DueNote[];
  /** Plans on which the session is asked for its own first guess. */
  guessFirst?: NotePlan[];
  /** Set by `render`: the notes a cut list left out. */
  cut?: string[];
}

/** How a plan is remembered while the others' guesses on it are held back. */
const guessFirstKey = (planId: string) => `${planId}#guess-first`;

/** Everything a reader would want to hear about again; the kind leads so a step down can be recognised. */
function versionOf(note: MemoryRecord): string {
  const text = [readKind(note), note.updatedAt, ...[...note.disputedWith ?? []].sort()].join('|');
  const pool = [
    note.taken && `taken ${note.taken.sessionId} ${note.taken.at}`,
    note.tried && `tried ${note.tried.length}`,
    note.stuck && 'stuck',
    note.answeredBy && `answered ${note.answeredBy}`,
  ].filter(Boolean).join('|');
  return pool ? `${text}${POOL_MARK}${pool}` : text;
}

/** Whether the session has seen the note as it is now, in a plan's list or news. */
export function hasSeen(told: ToldState, note: MemoryRecord): boolean {
  return told.notes[note.id]?.split('|')[1] === String(note.updatedAt) && !told.cut?.includes(note.id);
}

const POOL_MARK = '|pool|';
const poolPart = (version = '') => version.split(POOL_MARK)[1] ?? '';

function isNews(note: DueNote, toldVersion: string | undefined): boolean {
  if (note.version === toldVersion) return false;
  if (isCheckedKind(note.kind) || note.steppedDown) return true;
  if (!isOpenKind(note.kind)) return false;
  return (note.kind === 'question' && toldVersion === undefined) || poolPart(note.version) !== poolPart(toldVersion);
}

function toDueNote(note: MemoryRecord, { nameOf, minutesLeft }: Pick<NoteFeedDeps, 'nameOf' | 'minutesLeft'>, toldVersion?: string): DueNote {
  const kind = readKind(note);
  return {
    id: note.id,
    kind,
    tldr: note.tldr,
    updatedAt: note.updatedAt,
    version: versionOf(note),
    ...(note.scope ? { scope: note.scope } : {}),
    ...(note.disputedWith ? { disputedWith: note.disputedWith } : {}),
    ...(isCheckedKind(toldVersion?.split('|')[0]) && !isCheckedKind(kind) ? { steppedDown: true } : {}),
    ...(note.taken ? { takenBy: nameOf(note.taken.sessionId) ?? note.taken.sessionId, minutesLeft: minutesLeft(note.taken) } : {}),
    ...(note.stuck ? { stuck: true } : {}),
    ...(note.answeredBy ? { answeredBy: note.answeredBy } : {}),
    ...(/(^|\|)(taken|answered) /.test(poolPart(toldVersion)) && !note.taken && !note.answeredBy && isOpenKind(kind) ? { freed: true } : {}),
    // A fact keeps what was tried before it, but is no longer there to be taken.
    ...(note.tried && isOpenKind(kind) ? { tries: note.tried.length } : {}),
  };
}

export class PlanNoteFeed {
  constructor(private readonly deps: NoteFeedDeps, private readonly told: ToldStore) {}

  due(sessionId: string): DueNotes | null {
    const plans = this.deps.plansOf(sessionId);
    if (plans.length === 0) return null;
    const told = this.told.get(sessionId);
    const owes = new Set(plans.filter((plan) => this.deps.mustGuessFirst(sessionId, plan.id)));
    const joined = plans.filter((plan) => !told.plans.includes(owes.has(plan) ? guessFirstKey(plan.id) : plan.id));
    if (joined.length > 0) {
      // A plan it already had a list of only owes what that list left out.
      const [again, fresh] = [true, false].map((known) => joined.filter((plan) =>
        (told.plans.includes(plan.id) || told.plans.includes(guessFirstKey(plan.id))) === known));
      const missed = this.notesOf(sessionId, again).filter((note) => versionOf(note) !== told.notes[note.id]);
      const notes = [...new Map([...this.notesOf(sessionId, fresh), ...missed].map((note) => [note.id, note])).values()]
        .map((note) => toDueNote(note, this.deps)).sort(byImportance);
      const guessFirst = joined.filter((plan) => owes.has(plan));
      const due: DueNotes = { mode: 'list', plans: joined, notes, ...(guessFirst.length > 0 ? { guessFirst } : {}) };
      if (notes.length > 0 || guessFirst.length > 0) return due;
      this.markTold(sessionId, due);
    }
    const records = this.notesOf(sessionId, plans);
    const firstGuesses = this.unheardFirstGuesses(records, told);
    const notes = records
      .map((note) => toDueNote(note, this.deps, told.notes[note.id]))
      .filter((note) => firstGuesses.has(note.id) || isNews(note, told.notes[note.id]))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    return notes.length > 0 ? { mode: 'news', plans, notes } : null;
  }

  /**
   * The due notes as lines within `budget`, plus what to mark once they are
   * sent. A cut list counts as told, because it says how to get the rest; cut
   * news stays due.
   */
  render(due: DueNotes, budget: number): { text: string; sent: DueNotes } {
    const lines = [
      ...(due.guessFirst ?? []).map((plan) =>
        `Write your own first guess on ${plan.humanId ?? plan.id} (memory_create, kind "guess"); then you see the others'.`),
      ...due.notes.map(renderNoteLine),
    ];
    const more = due.mode === 'list'
      ? (left: number) => `${left} more: ${due.plans.map((plan) => `memory_list {"planId": "${plan.id}"}`).join(', ')}`
      : (left: number) => `${left} more at your next step`;
    const { text, shown } = fitLines(lines, budget, more);
    if (due.mode === 'news') return { text, sent: { ...due, notes: due.notes.slice(0, shown) } };
    const cut = due.notes.slice(Math.max(0, shown - (due.guessFirst?.length ?? 0))).map((note) => note.id);
    return { text, sent: { ...due, cut } };
  }

  markTold(sessionId: string, sent: DueNotes): void {
    const told = this.told.get(sessionId);
    // One entry per plan: which of its two lists the session had last.
    const listed = sent.mode === 'list' ? sent.plans : [];
    const replaced = new Set(listed.flatMap((plan) => [plan.id, guessFirstKey(plan.id)]));
    const sentIds = new Set(sent.notes.map((note) => note.id));
    const cut = [...(told.cut ?? []).filter((id) => !sentIds.has(id)), ...sent.cut ?? []];
    const { cut: _before, ...kept } = told;
    this.told.set(sessionId, {
      ...kept,
      ...(cut.length > 0 ? { cut } : {}),
      plans: [
        ...told.plans.filter((key) => !replaced.has(key)),
        ...listed.map((plan) => (sent.guessFirst?.includes(plan) ? guessFirstKey(plan.id) : plan.id)),
      ],
      notes: { ...told.notes, ...Object.fromEntries(sent.notes.map((note) => [note.id, note.version])) },
    });
  }

  /** The writer knows what it wrote. Called from the memory write itself, so it must never fail one. */
  recordWrite({ sessionId, noteIds }: MemoryWrite): void {
    try {
      if (this.deps.plansOf(sessionId).length === 0) return;
      const notes = noteIds.map((id) => this.deps.getNote(id)).filter((note) => note !== null);
      this.markTold(sessionId, { mode: 'news', plans: [], notes: notes.map((note) => toDueNote(note, this.deps)) });
    } catch (error) {
      logger.warn(`[PlanNotes] Could not note what ${sessionId} wrote: ${String(error)}`);
    }
  }

  /** The session's context was compacted or cleared, or the session is gone. */
  forget(sessionId: string): void {
    this.told.forget(sessionId);
  }

  /**
   * The oldest guess of every colleague this session has heard no guess of yet.
   * Going by what was told, not by which guess is oldest, one colleague's guesses
   * are never pushed twice.
   */
  private unheardFirstGuesses(records: readonly MemoryRecord[], told: ToldState): Set<string> {
    const author = (note: MemoryRecord) => `${note.planId} ${guesserOf(note)}`;
    const toldAsGuess = (id: string) => ['guess', 'fact', 'deadend'].includes(told.notes[id]?.split('|')[0]);
    const unheard = records.filter((note) => note.kind === 'guess' && guesserOf(note) && !toldAsGuess(note.id));
    if (unheard.length === 0) return new Set();
    const heard = new Set(Object.keys(told.notes).filter(toldAsGuess)
      .map((id) => this.deps.getNote(id)).filter((note) => note !== null).map(author));
    const first = new Map<string, MemoryRecord>();
    for (const note of unheard) {
      const known = first.get(author(note));
      if (!heard.has(author(note)) && (!known || note.createdAt < known.createdAt)) first.set(author(note), note);
    }
    return new Set([...first.values()].map((note) => note.id));
  }

  private notesOf(sessionId: string, plans: readonly NotePlan[]): MemoryRecord[] {
    const notes = plans.flatMap((plan) => this.deps.notesOf(sessionId, plan.id))
      .filter((note) => !this.deps.isHeldBack(sessionId, note.id));
    return [...new Map(notes.map((note) => [note.id, note])).values()];
  }
}
