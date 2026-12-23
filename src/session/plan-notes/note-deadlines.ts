/**
 * What happens to a note that is held too long: a line at the holder's next
 * hook, then back to the pool and a request for what was tried.
 *
 * What a session still has to hear is stored on the note until it was really
 * sent, so a frozen session or a restart loses nothing.
 */
import { logger } from '../../utils/logger.js';
import type { MemoryRecord } from '../../types/memory.js';
import { screenToTypeInto, whyNotNow, type TypeIntoFacts } from '../can-type-into.js';
import { leadOf } from '../eta-overrun-watchdog.js';
import type { SessionManager } from '../manager.js';
import type { MemoryManager } from '../memory-manager.js';
import { showsBusyHint } from '../open-prompt.js';
import { endTake, minutesLeft, releasesAt, warnsAt, type NotePoolLimits } from './note-clock.js';
import { cleanNoteText, NOTE_TITLE_MAX } from './note-lines.js';

export type PoolNoticeId = 'poolWarning' | 'poolReleased' | 'poolStuck';

export interface PoolNotice {
  id: PoolNoticeId;
  values: Record<string, string>;
  /** It went out: the session does not hear it again. */
  sent(): void;
}

/** What the sweep may do to a session. Everything else here only changes notes. */
export interface PoolHands extends Omit<TypeIntoFacts, 'startedAt' | 'now'> {
  /** One Esc, or the stop action of its CLI type. Not written once `isCancelled` says so. */
  interrupt(sessionId: string, isCancelled: () => boolean): Promise<void>;
  /** Type and send one line. `check` runs right before it is written and may still reject. */
  prompt(sessionId: string, text: string, guard: { check(): Promise<void>; onTextWritten(): void }): Promise<void>;
  render(sessionId: string, notice: PoolNotice): string;
  tellUser(sessionId: string, title: string, text: string): void;
  sleep?(ms: number): Promise<void>;
}

/** A prompt typed into a CLI that is still cancelling its turn stays unsent, so wait until it is idle. */
const INTERRUPT_ATTEMPTS = 3;
const INTERRUPT_SETTLE_MS = 3_000;

export class NoteDeadlines {
  /** Until the saved sessions are back nobody can say who still works on what. */
  private startedAt: number | null = null;
  private readonly busyWith = new Set<string>();

  constructor(private readonly deps: {
    memory: MemoryManager;
    sessions: Pick<SessionManager, 'getSession'>;
    /** The sessions on a plan. */
    membersOf: (planId: string) => readonly string[];
    limits: () => NotePoolLimits;
    now?: () => number;
  }) {}

  start(): void {
    this.startedAt ??= this.now();
  }

  /** When this Helm had its sessions back; null until then. */
  get sessionsBackAt(): number | null {
    return this.startedAt;
  }

  /** What the session is to hear at its next hook. Asking changes nothing. */
  dueFor(sessionId: string): PoolNotice[] {
    const limits = this.deps.limits();
    const notices: PoolNotice[] = [];
    for (const note of this.deps.memory.listRecords()) {
      // Past the end only the release is still to be said, by the next sweep.
      if (note.taken?.sessionId === sessionId && note.taken.warnedAt === undefined
        && this.now() >= warnsAt(note.taken, limits) && this.now() < releasesAt(note.taken, limits)) {
        const { at } = note.taken;
        notices.push({
          id: 'poolWarning',
          values: { ...describe(note), minutes: String(minutesLeft(note.taken, limits, this.now())) },
          sent: () => this.change(note.id, ({ taken }) => { if (taken?.at === at) taken.warnedAt = this.now(); }),
        });
      }
      if (this.owesUpdate(note, sessionId)) notices.push(this.releasedNotice(note, sessionId));
      if (note.stuck && !note.stuck.told && note.stuck.lead === sessionId) notices.push(this.stuckNotice(note));
    }
    return notices;
  }

