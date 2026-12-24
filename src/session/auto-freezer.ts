import type { SessionManager } from './manager.js';
import { expireAfterMs, promptStaleness, type StalenessThresholds } from './prompt-staleness.js';
import { logger } from '../utils/logger.js';

const TICK_MS = 30_000;

/**
 * Freezes a session once its last prompt is older than its CLI type's cache
 * timer (never when the timer is Off). Past that point the next prompt re-reads the whole context at full
 * price, so the session stays shut until the user (or another session, via
 * MCP) deliberately thaws it.
 *
 * The operator is exempt: it answers phone calls and must never be shut. So is
 * a session with keep-warm on — the user asked for it to stay open. So is a
 * factory member: frozen refuses all stdin, so a worker's "done" would never
 * reach its SM and the factory would stall mid-run. A factory helper is closed
 * instead (factory-helper-close.ts), and a frozen one would never be.
 */
export class AutoFreezer {
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Factory members already logged as exempt, so the 30 s tick doesn't repeat it. */
  private readonly exemptLogged = new Set<string>();

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly thresholds: (cliType: string) => StalenessThresholds | null | undefined,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (!this.timer) this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(): void {
    const now = this.now();
    for (const session of this.sessionManager.getAllSessions()) {
      if (session.frozen || session.role === 'operator' || session.helperForFactoryId) continue;
      // The user asked for this session to stay warm: never shut it while that holds.
      if (session.keepWarm) continue;
      const thresholds = this.thresholds(session.cliType);
      if (promptStaleness(session.lastPromptAt, now, thresholds) !== 'expired') {
        this.exemptLogged.delete(session.id);
        continue;
      }
      if (session.factoryId) {
        if (!this.exemptLogged.has(session.id)) {
          this.exemptLogged.add(session.id);
          logger.debug(`[AutoFreezer] Not freezing ${session.name} (${session.id}) — factory member`
            + ` of ${session.factoryId}; cache timer expired but a frozen member would stall the factory`);
        }
        continue;
      }
      logger.info(`[AutoFreezer] Freezing ${session.name} (${session.id}) — prompt cache timer expired`
        + ` (age ${Math.round((now - session.lastPromptAt!) / 1000)}s, timer ${expireAfterMs(thresholds) / 1000}s,`
        + ` activity ${session.activityLevel ?? 'unknown'}, hooked ${session.hooked ? 'yes' : 'no'})`);
      this.sessionManager.setSessionFrozen(session.id, true);
    }
  }
}
