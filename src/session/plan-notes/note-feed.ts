/**
 * Which plan notes a session is still to be told.
 *
 * A session that joins a plan, or lost its context, is due the whole list; after
 * that only news: a checked note that is new or changed. Asking what is due
 * changes nothing. The caller reports what really went out, so a note that did
 * not fit in one hook is still due at the next.
 */
import { isCheckedKind } from '../memory-kind-policy.js';
import type { MemoryWrite } from '../memory-manager.js';
import { readKind, type MemoryRecord } from '../../types/memory.js';
import { logger } from '../../utils/logger.js';
import { byImportance, fitLines, renderNoteLine, type NoteLine } from './note-lines.js';
import type { ToldStore } from './told-store.js';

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
}

type DueNote = NoteLine & { updatedAt: number; version: string };

export interface DueNotes {
  mode: 'list' | 'news';
  plans: NotePlan[];
  notes: DueNote[];
}

/** Everything a reader would want to hear about again; the kind leads so a step down can be recognised. */
function versionOf(note: MemoryRecord): string {
  return [readKind(note), note.updatedAt, ...[...note.disputedWith ?? []].sort()].join('|');
}

function toDueNote(note: MemoryRecord, toldVersion?: string): DueNote {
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
  };
}

export class PlanNoteFeed {
  constructor(private readonly deps: NoteFeedDeps, private readonly told: ToldStore) {}

  due(sessionId: string): DueNotes | null {
    const plans = this.deps.plansOf(sessionId);
    if (plans.length === 0) return null;
    const told = this.told.get(sessionId);
    const joined = plans.filter((plan) => !told.plans.includes(plan.id));
    if (joined.length > 0) {
      const notes = this.notesOf(sessionId, joined).map((note) => toDueNote(note)).sort(byImportance);
      if (notes.length > 0) return { mode: 'list', plans: joined, notes };
      this.markTold(sessionId, { mode: 'list', plans: joined, notes });
    }
    const notes = this.notesOf(sessionId, plans)
      .map((note) => toDueNote(note, told.notes[note.id]))
      .filter((note) => note.version !== told.notes[note.id] && (isCheckedKind(note.kind) || note.steppedDown))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    return notes.length > 0 ? { mode: 'news', plans, notes } : null;
  }

  /**
   * The due notes as lines within `budget`, plus what to mark once they are
   * sent. A cut list counts as told, because it says how to get the rest; cut
   * news stays due.
   */
  render(due: DueNotes, budget: number): { text: string; sent: DueNotes } {
    const lines = due.notes.map(renderNoteLine);
    const more = due.mode === 'list'
      ? (left: number) => `${left} more: ${due.plans.map((plan) => `memory_list {"planId": "${plan.id}"}`).join(', ')}`
      : (left: number) => `${left} more at your next step`;
    const { text, shown } = fitLines(lines, budget, more);
    return { text, sent: due.mode === 'list' ? due : { ...due, notes: due.notes.slice(0, shown) } };
  }

  markTold(sessionId: string, sent: DueNotes): void {
    const told = this.told.get(sessionId);
    this.told.set(sessionId, {
      plans: sent.mode === 'list' ? [...new Set([...told.plans, ...sent.plans.map((plan) => plan.id)])] : told.plans,
      notes: { ...told.notes, ...Object.fromEntries(sent.notes.map((note) => [note.id, note.version])) },
    });
  }

  /** The writer knows what it wrote. Called from the memory write itself, so it must never fail one. */
  recordWrite({ sessionId, noteIds }: MemoryWrite): void {
    try {
      if (this.deps.plansOf(sessionId).length === 0) return;
      const notes = noteIds.map((id) => this.deps.getNote(id)).filter((note) => note !== null);
      this.markTold(sessionId, { mode: 'news', plans: [], notes: notes.map((note) => toDueNote(note)) });
    } catch (error) {
      logger.warn(`[PlanNotes] Could not note what ${sessionId} wrote: ${String(error)}`);
    }
  }

  /** The session's context was compacted or cleared, or the session is gone. */
  forget(sessionId: string): void {
    this.told.forget(sessionId);
  }

  private notesOf(sessionId: string, plans: readonly NotePlan[]): MemoryRecord[] {
    const notes = plans.flatMap((plan) => this.deps.notesOf(sessionId, plan.id));
    return [...new Map(notes.map((note) => [note.id, note])).values()];
  }
}