  /** Take back what ran out, then tell the sessions that can hear it now. */
  async sweep(hands: PoolHands): Promise<void> {
    if (this.startedAt === null) return;
    const { startedAt } = this;
    const facts: TypeIntoFacts = { ...hands, startedAt, now: () => this.now() };
    const asks = this.releaseOverdue(startedAt);
    for (const note of this.deps.memory.listRecords()) {
      // Without hooks there is no next hook to say it at, so those are tried again.
      for (const { sessionId, told } of note.released ?? []) {
        if (!told && !this.deps.sessions.getSession(sessionId)?.hooked) asks.push({ noteId: note.id, sessionId });
      }
    }
    await Promise.all([
      ...asks.map(({ noteId, sessionId }) => this.oneAtATime(sessionId, () => this.askForUpdate(noteId, sessionId, hands, facts))),
      ...this.leadsToTell(hands).map(({ noteId, sessionId }) => this.oneAtATime(sessionId, () => this.tellLead(noteId, sessionId, hands, facts))),
    ]);
  }

  /** Returns whom to ask for an update now. Who ran out while Helm was off hears it at its next hook. */
  private releaseOverdue(startedAt: number): Array<{ noteId: string; sessionId: string }> {
    const now = this.now();
    const limits = this.deps.limits();
    const overdue = this.deps.memory.listRecords().filter(({ taken }) => taken && releasesAt(taken, limits) <= now);
    if (overdue.length === 0) return [];
    this.deps.memory.changePool(overdue.map(({ id }) => id), (record) => {
      const { sessionId } = record.taken!;
      record.released = [...(record.released ?? []).filter((release) => release.sessionId !== sessionId), { sessionId, at: now }];
      endTake(record, now);
    });
    return overdue
      .filter(({ taken }) => releasesAt(taken!, limits) > startedAt)
      .map(({ id, taken }) => ({ noteId: id, sessionId: taken!.sessionId }));
  }

  private async askForUpdate(noteId: string, sessionId: string, hands: PoolHands, facts: TypeIntoFacts): Promise<void> {
    const getSession = () => this.deps.sessions.getSession(sessionId);
    // A hook may have told it in the meantime, or its update may have come.
    const stillOwed = () => {
      const note = this.deps.memory.getRecord(noteId);
      return note && this.owesUpdate(note, sessionId) ? note : null;
    };
    for (let attempt = 0; ; attempt++) {
      const look = await screenToTypeInto(getSession, facts);
      if (!stillOwed()) return;
      if ('refused' in look) {
        logger.info(`[NotePool] Not typing into ${sessionId}: ${look.refused}. It hears of the release at its next hook.`);
        return;
      }
      // An interrupted CLI reports no end of its turn, so after an Esc only the screen can tell.
      const working = showsBusyHint(look.screen) || (attempt === 0 && getSession()?.activityLevel === 'active');
      if (!working) break;
      if (attempt === INTERRUPT_ATTEMPTS) {
        logger.warn(`[NotePool] ${sessionId} is still busy after ${attempt} interrupts; it hears of the release at its next hook.`);
        return;
      }
      await hands.interrupt(sessionId, () => !stillOwed() || whyNotNow(getSession(), facts) !== null);
      await (hands.sleep ?? sleep)(INTERRUPT_SETTLE_MS);
    }
    const note = stillOwed();
    if (note) await this.type(sessionId, this.releasedNotice(note, sessionId), () => stillOwed() !== null, hands, facts);
  }

