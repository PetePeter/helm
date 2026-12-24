/**
 * MobileAlertNotifier — the reason BLE was chosen over everything else.
 *
 * A session changing state on the desktop buzzes the phone in your pocket with
 * no cloud, no APNs or Firebase in the path: the alert goes out
 * over the already-open GATT link, and the phone's foreground service turns it
 * into a lock-screen row.
 *
 * ```mermaid
 * graph LR
 *     SM[SessionManager<br/>session:updated] --> MAN[MobileAlertNotifier]
 *     NM[NotificationManager<br/>notify_user / flash_attention] --> MAN
 *     MAN -->|chat record with a kind| MCB[MobileChatBridge]
 *     MCB -->|BLE| PH[Phone]
 * ```
 *
 * Three things it deliberately does NOT do:
 *
 * NO DUPLICATION WINDOW. The phone keys its notification on the session id, so
 * ten alerts from one session replace into one row without desktop-side state.
 *
 * NO PREFERENCES. Per-transport notification preferences are a separate
 * product decision; this notifier only carries the event it receives.
 *
 * NO RETRY. An alert not carried by the link is dropped. It was only true when
 * it happened, and a queue would deliver "needs input" about something finished
 * an hour ago.
 *
 * It owns ONE piece of state, and only because nothing else does: the last state
 * each session was seen in. `session:updated` carries the new value and not the
 * old one, and a transition is the event — a level is not.
 */

import { logger } from '../utils/logger.js';
import { alertKindForTransition, alertText } from '../session/session-alert.js';
import type { SessionAlertKind } from '../session/session-alert.js';
import type { ProfileRuntime } from '../session/profile-runtime.js';
import type { ActivityLevel } from '../types/session.js';
import { ProfileBindings } from './profile-bindings.js';

type AlertRuntime = Pick<ProfileRuntime, 'userProfileId' | 'sessionManager'>;

/** The slice of MobileChatBridge this drives. Narrow by design: no gate, no BLE. */
export interface MobileAlertSink {
  sendAlert(sessionId: string, kind: SessionAlertKind, text: string): boolean;
}

/** What `session:updated` gives us, reduced to the two fields that matter. */
export interface ObservedSession {
  id: string;
  activityLevel?: ActivityLevel;
}

/** The body for a flash, which carries no text of its own by design. */
export const FLASH_ALERT_TEXT = 'Needs your attention';

const RECENT_CHAT_STATUS_SUPPRESSION_MS = 5_000;

export class MobileAlertNotifier extends ProfileBindings<AlertRuntime> {
  private readonly lastState = new Map<string, ActivityLevel>();
  private readonly recentChatMessagesAt = new Map<string, number>();

  constructor(
    private readonly sink: MobileAlertSink,
    private readonly now: () => number = Date.now,
  ) { super(); }

  /** Observe the state transitions and removals of one profile's sessions. */
  protected bind({ sessionManager }: AlertRuntime): () => void {
    const observe = (session: ObservedSession) => this.observe(session);
    const forget = (event: { sessionId: string }) => this.forget(event.sessionId);
    sessionManager.on('session:updated', observe);
    sessionManager.on('session:removed', forget);
    return () => {
      sessionManager.off('session:updated', observe);
      sessionManager.off('session:removed', forget);
    };
  }

  /**
   * One `session:updated`. Pushes only when the session's activity leaves
   * 'active' (its turn ended).
   */
  observe(session: ObservedSession): void {
    const previous = this.lastState.get(session.id);
    const next = session.activityLevel;
    if (next) this.lastState.set(session.id, next);
    else this.lastState.delete(session.id);

    const kind = alertKindForTransition(previous, next);
    if (!kind) return;
    if (kind === 'completion' && this.hasRecentChatMessage(session.id)) return;
    this.push(session.id, kind, alertText(kind));
  }

  /** Record a chat row carried to the phone so a near-simultaneous status is redundant. */
  recordChatMessage(sessionId: string): void {
    this.recentChatMessagesAt.set(sessionId, this.now());
  }

  /** A gone session must not leave a state behind for a reused id to transition from. */
  forget(sessionId: string): void {
    this.lastState.delete(sessionId);
    this.recentChatMessagesAt.delete(sessionId);
  }

  /**
   * `notify_user`. The agent's own words are the body; the phone titles the row
   * with the session name, so the title it passed would only repeat what the
   * user can already see.
   */
  notified(sessionId: string, _title: string, content: string): void {
    this.push(sessionId, 'attention', content);
  }

  /** `flash_attention`. No text of its own — it IS the "needs you" event. */
  flashed(sessionId: string): void {
    this.push(sessionId, 'attention', FLASH_ALERT_TEXT);
  }

  /** Nothing here throws into a caller: an alert never breaks what triggered it. */
  private push(sessionId: string, kind: SessionAlertKind, text: string): void {
    try {
      this.sink.sendAlert(sessionId, kind, text);
    } catch (error) {
      logger.warn(`[MobileAlert] Could not push a ${kind} alert: ${error}`);
    }
  }

  private hasRecentChatMessage(sessionId: string): boolean {
    const sentAt = this.recentChatMessagesAt.get(sessionId);
    if (sentAt === undefined) return false;
    const elapsed = this.now() - sentAt;
    if (elapsed < 0 || elapsed > RECENT_CHAT_STATUS_SUPPRESSION_MS) {
      this.recentChatMessagesAt.delete(sessionId);
      return false;
    }
    return true;
  }
}
