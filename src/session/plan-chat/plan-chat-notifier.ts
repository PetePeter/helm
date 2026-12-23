/**
 * Tells the screens that a plan's conversation moved, and puts a session's answer
 * in its chat history, which is also the one notification the user gets.
 *
 * Bound per runtime, as profiles come and go while Helm runs. add() is idempotent
 * and remove() safe for an unknown id, so a profile rollback may call either.
 */
import type { ProfileRuntime } from '../profile-runtime.js';
import { logger } from '../../utils/logger.js';

type ChatRuntime = Pick<ProfileRuntime, 'userProfileId' | 'planChat'>;

export interface PlanChatNotifierDeps {
  /** The desktop refetches the plans it shows. */
  desktop(userProfileId: string, planId: string): void;
  /** One nudge without data; a phone refetches the plan it shows. */
  phones(userProfileId: string): void;
  chat(message: { sessionId: string; text: string; planId: string }): Promise<unknown>;
}

const SETTLE_MS = 250;
/** Every nudge costs a phone one call of its 120 a minute, and a plan with busy sessions moves all the time. */
const PHONE_GAP_MS = 2_000;

export class PlanChatNotifier {
  private readonly unbind = new Map<string, () => void>();

  constructor(private readonly deps: PlanChatNotifierDeps) {}

  add({ userProfileId, planChat }: ChatRuntime): void {
    if (this.unbind.has(userProfileId)) return;
    const plans = new Set<string>();
    const desktop = new Batch(0, () => {
      const moved = [...plans];
      plans.clear();
      for (const planId of moved) this.deps.desktop(userProfileId, planId);
    });
    const phones = new Batch(PHONE_GAP_MS, () => this.deps.phones(userProfileId));
    const changed = (planId: string) => {
      plans.add(planId);
      desktop.schedule();
      phones.schedule();
    };
    const replied = (message: { planId: string; sessionId: string; text: string }) => {
      void this.deps.chat(message).catch((error) => logger.warn(`[PlanChat] Could not put an answer in the chat: ${String(error)}`));
    };
    planChat.on('changed', changed);
    planChat.on('reply', replied);
    this.unbind.set(userProfileId, () => {
      planChat.off('changed', changed);
      planChat.off('reply', replied);
      desktop.cancel();
      phones.cancel();
    });
  }

  remove(userProfileId: string): void {
    this.unbind.get(userProfileId)?.();
    this.unbind.delete(userProfileId);
  }

  dispose(): void {
    for (const id of [...this.unbind.keys()]) this.remove(id);
  }
}

/** Joins what comes in close together, and keeps `gapMs` between two runs. */
class Batch {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ranAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly gapMs: number, private readonly run: () => void) {}

  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.ranAt = Date.now();
      try { this.run(); }
      catch (error) { logger.warn(`[PlanChat] Could not tell a screen about a change: ${String(error)}`); }
    }, Math.max(SETTLE_MS, this.ranAt + this.gapMs - Date.now()));
    this.timer.unref?.();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