  /** The lead of the last holder, or the user when there is none. */
  private leadsToTell(hands: PoolHands): Array<{ noteId: string; sessionId: string }> {
    const tell: Array<{ noteId: string; sessionId: string }> = [];
    for (const note of this.deps.memory.listRecords()) {
      if (!note.stuck || note.stuck.told) continue;
      const holder = this.deps.sessions.getSession(note.stuck.by);
      const lead = (holder && leadOf(holder, this.deps.sessions))
        ?? (note.stuck.lead ? this.deps.sessions.getSession(note.stuck.lead) : null);
      if (lead) {
        if (note.stuck.lead !== lead.id) this.change(note.id, ({ stuck }) => { if (stuck) stuck.lead = lead.id; });
        tell.push({ noteId: note.id, sessionId: lead.id });
        continue;
      }
      // Helm shows a message on the card of a session, so it needs one that is still there. Without one it waits.
      const shownAt = holder?.id ?? this.deps.membersOf(note.planId ?? '').find((id) => this.deps.sessions.getSession(id));
      if (!shownAt) continue;
      const notice = this.stuckNotice(note);
      hands.tellUser(shownAt, 'A question is stuck', `"${cleanNoteText(note.tldr, NOTE_TITLE_MAX)}" came back ${notice.values.times} times without new evidence. Open it in Memories to let a session take it again.`);
      notice.sent();
    }
    return tell;
  }

  /** Never interrupts: a lead that is working hears it at its next hook. */
  private async tellLead(noteId: string, sessionId: string, hands: PoolHands, facts: TypeIntoFacts): Promise<void> {
    const getSession = () => this.deps.sessions.getSession(sessionId);
    const look = await screenToTypeInto(getSession, facts);
    if ('refused' in look || showsBusyHint(look.screen) || getSession()?.activityLevel === 'active') return;
    const note = this.deps.memory.getRecord(noteId);
    const stillStuck = () => {
      const stuck = this.deps.memory.getRecord(noteId)?.stuck;
      return stuck !== undefined && !stuck.told;
    };
    if (note && stillStuck()) await this.type(sessionId, this.stuckNotice(note), stillStuck, hands, facts);
  }

  private async type(sessionId: string, notice: PoolNotice, wanted: () => boolean, hands: PoolHands, facts: TypeIntoFacts): Promise<void> {
    const text = hands.render(sessionId, notice).replace(/\s*\n\s*/g, ' ').trim();
    if (!text) return;
    let written = false;
    await hands.prompt(sessionId, text, {
      check: async () => {
        if (!written && !wanted()) throw new Error('Not typed: a hook said it first');
        const look = await screenToTypeInto(() => this.deps.sessions.getSession(sessionId), facts);
        if ('refused' in look) throw new Error(`Not typed: ${look.refused}`);
      },
      // Marked before it is sent, or the hook of this very prompt would say it a second time.
      onTextWritten: () => {
        written = true;
        notice.sent();
      },
    });
  }

  /** Two notices typed at once would end up in one prompt; what is left out waits for the next hook or sweep. */
  private async oneAtATime(sessionId: string, task: () => Promise<void>): Promise<void> {
    if (this.busyWith.has(sessionId)) return;
    this.busyWith.add(sessionId);
    try {
      await task();
    } catch (error) {
      logger.warn(`[NotePool] Could not tell ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.busyWith.delete(sessionId);
    }
  }

  private owesUpdate(note: MemoryRecord, sessionId: string): boolean {
    return note.released?.some((release) => release.sessionId === sessionId && !release.told) ?? false;
  }

  private releasedNotice(note: MemoryRecord, sessionId: string): PoolNotice {
    return {
      id: 'poolReleased',
      values: { ...describe(note), minutes: String(this.deps.limits().releaseMinutes) },
      sent: () => this.change(note.id, ({ released }) => {
        for (const release of released ?? []) if (release.sessionId === sessionId) release.told = true;
      }),
    };
  }

  private stuckNotice(note: MemoryRecord): PoolNotice {
    return {
      id: 'poolStuck',
      values: { ...describe(note), times: String(note.emptyReturns ?? 0) },
      sent: () => this.change(note.id, ({ stuck }) => { if (stuck) stuck.told = true; }),
    };
  }

  private change(id: string, change: (record: MemoryRecord) => void): void {
    this.deps.memory.changePool([id], change);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** The title is written by an AI and read by another, so it goes through the same cleaning as every note line. */
function describe(note: MemoryRecord): Record<string, string> {
  return { id: note.id, kind: note.kind ?? 'note', title: cleanNoteText(note.tldr, NOTE_TITLE_MAX) };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

