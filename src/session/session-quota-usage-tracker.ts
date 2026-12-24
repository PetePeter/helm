import type { SessionInfo } from '../types/session.js';
import type { SessionQuotaUsageSnapshot } from './quota-usage.js';
import type { QuotaLedger } from './quota-ledger.js';
import type { QuotaHistoryPoint } from './quota-burn.js';
import { appendQuotaHistory, QUOTA_HISTORY_SPAN_MS } from './quota-burn.js';
import type { QuotaHistoryStore } from './quota-history-persistence.js';

/** setTimeout's ceiling; a longer wait just re-arms. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface SessionQuotaUsageStore {
  on(event: string | symbol, listener: (...args: any[]) => void): unknown;
  off(event: string | symbol, listener: (...args: any[]) => void): unknown;
  getSession(sessionId: string): SessionInfo | null;
  getAllSessions(): SessionInfo[];
  updateSession(sessionId: string, updates: Partial<SessionInfo>): void;
}

export interface SessionQuotaUsageTrackerOptions {
  sessionManager: SessionQuotaUsageStore;
  /** Holds the account readings; this tracker only routes them to session rows. */
  ledger: QuotaLedger;
  now?: () => number;
  /** Keeps the coarse history across restarts. */
  historyStore?: QuotaHistoryStore;
}

/**
 * Projects the ledger's account readings onto session rows: every session of an
 * account shows that account's last known reading, however old. The ledger
 * decides what is true and what is durable; a row never loses its quota to age
 * or to another session's empty report (the cause of the random dropouts), and
 * stale/reset state is derived from the clock where it is displayed.
 */
export class SessionQuotaUsageTracker {
  private readonly sessionManager: SessionQuotaUsageStore;
  private readonly ledger: QuotaLedger;
  private readonly now: () => number;
  /** Survives a stale gap so the graph does not restart on every quiet spell. */
  private readonly histories: Map<string, QuotaHistoryPoint[]>;
  private readonly historyStore?: QuotaHistoryStore;
  private resetTimer?: ReturnType<typeof setTimeout>;
  private started = false;

  private readonly onSessionAdded = (event: { id?: string }): void => {
    if (typeof event?.id !== 'string') return;
    const session = this.sessionManager.getSession(event.id);
    if (session) this.applyHeld(session);
  };

  private readonly onSessionRemoved = (event: { sessionId?: string }): void => {
    if (typeof event?.sessionId === 'string') this.ledger.forgetSession(event.sessionId);
  };

  constructor(options: SessionQuotaUsageTrackerOptions) {
    this.sessionManager = options.sessionManager;
    this.ledger = options.ledger;
    this.now = options.now ?? Date.now;
    this.historyStore = options.historyStore;
    const now = this.now();
    this.histories = new Map();
    for (const [scope, points] of this.historyStore?.load() ?? []) {
      const kept = points.filter(point => now - point.at <= QUOTA_HISTORY_SPAN_MS);
      if (kept.length) this.histories.set(scope, kept);
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.sessionManager.on('session:added', this.onSessionAdded);
    this.sessionManager.on('session:removed', this.onSessionRemoved);
    // Sessions restored from disk were added before this tracker existed and
    // their rows carry no quota; the ledger still holds the last known reading.
    for (const session of this.sessionManager.getAllSessions()) this.applyHeld(session);
    this.scheduleResetTouch();
  }

  /**
   * Report one source reading. null means this session has no complete
   * subscription data right now, which says nothing about the account: it
   * never clears what other sessions know. An older or already-reset reading
   * is likewise ignored by the ledger.
   */
  report(sessionId: string, snapshot: SessionQuotaUsageSnapshot | null): boolean {
    const session = this.sessionManager.getSession(sessionId);
    const scope = session ? this.ledger.scopeForSession(session) : null;
    if (!session || !scope) return false;

    if (snapshot && this.ledger.record(scope, snapshot, sessionId)) {
      const previous = this.histories.get(scope);
      // Stamped with when it was measured: a re-read of an old reading must not look like new data.
      const history = appendQuotaHistory(previous ?? [], snapshot, snapshot.measuredAtEpochMs);
      this.histories.set(scope, history);
      if (history.at(-1) !== previous?.at(-1)) this.historyStore?.save(this.histories);
      this.applyToScope(scope);
      this.scheduleResetTouch();
      return true;
    }
    // A session that has no reading of its own still shows the account's.
    if (session.quotaUsage == null) this.applyHeld(session);
    return true;
  }

  /** Clear one session after its launch environment stops representing a subscription. */
  clearSession(sessionId: string): boolean {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) return false;
    if (session.quotaUsage != null) this.sessionManager.updateSession(sessionId, { quotaUsage: null });
    return true;
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.sessionManager.off('session:added', this.onSessionAdded);
    this.sessionManager.off('session:removed', this.onSessionRemoved);
    if (this.resetTimer) clearTimeout(this.resetTimer);
    this.resetTimer = undefined;
    this.histories.clear();
  }

  /**
   * A window that resets changes what a row means without any new reading, and
   * the phone's change feed only re-sends rows that were touched. So when the
   * next held window is due to reset, touch the rows of each account with a
   * reset window: the raw reading is unchanged (unknown is derived), the row is
   * simply re-sent and rebuilt against the clock.
   */
  private scheduleResetTouch(): void {
    if (this.resetTimer) clearTimeout(this.resetTimer);
    this.resetTimer = undefined;
    if (!this.started) return;
    const now = this.now();
    let next = Infinity;
    for (const { reading } of this.ledger.accounts()) {
      for (const resetsAt of reading ? [reading.fiveHour?.resetsAtEpochMs ?? Infinity, reading.weekly.resetsAtEpochMs] : []) {
        if (resetsAt >= now) next = Math.min(next, resetsAt);
      }
    }
    if (next === Infinity) return;
    // +1 ms so the timer cannot land on the reset itself, where the window is still open.
    const delay = Math.min(next - now + 1, MAX_TIMER_DELAY_MS);
    this.resetTimer = setTimeout(() => {
      for (const account of this.ledger.accounts()) {
        if (account.reading && !account.reading.valid) this.applyToScope(account.scope);
      }
      this.scheduleResetTouch();
    }, delay);
    this.resetTimer.unref?.();
  }

  /** The ledger's reading for a scope with this tracker's history attached. */
  private held(scope: string): SessionQuotaUsageSnapshot | undefined {
    const snapshot = this.ledger.latest(scope);
    if (!snapshot) return undefined;
    const history = this.histories.get(scope);
    return history?.length ? { ...snapshot, history } : snapshot;
  }

  private applyHeld(session: SessionInfo): void {
    const scope = this.ledger.scopeForSession(session);
    const snapshot = scope ? this.held(scope) : undefined;
    if (snapshot) this.sessionManager.updateSession(session.id, { quotaUsage: snapshot });
  }

  private applyToScope(scope: string): void {
    const snapshot = this.held(scope);
    if (!snapshot) return;
    for (const session of this.sessionManager.getAllSessions()) {
      if (this.ledger.scopeForSession(session) === scope) this.sessionManager.updateSession(session.id, { quotaUsage: snapshot });
    }
  }
}
