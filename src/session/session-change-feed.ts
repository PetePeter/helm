/**
 * SessionChangeFeed — "what changed since I last looked", for surfaces that
 * mirror the session list from far away (the phone).
 *
 * WHY: the phone used to re-fetch the WHOLE list every two seconds to notice
 * that one dot had turned green. This is the CouchDB `_changes` idea instead:
 * every change takes the next number in ONE sequence, each session remembers
 * the number it last changed at, and a caller holding number N asks only for
 * what moved after N.
 *
 * WHY IN MEMORY, unlike the chat journal it resembles: chat is HISTORY and a
 * lost entry is a lost message; sessions are STATE and the list itself is
 * always there to be read again. So nothing is persisted. A restart starts a
 * new `epoch`, and a cursor from another epoch is answered with "take
 * everything" — the one full fetch a restart costs.
 *
 * It records THAT a session changed, never what: the reader builds the rows,
 * so there is exactly one place that knows what a session row looks like.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { HuddleRecord } from '../types/factory.js';
import type { ScheduledTask } from '../types/scheduled-task.js';
import { scheduledSessionIds } from './scheduled-task-indicator.js';

/** Where a reader has got to. Meaningless outside the epoch that issued it. */
export interface SessionFeedCursor {
  epoch: string;
  seq: number;
}

export type SessionFeedDelta =
  /** The cursor cannot be honoured: the reader must replace everything it holds. */
  | { full: true }
  | { full: false; changed: string[]; removed: string[] };

/** The slice of SessionManager the feed listens to. */
export interface SessionFeedSource {
  on(event: 'session:added' | 'session:updated', handler: (event: { id: string }) => void): unknown;
  on(event: 'session:removed', handler: (event: { sessionId: string }) => void): unknown;
  off?(event: 'session:added' | 'session:updated', handler: (event: { id: string }) => void): unknown;
  off?(event: 'session:removed', handler: (event: { sessionId: string }) => void): unknown;
}

/** The todo manager slice whose mutations change one session row. */
export interface SessionTodoFeedSource {
  on(event: 'todos:changed', handler: (event: { sessionId: string }) => void): unknown;
  off?(event: 'todos:changed', handler: (event: { sessionId: string }) => void): unknown;
}

/** The scheduler slice whose task changes flip a row's scheduled clock. */
export interface SessionSchedulerFeedSource {
  on(event: 'task:changed' | 'task:deleted', handler: () => void): unknown;
  off?(event: 'task:changed' | 'task:deleted', handler: () => void): unknown;
  listTasks(): readonly ScheduledTask[];
}

/** What can start, end or change a huddle: the plans, and the sessions on them. */
export interface SessionHuddleFeedSource {
  on?(event: string, handler: () => void): unknown;
  off?(event: string, handler: () => void): unknown;
}

const HUDDLE_EVENTS = ['plan:changed', 'session:added', 'session:updated', 'session:removed'] as const;

export interface SessionChangeFeedOptions {
  /** Identifies this process's sequence. Injected so tests can name it. */
  epoch?: string;
  /** How many closed sessions are remembered before the oldest are forgotten. */
  maxTombstones?: number;
}

export const DEFAULT_SESSION_FEED_MAX_TOMBSTONES = 1_000;

export class SessionChangeFeed extends EventEmitter {
  readonly epoch: string;
  private currentSeq = 0;
  private readonly changedAt = new Map<string, number>();
  /** Insertion-ordered, so the oldest tombstone is always the first key. */
  private readonly removedAt = new Map<string, number>();
  private readonly maxTombstones: number;
  /**
   * The newest seq whose tombstone was forgotten. A cursor at or below it may
   * have missed a removal this feed can no longer name, so it gets everything.
   */
  private tombstoneFloor = 0;
  private readonly sources = new Map<SessionFeedSource, {
    added: (event: { id: string }) => void;
    updated: (event: { id: string }) => void;
    removed: (event: { sessionId: string }) => void;
  }>();
  private readonly todoSources = new Map<SessionTodoFeedSource, (event: { sessionId: string }) => void>();
  private readonly schedulerSources = new Map<SessionSchedulerFeedSource, () => void>();

  private detachHuddles: (() => void) | null = null;

  constructor(options: SessionChangeFeedOptions = {}) {
    super();
    this.epoch = options.epoch ?? randomUUID();
    this.maxTombstones = Math.max(1, options.maxTombstones ?? DEFAULT_SESSION_FEED_MAX_TOMBSTONES);
  }

  /** Follow a session manager. Every row it adds, updates or removes moves the feed. */
  attach(source: SessionFeedSource): void {
    this.detach(source);
    const handlers = {
      added: (event: { id: string }) => this.touch(event.id),
      updated: (event: { id: string }) => this.touch(event.id),
      removed: (event: { sessionId: string }) => this.remove(event.sessionId),
    };
    source.on('session:added', handlers.added);
    source.on('session:updated', handlers.updated);
    source.on('session:removed', handlers.removed);
    this.sources.set(source, handlers);
  }

  /** Stop following a source and release its session listeners. */
  detach(source: SessionFeedSource): void {
    const handlers = this.sources.get(source);
    if (!handlers) return;
    source.off?.('session:added', handlers.added);
    source.off?.('session:updated', handlers.updated);
    source.off?.('session:removed', handlers.removed);
    this.sources.delete(source);
  }

  /** Follow one profile's TodoManager, moving only the row whose todos changed. */
  attachTodos(source: SessionTodoFeedSource): void {
    this.detachTodos(source);
    const handler = (event: { sessionId: string }) => this.touch(event.sessionId);
    source.on('todos:changed', handler);
    this.todoSources.set(source, handler);
  }

