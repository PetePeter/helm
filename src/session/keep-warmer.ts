import type { SessionManager } from './manager.js';
import type { SessionInfo } from '../types/session.js';
import { expireAfterMs, type StalenessThresholds } from './prompt-staleness.js';
import { buildKeepWarmPrompt } from './keep-warm-prompt.js';
import { keepWarmGroupOf } from './factory-keep-warm.js';
import { logger } from '../utils/logger.js';

const TICK_MS = 10_000;

/** Ping this long before the CLI's cache timer lapses (60 min → 59:50). */
export const KEEP_WARM_MARGIN_MS = 10_000;

/** When to ping: the CLI type's cache timer minus the margin. Never when the timer is Off. */
export function keepWarmAfterMs(t: StalenessThresholds | null | undefined): number {
  return expireAfterMs(t) - KEEP_WARM_MARGIN_MS;
}

/**
 * The keepWarm a switch-on/off writes — the one rule both the desktop toggle
 * and MCP use. On stays on until switched off. Hookless sessions are refused:
 * nothing would confirm a ping landed.
 */
export function keepWarmFor(session: Pick<SessionInfo, 'name' | 'hooked'>, on: boolean): true | undefined {
  if (!on) return undefined;
  if (!session.hooked) throw new Error(`Keep-warm needs CLI hooks; ${session.name} has none installed`);
  return true;
}

/** A ping whose submit no hook confirmed (it never reached the CLI) is resent this much later. */
export const KEEP_WARM_RETRY_MS = 60_000;

/** A factory manager goes to sleep after this many keep-warm pings in a row with nothing real between them. */
export const MANAGER_SLEEP_AFTER_PINGS = 3;

/** What putting a manager to sleep needs from the host: Esc, Helm's quick compact, the factory's name. */
export type ManagerSleepHooks = {
  escape(sessionId: string): void;
  quickCompact(sessionId: string, handover: string): Promise<void>;
  factoryName(factoryId: string): string | undefined;
  /** True from the quick compact call until its reload prompt has landed: no mark is taken meanwhile. */
  compactInFlight(sessionId: string): boolean;
};

/** The handover a sleeping manager reads after its quick compact (and again on waking, via its transcript). */
export function buildManagerSleepHandover(roleId: string, factoryName: string): string {
  return `You are the ${roleId} of factory "${factoryName}". You went to sleep after ${MANAGER_SLEEP_AFTER_PINGS} idle keep-warm pings`
    + ' (Helm quick-compacted you to stop paying for them). You are not frozen. When a message or work wakes you,'
    + ' first re-read your factory with factory_status, then carry on.';
}

/**
 * Per-manager sleep bookkeeping (runtime only). `mark` is the cache clock our own last action
 * (ping or compact) left behind; the clock moving past it is real input or work.
 * `actionAt` is set while that action's mark is not yet known.
 */
type SleepState = { idlePings: number; asleep: boolean; actionAt?: number; mark?: number };

/** The CLI-type settings the warmer reads. */
export type KeepWarmConfig = StalenessThresholds & { keepWarmPrompt?: string };

/**
 * Keeps a session's prompt cache warm on request: just before its CLI's cache
 * timer lapses (cacheExpireMinutes minus 10 s) it sends one tiny prompt, so the
 * next real prompt still hits the cheap cache. Each ping costs a short turn,
 * so it is opt-in per session and stays on until switched off.
 *
 * Hooked sessions only: their hooks restart the cache clock (lastPromptAt) on
 * every real cache touch, so a due clock means nothing touched it — whatever
 * the dot shows. The ping does not stamp the clock itself; its submit hook
 * does, and until one does the ping is resent every KEEP_WARM_RETRY_MS.
 * A frozen session takes no input at all.
 */
export class KeepWarmer {
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** When each session was last pinged — paces retries until a hook answers. */
  private readonly lastPingAt = new Map<string, number>();
  private readonly sleep = new Map<string, SleepState>();

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly send: (sessionId: string, text: string) => Promise<void>,
    private readonly cliConfig: (cliType: string) => KeepWarmConfig | null | undefined,
    options: {
      now?: () => number;
      managerSleep?: ManagerSleepHooks;
      /** A permission or choice prompt is on the session's screen: a ping or an Esc would answer it. */
      isPromptOpen?: (sessionId: string) => Promise<boolean>;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.managerSleep = options.managerSleep;
    this.isPromptOpen = options.isPromptOpen;
  }

  private readonly managerSleep: ManagerSleepHooks | undefined;
  private readonly isPromptOpen: ((sessionId: string) => Promise<boolean>) | undefined;
  /** Sessions skipped at the prompt they show now, so that it is logged once. */
  private readonly skippedAtPrompt = new WeakSet<SessionInfo>();

  /** Asleep right now (runtime only; tests and diagnostics). */
  isAsleep(sessionId: string): boolean {
    return this.sleep.get(sessionId)?.asleep === true;
  }

