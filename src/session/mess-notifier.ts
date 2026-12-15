import type { MessManager } from './mess-manager.js';
import type { MessEntry } from '../types/mess.js';
import type { SessionManager } from './manager.js';
import type { StateDetector, ActivityChange } from './state-detector.js';
import type { ActivityLevel } from '../types/session.js';
import { logger } from '../utils/logger.js';

export interface SystemReminderDelivery {
  sendSystemReminder(sessionId: string, text: string, options?: { onVerification?: (verified: boolean) => void }): Promise<void>;
}

/** How long a session must stay stopped before it is reminded of unread Mess. */
export const MESS_STOP_DELAY_MS = 60_000;

/**
 * Not working right now. `idle` alone is 5 minutes of quiet, so waiting for it
 * would leave a post unannounced for minutes (or forever on a session that keeps
 * working); `inactive` is 10 seconds of quiet — still not proof the CLI is at a
 * prompt (IDLE IS NOT READINESS), but the same best-effort bet made far sooner.
 */
function isReceptive(level: ActivityLevel | undefined): boolean {
  return level === 'idle' || level === 'inactive';
}

export interface MessNotifierOptions {
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

/**
 * Best-effort reminder coordinator for project Mess. A session is reminded of
 * unread Mess in exactly two situations, and each reminds at most once:
 *
 * - it STOPPED (went from working to not working) and stayed stopped for
 *   MESS_STOP_DELAY_MS, with unread Mess waiting;
 * - a NEW entry that affects it was recorded while it was not working.
 *
 * A stop reminder also needs a new entry since the last poke (`unannounced`):
 * a poke is itself a prompt, so the turn it starts ends in stops of its own, and
 * a session that ignores its mail would otherwise be re-poked after every turn.
 * Nothing else pokes: not the prompt-cache timer, not a cooldown, not a retry.
 * A frozen session is never poked; a reminder that came due while it was frozen
 * is delivered once on thaw. The only other line is the one-time join note,
 * held until the newcomer is not working.
 */
export class MessNotifier {
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  /** The pending "still stopped after a minute" check, one per stopped session. */
  private readonly stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last level reported per session — a stop is `active` → not active. */
  private readonly lastLevel = new Map<string, ActivityLevel>();
  /** Sessions with an entry (or, after a restart, mail) no poke has announced yet. */
  private readonly unannounced = new Set<string>();
  /** Sessions that got a new entry while a poke was still being written. */
  private readonly lateEntry = new Set<string>();
  /** Reminders that came due while the session was frozen: delivered once on thaw. */
  private readonly deferredByFreeze = new Set<string>();
  /** One-time join lines, pending until the session is receptive enough to take one. */
  private readonly pendingJoin = new Map<string, string>();
  private readonly inFlight = new Set<string>();
  private disposed = false;

  private readonly onActivityChange = (event: ActivityChange): void => {
    const { sessionId, level } = event;
    // An event after removal must not resurrect per-session state.
    if (!this.sessionManager.getSession(sessionId)) return;
    const previous = this.lastLevel.get(sessionId);
    this.lastLevel.set(sessionId, level);

    if (level === 'active') {
      // Working again: whatever stop was pending is void; its next stop starts afresh.
      this.cancelStopTimer(sessionId);
      return;
    }

    if (this.pendingJoin.has(sessionId)) void this.deliver(sessionId);
    // `inactive` → `idle` is the same stop getting quieter. A first sighting of a
    // session that is already quiet (this notifier is new: a restart, a profile
    // switch) is a stop too — it may be holding mail nobody told it about.
    if (previous === 'active') this.armStopTimer(sessionId);
    else if (previous === undefined) this.observeQuiet(sessionId);
  };

