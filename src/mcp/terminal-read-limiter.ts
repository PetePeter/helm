/**
 * One terminal read per caller per target per window. Busy polling a terminal
 * re-sends the caller's whole conversation on every call; a reply arrives as a
 * message anyway, so a session never needs to look more often than this.
 * Only AI callers are limited: the user's own UI (no caller id) and paired phones (mobile: ids) are not.
 */
import { isMobileSessionId } from '../mobile/mobile-identity.js';

export const TERMINAL_READ_WINDOW_MS = 5 * 60_000;

export class TerminalReadLimiter {
  private readonly lastRead = new Map<string, number>();

  constructor(
    private readonly windowMs = TERMINAL_READ_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throw with the wait left when the caller read this target inside the window. Records nothing. */
  check(callerSessionId: string | undefined, targetSessionId: string): void {
    if (!this.limited(callerSessionId)) return;
    const now = this.now();
    this.prune(now);
    const last = this.lastRead.get(this.key(callerSessionId!, targetSessionId));
    if (last !== undefined) {
      const retryInSeconds = Math.ceil((last + this.windowMs - now) / 1000);
      throw new Error(
        `Terminal read refused: you read this session's terminal less than ${Math.round(this.windowMs / 60_000)} minutes ago. `
        + `Busy polling is discouraged — it re-sends your whole context every call. Retry in ${retryInSeconds} seconds, `
        + 'or better: end your turn, the session will message you when it is done. To ask it something, use session_send_text.',
      );
    }
  }

  /** Record a read that succeeded; a failed read must not use up the window. */
  record(callerSessionId: string | undefined, targetSessionId: string): void {
    if (this.limited(callerSessionId)) this.lastRead.set(this.key(callerSessionId!, targetSessionId), this.now());
  }

  /** check + record, for callers with nothing that can fail in between. */
  take(callerSessionId: string | undefined, targetSessionId: string): void {
    this.check(callerSessionId, targetSessionId);
    this.record(callerSessionId, targetSessionId);
  }

  /** The user is never limited: the desktop UI has no caller id, a paired phone a mobile: proxy id. */
  private limited(callerSessionId: string | undefined): boolean {
    return !!callerSessionId && !isMobileSessionId(callerSessionId);
  }

  private key(caller: string, target: string): string {
    return `${caller}\u0000${target}`;
  }

  /** True while a session is younger than the window: startup prompts need read → answer → reread. */
  isStartup(createdAt: number | undefined): boolean {
    return createdAt !== undefined && this.now() - createdAt < this.windowMs;
  }

  private prune(now: number): void {
    for (const [key, at] of this.lastRead) {
      if (now - at >= this.windowMs) this.lastRead.delete(key);
    }
  }
}