  start(): void {
    if (!this.timer) this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    const now = this.now();
    const sessions = this.sessionManager.getAllSessions();
    const live = new Set(sessions.map(s => s.id));
    for (const id of [...this.sleep.keys()]) if (!live.has(id)) this.sleep.delete(id);
    for (const session of sessions) {
      if (session.comfyUiTool || session.helperForFactoryId) continue;
      if (!session.keepWarm) { this.lastPingAt.delete(session.id); this.sleep.delete(session.id); continue; }
      // Green = a hook fired within the last few minutes: a tool or thinking is still running, so a
      // ping would only queue behind it. Green cannot stick (blue 10 min after the last hook).
      if (!session.hooked || session.frozen || session.activityLevel === 'active') continue;
      const state = this.sleepStateOf(session);
      if (state) {
        this.settle(session, state);
        if (state.asleep) continue;
      }
      const config = this.cliConfig(session.cliType);
      const anchor = session.lastPromptAt ?? session.createdAt ?? now;
      const since = now - anchor;
      const dueAfter = keepWarmAfterMs(config);
      if (since < dueAfter) continue;
      const pingedAt = this.lastPingAt.get(session.id);
      // A ping after the clock's last restart is still unanswered: wait out the retry gap.
      if (pingedAt !== undefined && pingedAt > anchor && now - pingedAt < KEEP_WARM_RETRY_MS) continue;
      // Before anything is counted or stamped: the first round after the prompt is gone takes its turn.
      if (await this.isPromptOpen?.(session.id)) {
        if (!this.skippedAtPrompt.has(session)) logger.info(`[KeepWarmer] Skipping ${session.name} (${session.id}): a prompt is open`);
        this.skippedAtPrompt.add(session);
        continue;
      }
      this.skippedAtPrompt.delete(session);
      const isRetry = pingedAt !== undefined && pingedAt > anchor;
      // The last ping must be answered (its mark known); a busy-after-Esc skip retries on the ping gap.
      if (state && state.actionAt === undefined && state.idlePings >= MANAGER_SLEEP_AFTER_PINGS) {
        await this.putToSleep(session, state, now);
        continue;
      }
      const retry = isRetry ? ' (retry: no submit hook yet)' : '';
      let count = '';
      if (state && !isRetry) {
        state.idlePings++;
        state.actionAt = now;
        state.mark = undefined;
        count = `, idle ping ${state.idlePings}/${MANAGER_SLEEP_AFTER_PINGS}`;
      }
      logger.info(`[KeepWarmer] Pinging ${session.name} (${session.id}) — age ${Math.round(since / 1000)}s, due at ${Math.round(dueAfter / 1000)}s${retry}${count}`);
      // Recorded before the send so a slow delivery cannot double-ping on the next tick.
      this.lastPingAt.set(session.id, now);
      // Not awaited: a session that holds its delivery back must not let the other caches lapse.
      void this.send(session.id, buildKeepWarmPrompt(config?.keepWarmPrompt, { manager: keepWarmGroupOf(session.factoryRoleId) === 'managers' }))
        .catch((error: unknown) => logger.warn(`[KeepWarmer] Ping to ${session.id} failed: ${error}`));
    }
  }

  /** Sleep bookkeeping for a factory manager (FM/SM) when the host supports it; null for everyone else. */
  private sleepStateOf(session: SessionInfo): SleepState | null {
    if (!this.managerSleep || !session.factoryId || keepWarmGroupOf(session.factoryRoleId) !== 'managers') return null;
    let state = this.sleep.get(session.id);
    if (!state) this.sleep.set(session.id, state = { idlePings: 0, asleep: false });
    return state;
  }

  /**
   * Called only while the session is not green, i.e. its last turn has settled. The first settled
   * clock after our own ping or compact is that action's mark; the clock moving past the mark is
   * real input (user, session or MCP prompt) or real work: reset the count and wake.
   */
  private settle(session: SessionInfo, state: SleepState): void {
    const clock = session.lastPromptAt;
    if (clock === undefined) return;
    if (state.actionAt !== undefined) {
      // The compact's /clear and its reload prompt each move the clock; only the settled clock after both is the mark.
      if (state.asleep && this.managerSleep!.compactInFlight(session.id)) return;
      if (clock > state.actionAt) { state.mark = clock; state.actionAt = undefined; }
      return;
    }
    if (state.mark === undefined || clock <= state.mark) return;
    const was = state.asleep ? 'asleep' : `${state.idlePings} idle ping(s)`;
    if (state.asleep) {
      logger.info(`[KeepWarmer] Waking ${session.name} (${session.id}): cache clock moved to ${new Date(clock).toISOString()} past its post-compact mark ${new Date(state.mark).toISOString()} (real input or work); keep-warm pings resume`);
    } else if (state.idlePings > 0) {
      logger.info(`[KeepWarmer] ${session.name} (${session.id}) idle count reset (was ${was}): cache clock moved to ${new Date(clock).toISOString()} past its last ping's mark (real input or work)`);
    }
    state.idlePings = 0;
    state.asleep = false;
    state.mark = undefined;
  }

  /** Esc, confirm idle, then Helm's quick compact with a handover. Busy or failed: stay awake, retry later. */
  private async putToSleep(session: SessionInfo, state: SleepState, now: number): Promise<void> {
    const hooks = this.managerSleep!;
    // Paces the retry like an unanswered ping, whatever happens below.
    this.lastPingAt.set(session.id, now);
    try {
      hooks.escape(session.id);
    } catch (error) {
      logger.warn(`[KeepWarmer] Esc to ${session.id} before sleep failed: ${error}`);
    }
    if (this.sessionManager.getSession(session.id)?.activityLevel === 'active') {
      logger.info(`[KeepWarmer] Not putting ${session.name} (${session.id}) to sleep: busy after Esc; retrying later`);
      return;
    }
    const roleId = session.factoryRoleId!;
    const factoryName = hooks.factoryName(session.factoryId!) ?? session.factoryId!;
    try {
      await hooks.quickCompact(session.id, buildManagerSleepHandover(roleId, factoryName));
    } catch (error) {
      logger.warn(`[KeepWarmer] Quick compact to put ${session.name} (${session.id}) to sleep failed, staying awake: ${error}`);
      return;
    }
    state.asleep = true;
    state.actionAt = now;
    state.mark = undefined;
    logger.info(`[KeepWarmer] ${session.name} (${session.id}, ${roleId} of factory "${factoryName}") asleep: ${state.idlePings} keep-warm pings in a row with no real input or work; quick-compacted with a handover, no more pings until something real arrives`);
  }
}