  private readonly onMessAppended = (entry: MessEntry): void => {
    for (const session of this.sessionManager.getAllSessions()) {
      if (entry.projectId !== this.messManager.getProjectIdForSession(session.id)) continue;
      if (entry.toSessionId !== undefined && entry.toSessionId !== session.id) continue;
      if (entry.fromSessionId === session.id) continue;
      this.unannounced.add(session.id);
      // Working: its stop reminds it of this entry.
      if (!isReceptive(session.activityLevel)) continue;
      // Mid-write, deliver() is refused; once the write settles a stop timer
      // announces the entry (see deliver).
      if (this.inFlight.has(session.id)) this.lateEntry.add(session.id);
      else void this.deliver(session.id);
    }
  };

  private readonly onSessionRemoved = (event: { sessionId: string }): void => {
    this.clearSession(event.sessionId);
  };

  /** Thawed: a reminder that came due while frozen is delivered now, once. */
  private readonly onSessionUpdated = (session: { id: string; frozen?: boolean }): void => {
    if (!session.frozen && this.deferredByFreeze.delete(session.id)) void this.deliver(session.id);
  };

  /**
   * A new member starts at the head, so no unread mail will ever reveal that the
   * project has a history. One line on join is the only chance it gets.
   */
  private readonly onSessionAdded = (event: { id: string }): void => {
    // Pins the join baseline now, so mail posted between a session appearing
    // and its first poll counts as unread rather than falling behind the head.
    const context = this.messManager.joinContextFor(event.id);
    if (context) {
      const plural = context.prior === 1 ? 'message' : 'messages';
      this.pendingJoin.set(
        event.id,
        `[HELM_MESS] joining — ${context.prior} earlier ${plural}, optional — call mess_check`,
      );
      void this.deliver(event.id);
    }
    this.observe(event.id);
  };

  constructor(
    private readonly messManager: MessManager,
    private readonly sessionManager: SessionManager,
    private readonly stateDetector: StateDetector,
    private readonly delivery: SystemReminderDelivery,
    private readonly isSessionRunning: (sessionId: string) => boolean,
    /**
     * Whether this session's CLI type accepts a poke at all.
     *
     * A reminder is prose written into stdin. For an LLM that is a nudge; for a
     * plain shell it is a stray command, so the CLI type owns an opt-out and
     * this is how the notifier reads it without taking a config dependency.
     * Defaults to allowing every session — silence is opted into, never assumed.
     */
    private readonly remindersAllowed: (sessionId: string) => boolean = () => true,
    options: MessNotifierOptions = {},
  ) {
    this.setTimer = options.setTimeout ?? setTimeout;
    this.clearTimer = options.clearTimeout ?? clearTimeout;
    this.stateDetector.on('activity-change', this.onActivityChange);
    this.messManager.on('mess:appended', this.onMessAppended);
    this.sessionManager.on('session:removed', this.onSessionRemoved);
    this.sessionManager.on('session:added', this.onSessionAdded);
    this.sessionManager.on('session:updated', this.onSessionUpdated);
    for (const session of this.sessionManager.getAllSessions()) this.observe(session.id);
  }

  /** Stop subscriptions and cancel every pending stop check. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stateDetector.off('activity-change', this.onActivityChange);
    this.messManager.off('mess:appended', this.onMessAppended);
    this.sessionManager.off('session:removed', this.onSessionRemoved);
    this.sessionManager.off('session:added', this.onSessionAdded);
    this.sessionManager.off('session:updated', this.onSessionUpdated);
    for (const timer of this.stopTimers.values()) this.clearTimer(timer);
    this.stopTimers.clear();
    this.lastLevel.clear();
    this.unannounced.clear();
    this.lateEntry.clear();
    this.deferredByFreeze.clear();
    this.pendingJoin.clear();
    this.inFlight.clear();
  }

  /** First sight of a session already in the manager: its current level is where we start from. */
  private observe(sessionId: string): void {
    const level = this.sessionManager.getSession(sessionId)?.activityLevel;
    if (level === undefined || this.lastLevel.has(sessionId)) return;
    this.lastLevel.set(sessionId, level);
    if (isReceptive(level)) this.observeQuiet(sessionId);
  }

