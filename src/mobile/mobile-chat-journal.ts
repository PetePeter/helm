/**
 * MobileChatJournal — the ONE rolling record of every chat message this hub has
 * fanned out to phones, and the thing catch-up replays from.
 *
 * WHY A JOURNAL: fan-out is live-only. A phone that was out of range, or an app
 * whose process died with its in-memory threads, simply missed everything.
 * The journal carries the durable record of "was I told?" for phone delivery,
 * decoupling "was sent" from "was received": every message is appended ONCE,
 * whether or not any phone took it, and each phone catches up from its own
 * cursor when its link next comes up.
 *
 * ONE GLOBAL SEQUENCE, not per-phone. Cursors are the phones' business — the
 * hub never tracks who is behind, so a fourth paired phone needs no new state
 * here and a factory-reset APK is just a cursor at zero.
 *
 * DELIVERED ENTRIES STAY, and retention is the SESSION'S lifetime, not an age:
 * entries survive until their session is permanently gone — purged from the
 * recycle bin (expiry, Forget, Empty) or closed without ever being recoverable.
 * A phone that comes back a week later still gets the conversation, because the
 * session (or its bin entry) was alive the whole time. The hard entry cap is
 * the only unconditional bound, and exists only so a runaway agent cannot grow
 * the file without bound — at chat volumes it is never reached.
 *
 * Alerts and artifact notices are deliberately NOT journaled: a notification is
 * only true while it happens, and replaying "needs input" an hour late is the
 * failure the alert path exists to avoid. See docs/chat-fan-out.md.
 *
 * Shaped like MobileDeviceStore: injected persist sink, no I/O in the
 * constructor (the orchestrator hydrates via `hydrate(loadMobileChatJournal())`).
 */

import { randomUUID } from 'node:crypto';
import type { ChatRecordInput } from './mobile-envelope.js';

/** One journaled message: its place in the global sequence, and the record. */
export interface ChatJournalEntry {
  seq: number;
  record: ChatRecordInput;
}

/**
 * The persisted form. `nextSeq` is saved so a seq is never reused after a restart.
 * `epoch` names this numbering: a journal recreated from nothing (a wiped config
 * dir, an unreadable file) numbers from 1 again under a new epoch, which is how
 * a phone whose cursor is far ahead learns to reset instead of dropping every
 * new record as a duplicate. Absent in files saved before epochs existed.
 */
export interface ChatJournalState {
  epoch?: string;
  nextSeq: number;
  entries: ChatJournalEntry[];
}

export interface MobileChatJournalOptions {
  /** Called on every mutation. Purge callers can observe a false result. */
  persist?: (state: ChatJournalState) => void | boolean;
  /** Called once per appended entry — the desktop operator chat's live feed. */
  onAppend?: (entry: ChatJournalEntry) => void;
  /** Oldest-dropped safety ceiling. See the class comment for why it exists. */
  maxEntries?: number;
}

export const DEFAULT_CHAT_JOURNAL_MAX_ENTRIES = 100_000;

export class MobileChatJournal {
  private entries: ChatJournalEntry[] = [];
  private nextSeq = 0;
  private currentEpoch: string = randomUUID();
  private readonly persist: ((state: ChatJournalState) => void | boolean) | undefined;
  private readonly onAppend: ((entry: ChatJournalEntry) => void) | undefined;
  private readonly maxEntries: number;

  constructor(options: MobileChatJournalOptions = {}) {
    this.persist = options.persist;
    this.onAppend = options.onAppend;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_CHAT_JOURNAL_MAX_ENTRIES);
  }

  /**
   * Adopt a saved state. Never throws: a corrupt file reads as "no history",
   * which costs a phone some duplicate-free gaps it will refetch — never a
   * crash at startup.
   */
  hydrate(saved: unknown): void {
    if (!saved || typeof saved !== 'object') return;
    const state = saved as Partial<ChatJournalState>;
    if (typeof state.nextSeq !== 'number' || !Array.isArray(state.entries)) return;
    this.nextSeq = state.nextSeq;
    // A file from before epochs keeps its numbering; it is given an epoch now,
    // saved at once so every later answer names the same one.
    const hasEpoch = typeof state.epoch === 'string' && state.epoch.length > 0;
    if (hasEpoch) this.currentEpoch = state.epoch as string;
    this.entries = state.entries.filter(entry =>
      entry
      && typeof entry === 'object'
      && typeof entry.seq === 'number'
      && !!entry.record
      && typeof entry.record.at === 'number');
    if (!hasEpoch) this.save();
  }

  /** The numbering this journal's seqs belong to; see ChatJournalState. */
  get epoch(): string {
    return this.currentEpoch;
  }

  /**
   * Append one fanned-out message and return its entry. Delivery plays no part:
   * the journal exists precisely for the phones that did NOT take it live.
   */
  append(record: ChatRecordInput): ChatJournalEntry {
    this.nextSeq += 1;
    const entry = { seq: this.nextSeq, record };
    this.entries.push(entry);
    this.prune();
    this.save();
    this.onAppend?.(entry);
    return entry;
  }

  /** Remove one entry by seq (a user deleting a chat bubble). Returns it, or null when absent. */
  remove(seq: number): ChatJournalEntry | null {
    const index = this.entries.findIndex(entry => entry.seq === seq);
    if (index < 0) return null;
    const [removed] = this.entries.splice(index, 1);
    this.save();
    return removed;
  }

  /** A phone's own message, located by the originId it was journaled with. */
  findByOriginId(sessionId: string, originId: string): ChatJournalEntry | null {
    return this.entries.find(entry => entry.record.sessionId === sessionId && entry.record.originId === originId) ?? null;
  }

  /** Every entry after `seq`, oldest first. The whole journal for a cursor of 0. */
  since(seq: number): ChatJournalEntry[] {
    return this.entries.filter(entry => entry.seq > seq);
  }

  /** One session's conversation (messages both ways plus notices), oldest first. */
  sessionEntries(sessionId: string): ChatJournalEntry[] {
    return this.entries.filter(entry => entry.record.sessionId === sessionId);
  }

  /**
   * The session's own newest plain message — what it last said, not what was
   * said to it (user turns carry an originId) and not an artifact notice.
   */
  lastSessionMessage(sessionId: string): string | null {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const { record } = this.entries[index];
      if (record.sessionId === sessionId && record.originId === undefined && record.kind === undefined) return record.text;
    }
    return null;
  }

  /** The newest seq handed out — the cursor a fully caught-up phone reports. */
  latestSeq(): number {
    return this.nextSeq;
  }

  /**
   * A session left for good (recycle-bin purge, or a close that never went to
   * the bin): its conversation is not coming back either, so the entries go
   * now. Returns how many were dropped. With `reportFailure` a failed save
   * throws and drops nothing, so a later try still finds what to remove.
   */
  pruneSession(sessionId: string, reportFailure = false): number {
    const kept = this.entries.filter(entry => entry.record.sessionId !== sessionId);
    const dropped = this.entries.length - kept.length;
    if (dropped === 0) return 0;
    const saved = this.persist?.({ epoch: this.currentEpoch, nextSeq: this.nextSeq, entries: kept });
    if (reportFailure && saved === false) throw new Error('Failed to persist the pruned mobile chat journal');
    this.entries = kept;
    return dropped;
  }

  /**
   * Enforce the cap. Runs on load and on every append — both are rare enough
   * that sweeping the whole list is cheap.
   */
  private prune(): void {
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
  }

  private save(): void {
    if (!this.persist) return;
    this.persist({ epoch: this.currentEpoch, nextSeq: this.nextSeq, entries: this.entries });
  }
}