  /** Stop following a todo manager and release its listener. */
  detachTodos(source: SessionTodoFeedSource): void {
    const handler = this.todoSources.get(source);
    if (!handler) return;
    source.off?.('todos:changed', handler);
    this.todoSources.delete(source);
  }

  /**
   * Follow a scheduler. A task event can move a row onto or off the scheduled
   * clock (including the session a retargeted or deleted task left), so the
   * feed diffs the scheduled set and moves only the rows whose flag flipped.
   */
  attachScheduler(source: SessionSchedulerFeedSource): void {
    this.detachScheduler(source);
    let scheduled = scheduledSessionIds(source.listTasks());
    const handler = () => {
      const next = scheduledSessionIds(source.listTasks());
      for (const id of scheduled) if (!next.has(id)) this.touch(id);
      for (const id of next) if (!scheduled.has(id)) this.touch(id);
      scheduled = next;
    };
    source.on('task:changed', handler);
    source.on('task:deleted', handler);
    this.schedulerSources.set(source, handler);
  }

  /** Stop following a scheduler and release its listeners. */
  detachScheduler(source: SessionSchedulerFeedSource): void {
    const handler = this.schedulerSources.get(source);
    if (!handler) return;
    source.off?.('task:changed', handler);
    source.off?.('task:deleted', handler);
    this.schedulerSources.delete(source);
  }

  /**
   * Follow the huddles. Every worker's row carries the whole record, so one that joins, leaves or
   * takes over the lead moves the rows of all the others too.
   */
  attachHuddles(sources: readonly SessionHuddleFeedSource[], list: () => readonly HuddleRecord[]): void {
    this.detachHuddles?.();
    const byPlan = () => new Map(list().map(huddle => [huddle.planId, { ids: huddle.sessionIds, key: JSON.stringify(huddle) }]));
    // Empty at first: the profile's sessions may not be loaded yet, and moving a row too often costs nothing.
    let held: ReturnType<typeof byPlan> = new Map();
    const handler = () => {
      const next = byPlan();
      const before = held;
      held = next;
      for (const planId of new Set([...before.keys(), ...next.keys()])) {
        const was = before.get(planId);
        const is = next.get(planId);
        if (was?.key === is?.key) continue;
        // A worker that closed is a removal; touching it would bring its row back.
        for (const id of new Set([...was?.ids ?? [], ...is?.ids ?? []])) if (!this.removedAt.has(id)) this.touch(id);
      }
    };
    for (const source of sources) for (const event of HUDDLE_EVENTS) source.on?.(event, handler);
    this.detachHuddles = () => {
      for (const source of sources) for (const event of HUDDLE_EVENTS) source.off?.(event, handler);
      this.detachHuddles = null;
    };
  }

  /** Release every source and listener when the owning runtime is disposed. */
  dispose(): void {
    for (const source of this.sources.keys()) this.detach(source);
    for (const source of this.todoSources.keys()) this.detachTodos(source);
    for (const source of this.schedulerSources.keys()) this.detachScheduler(source);
    this.detachHuddles?.();
    this.removeAllListeners();
    this.changedAt.clear();
    this.removedAt.clear();
    this.currentSeq = 0;
    this.tombstoneFloor = 0;
  }

  /** The newest number handed out — the cursor a fully caught-up reader holds. */
  get seq(): number {
    return this.currentSeq;
  }

  /** A session appeared or changed. */
  touch(sessionId: string): void {
    // A session that comes back (recycle-bin restore keeps its id) is no
    // longer removed; leaving the tombstone would report it as both.
    this.removedAt.delete(sessionId);
    this.changedAt.set(sessionId, this.advance());
  }

  /** A session is gone. */
  remove(sessionId: string): void {
    this.changedAt.delete(sessionId);
    this.removedAt.delete(sessionId);
    this.removedAt.set(sessionId, this.advance());
    while (this.removedAt.size > this.maxTombstones) {
      const [oldestId, oldestSeq] = this.removedAt.entries().next().value!;
      this.removedAt.delete(oldestId);
      this.tombstoneFloor = oldestSeq;
    }
  }

  /**
   * Everything that moved after `cursor`. No cursor, another epoch's cursor, a
   * cursor from the future, or one older than a forgotten removal all get the
   * same answer — take everything — because guessing at a gap is how a list
   * ends up showing a session that closed hours ago.
   */
  since(cursor: SessionFeedCursor | null): SessionFeedDelta {
    if (!cursor || cursor.epoch !== this.epoch) return { full: true };
    if (cursor.seq > this.currentSeq || cursor.seq < this.tombstoneFloor) return { full: true };
    return {
      full: false,
      changed: idsAfter(this.changedAt, cursor.seq),
      removed: idsAfter(this.removedAt, cursor.seq),
    };
  }

  private advance(): number {
    this.currentSeq += 1;
    this.emit('moved', this.currentSeq);
    return this.currentSeq;
  }
}

/**
 * Read a cursor out of untrusted call arguments. The phone's encoder types
 * every param as a string, so a seq arrives as a number OR its string form.
 * Anything unreadable is NO cursor — which is answered with everything, never
 * with an error: a list that fails to load is worse than one fetched whole.
 */
export function parseSessionFeedCursor(epoch: unknown, seq: unknown): SessionFeedCursor | null {
  if (typeof epoch !== 'string' || epoch === '') return null;
  const value = typeof seq === 'string' && seq.trim() !== '' ? Number(seq) : seq;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return { epoch, seq: value };
}

function idsAfter(seqById: Map<string, number>, seq: number): string[] {
  const ids: string[] = [];
  for (const [id, at] of seqById) if (at > seq) ids.push(id);
  return ids;
}