  /** Quiet when first seen: any unread mail counts as unannounced, and this is its stop. */
  private observeQuiet(sessionId: string): void {
    this.unannounced.add(sessionId);
    this.armStopTimer(sessionId);
  }

  private armStopTimer(sessionId: string): void {
    this.cancelStopTimer(sessionId);
    this.stopTimers.set(sessionId, this.setTimer(() => {
      this.stopTimers.delete(sessionId);
      void this.deliver(sessionId);
    }, MESS_STOP_DELAY_MS));
  }

  private cancelStopTimer(sessionId: string): void {
    const timer = this.stopTimers.get(sessionId);
    if (!timer) return;
    this.clearTimer(timer);
    this.stopTimers.delete(sessionId);
  }

  /**
   * One attempt to tell a session about its mail: the join line if one is
   * pending, else the unread count — and only when an entry has arrived since
   * the last poke. Every path into a poke funnels through here, so one set of
   * gates covers stops, new entries, thaws and the join line, and a failed or
   * unverified write is simply dropped: the next stop or entry is the next
   * chance, never a retry timer.
   */
  private async deliver(sessionId: string): Promise<void> {
    if (this.disposed || this.inFlight.has(sessionId)) return;
    const session = this.sessionManager.getSession(sessionId);
    if (!session || !isReceptive(session.activityLevel)) return;
    const owed = this.unannounced.has(sessionId) || this.pendingJoin.has(sessionId);
    if (session.frozen) {
      if (owed) this.deferredByFreeze.add(sessionId);
      return;
    }
    if (!owed) return;
    if (!this.isSessionRunning(sessionId)) return;
    if (!this.remindersAllowed(sessionId)) return;

    let unread: number;
    try {
      unread = this.messManager.unreadCount(sessionId);
    } catch (error) {
      logger.warn(`[MessNotifier] Could not inspect unread Mess for ${sessionId}: ${error}`);
      return;
    }
    if (unread <= 0) this.unannounced.delete(sessionId);
    const joinLine = this.pendingJoin.get(sessionId);
    if (joinLine === undefined && unread <= 0) return;

    // The poke tells the session about everything unread, so a stop reminder
    // still waiting for its minute would only repeat it. Entries that land while
    // the write is settling re-set the flag and are announced after it.
    this.cancelStopTimer(sessionId);
    this.lateEntry.delete(sessionId);
    const wasOwed = this.unannounced.delete(sessionId);
    this.inFlight.add(sessionId);
    try {
      await this.delivery.sendSystemReminder(sessionId, joinLine ?? `[HELM_MESS] ${unread} new — call mess_check`, {
        onVerification: verified => {
          if (!verified) logger.warn(`[MessNotifier] Reminder to ${sessionId} was not confirmed delivered`);
        },
      });
      this.pendingJoin.delete(sessionId);
    } catch (error) {
      // Nothing was announced: the mail stays owed for the next stop or entry.
      if (wasOwed) this.unannounced.add(sessionId);
      logger.warn(`[MessNotifier] System reminder failed for ${sessionId}: ${error}`);
    } finally {
      this.inFlight.delete(sessionId);
      const late = this.lateEntry.delete(sessionId);
      const current = this.disposed ? undefined : this.sessionManager.getSession(sessionId);
      if (late && current && isReceptive(current.activityLevel) && !current.frozen) this.armStopTimer(sessionId);
    }
  }

  private clearSession(sessionId: string): void {
    this.cancelStopTimer(sessionId);
    this.lastLevel.delete(sessionId);
    this.unannounced.delete(sessionId);
    this.lateEntry.delete(sessionId);
    this.deferredByFreeze.delete(sessionId);
    this.pendingJoin.delete(sessionId);
    this.inFlight.delete(sessionId);
  }
}
