import { EventEmitter } from 'node:events';
import type { SessionManager } from './manager.js';
import type { PtyManager } from './pty-manager.js';
import { isChoicePromptOpen } from './choice-prompt-hold.js';
import { logger } from '../utils/logger.js';

/**
 * Grace period after arming during which PTY silence does not count.
 *
 * Silence is not proof the CLI finished. A CLI that thinks for a moment
 * before it starts compacting falls quiet exactly as it does on completion, and pasting the handover
 * there would drop it into the context about to be discarded.
 */
export const DEFAULT_HANDOVER_FLOOR_MS = 15_000;

/**
 * Deadline after which the handover is delivered regardless of activity.
 *
 * A CLI that renders a spinner forever never falls silent, and a handover that
 * is never delivered is strictly worse than one delivered at an awkward moment:
 * the session's whole working state was riding on it.
 */
export const DEFAULT_HANDOVER_CEILING_MS = 120_000;

/**
 * PTY silence that counts as the lull the handover waits for.
 *
 * Read straight off the terminal, never from the session's activity state:
 * hook-aware sessions ignore PTY output there, and a /clear is not a model
 * turn, so no Stop hook fires and the state never changes.
 */
export const DEFAULT_HANDOVER_SILENCE_MS = 10_000;

/**
 * Pasted in place of a note the SessionStart hook already carried. Hook
 * context only enters the window — it never starts a turn — so without a
 * prompt the freshly cleared session sits idle holding its handover.
 */
export const HANDOVER_KICKOFF = 'Continue from the handover in your context.';

/** After the ceiling's Esc, how long a busy CLI gets to stop before the compact. */
export const ESC_SETTLE_MS = 2_000;

/** Why a pending handover was dropped without being delivered. 'command-failed': its clear or compact did not run. */
export type HandoverLossReason = 'cancelled' | 'session-closed' | 'delivery-failed' | 'command-failed';

/** What the user is told about a loss. `detail`: the error of a queued compact that did not run. */
export function handoverLossNotice(name: string, reason: HandoverLossReason, detail = ''): { title: string; body: string } {
  if (reason === 'command-failed') {
    return { title: 'Compact given up', body: `The queued compact of "${name}" did not run, and any handover note with it was dropped. ${detail}`.trim() };
  }
  const body = reason === 'cancelled'
    ? `The pending handover for "${name}" was cancelled and will not be delivered.`
    : reason === 'session-closed'
      ? `"${name}" closed before its handover could be delivered.`
      : `The handover for "${name}" could not be written to its terminal.`;
  return { title: 'Handover lost', body };
}

/** The Esc for a terminal that never fell quiet. Not at an open prompt, where it would answer "no" for the user. */
export function createHandoverNudge(
  ptyManager: Pick<PtyManager, 'write' | 'getTerminalViewport'>,
  sessionManager: Pick<SessionManager, 'getSession'>,
): (sessionId: string) => void {
  return sessionId => {
    void (async () => {
      // An API tool asks nothing on screen, and a list in its answer could look like a prompt.
      const asksOnScreen = !sessionManager.getSession(sessionId)?.apiTool;
      if (asksOnScreen && await isChoicePromptOpen(sessionId, () => ptyManager.getTerminalViewport(sessionId))) {
        logger.info(`[HandoverDelivery] No Esc for ${sessionId}: a prompt is open`);
        return;
      }
      ptyManager.write(sessionId, '\x1b\x1b\x1b', 'system');
    })().catch(error => logger.warn(`[HandoverDelivery] Esc for ${sessionId} failed: ${error}`));
  };
}

export interface HandoverDeliveryOptions {
  floorMs?: number;
  ceilingMs?: number;
  silenceMs?: number;
  /** Writes Esc to a session whose terminal never fell quiet (escRetry arms only). */
  nudge?: (sessionId: string) => void;
}

interface IdleWait {
  run: () => Promise<void>;
  /** Esc sent at the ceiling: run after the settle whatever the terminal does. */
  escSent?: boolean;
  silence?: ReturnType<typeof setTimeout>;
  ceiling: ReturnType<typeof setTimeout>;
}

interface PendingHandover {
  text: string;
  armedAt: number;
  /** Edges inside this window are ignored (see DEFAULT_HANDOVER_FLOOR_MS). */
  floorMs: number;
  /** Unset while the command the note belongs to is not submitted yet: no clock runs. */
  ceiling?: ReturnType<typeof setTimeout>;
  silence?: ReturnType<typeof setTimeout>;
  /** Nudge with Esc and wait once more before pasting at the ceiling. */
  escRetry: boolean;
  /** SessionStart already carried the note; `text` is now the kick-off. */
  injected?: boolean;
}

/** Resolves once a session's handover is pasted or dropped. */
interface Settlement {
  promise: Promise<void>;
  resolve: () => void;
  /** The paste waits at an open prompt, which the user may have to answer in the locked terminal. */
  atPrompt?: boolean;
}

/**
 * Holds a session's handover text across a compaction and pastes it back when
 * the session falls quiet.
 *
 * The problem this solves: a CLI that compacts its own context loses everything
 * it knew, and nothing in the transcript survives to tell the post-compaction
 * model what it was doing. `session_compact` therefore takes the handover text
 * up front — while the context still exists — and this class replays it after.
 *
 * The text is opaque. An agent may pass prose, a file path, or an artifact
 * reference; Helm never parses it, so the agent keeps the choice of medium.
 *
 * Nothing is persisted. A pending handover lives only for the minutes between
 * the compact command and the next lull; if Helm restarts in that window the
 * compaction did not survive either.
 *
 * Scheduling semantics deliberately mirror `PatternMatcher`: one pending item
 * per session, a new one replaces the old, and session close cancels.
 *
 * Events:
 * - 'handover-armed'     ({ sessionId })          — pending, terminal should lock
 * - 'handover-at-prompt' ({ sessionId })          — the paste or its command waits for the user's answer, terminal released
 * - 'handover-delivered' ({ sessionId })          — pasted, terminal released
 * - 'handover-lost'      ({ sessionId, reason })  — dropped undelivered
 */
export class HandoverDelivery extends EventEmitter {
  private readonly pending = new Map<string, PendingHandover>();
  /**
   * Outlives `pending`: an entry leaves `pending` before its paste is awaited,
   * but whoever waits on it must not run until that paste has landed.
   */
  private readonly settlements = new Map<string, Settlement>();
  private readonly floorMs: number;
  private readonly ceilingMs: number;
  private readonly silenceMs: number;
  private readonly nudge: ((sessionId: string) => void) | undefined;
  /** Compacts queued behind the session going idle (runWhenIdle). */
  private readonly idleWaits = new Map<string, IdleWait>();
  private readonly lastOutputAt = new Map<string, number>();
  private disposed = false;

  private readonly onPtyOutput = (sessionId: string): void => {
    this.lastOutputAt.set(sessionId, Date.now());
    if (this.pending.has(sessionId)) this.armSilence(sessionId, this.silenceMs);
    if (this.idleWaits.has(sessionId)) this.armIdleSilence(sessionId, this.silenceMs);
  };

  private readonly onSessionRemoved = (event: { sessionId: string }): void => {
    this.clearIdleWait(event.sessionId);
    this.lastOutputAt.delete(event.sessionId);
    this.drop(event.sessionId, 'session-closed');
  };

  constructor(
    /** Emits `data (sessionId, chunk)` per PTY write — the silence clock. */
    private readonly ptyOutput: EventEmitter,
    private readonly sessionManager: SessionManager,
    private readonly deliver: (sessionId: string, text: string, onWaiting: () => void) => Promise<void>,
    private readonly notifyLoss: (sessionId: string, reason: HandoverLossReason, detail?: string) => void,
    options: HandoverDeliveryOptions = {},
  ) {
    super();
    this.floorMs = options.floorMs ?? DEFAULT_HANDOVER_FLOOR_MS;
    this.ceilingMs = options.ceilingMs ?? DEFAULT_HANDOVER_CEILING_MS;
    this.silenceMs = options.silenceMs ?? DEFAULT_HANDOVER_SILENCE_MS;
    this.nudge = options.nudge;
    this.ptyOutput.on('data', this.onPtyOutput);
    this.sessionManager.on('session:removed', this.onSessionRemoved);
  }

  /**
   * Hold `text` until the session next falls quiet.
   *
   * Must be called *before* the compact command is written, so the silence
   * clock starts no later than the command's own output.
   *
   * `floorMs` overrides the compaction floor: a /clear is quick, so its note
   * waits only as long as that CLI needs before a new prompt.
   *
   * `escRetry` (a /clear only — Esc would abort a /compact): if the terminal
   * never falls quiet, send Esc at the ceiling and wait once more first.
   */
  arm(sessionId: string, text: string, opts: { floorMs?: number; escRetry?: boolean } = {}): void {
    if (this.disposed) return;
    this.startClocks(sessionId, this.hold(sessionId, text, opts));
  }

  /**
   * `arm` for a note that belongs to `command`, the clear or compact that discards the old context: the note is
   * held at once, so other messages queue behind it, but its clocks start only when the command is submitted.
   * A command that waits at a prompt would otherwise be overtaken by its own note. If it fails the note is
   * dropped and the error is the caller's. `command` calls `onWaiting` when it starts to wait at a prompt, and
   * `onAnswered` when it goes on after it.
   */
  async armFor(
    sessionId: string,
    text: string,
    command: (onWaiting: () => void, onAnswered: () => void) => Promise<void>,
    opts: { floorMs?: number; escRetry?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) return command(() => {}, () => {});
    const entry = this.hold(sessionId, text, opts);
    const isCurrent = () => this.pending.get(sessionId) === entry;
    try {
      await command(
        () => { if (isCurrent()) this.unlockAtPrompt(sessionId); },
        () => { if (isCurrent()) this.relock(sessionId); },
      );
    } catch (error) {
      if (isCurrent()) {
        this.clearTimer(sessionId);
        logger.warn(`[HandoverDelivery] Handover for ${sessionId} dropped: its command failed (${error})`);
        this.settle(sessionId);
        this.emit('handover-lost', { sessionId, reason: 'command-failed' });
      }
      throw error;
    }
    if (!isCurrent()) return;
    this.relock(sessionId);
    this.startClocks(sessionId, entry);
  }

  private hold(sessionId: string, text: string, opts: { floorMs?: number; escRetry?: boolean }): PendingHandover {
    // A second compaction supersedes the first; only the newer text is wanted.
    this.clearTimer(sessionId);
    if (!this.settlements.has(sessionId)) {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      this.settlements.set(sessionId, { promise, resolve });
    }
    this.settlements.get(sessionId)!.atPrompt = false;
    const entry: PendingHandover = {
      text,
      armedAt: Date.now(),
      floorMs: opts.floorMs ?? this.floorMs,
      escRetry: opts.escRetry ?? false,
    };
    this.pending.set(sessionId, entry);
    logger.info(`[HandoverDelivery] Armed handover for ${sessionId} (${text.length} chars)`);
    this.emit('handover-armed', { sessionId });
    return entry;
  }

  private startClocks(sessionId: string, entry: PendingHandover): void {
    // A listener of 'handover-armed' may have dropped or replaced it.
    if (this.pending.get(sessionId) !== entry) return;
    entry.armedAt = Date.now();
    entry.ceiling = this.startCeiling(sessionId);
    this.armSilence(sessionId, this.silenceMs);
  }

  /**
   * Run `run` (a compact) once the session's terminal has been quiet for the
   * silence window, so a compact never lands mid-turn. Still busy at the
   * ceiling: Esc to stop it, a short settle, then run anyway. A newer request
   * replaces a queued one; session close drops it. If `run` fails the user is
   * told: whoever asked was answered "queued" long ago.
   */
  runWhenIdle(sessionId: string, run: () => Promise<void>): void {
    if (this.disposed) return;
    this.clearIdleWait(sessionId);
    this.idleWaits.set(sessionId, {
      run,
      ceiling: setTimeout(() => {
        logger.info(`[HandoverDelivery] ${sessionId} still busy before compact; sending Esc`);
        this.nudge?.(sessionId);
        const wait = this.idleWaits.get(sessionId);
        if (wait) {
          wait.escSent = true;
          clearTimeout(wait.silence);
          wait.silence = setTimeout(() => this.runIdle(sessionId), ESC_SETTLE_MS);
        }
      }, this.ceilingMs),
    });
    const last = this.lastOutputAt.get(sessionId);
    this.armIdleSilence(sessionId, last === undefined ? 0 : last + this.silenceMs - Date.now());
  }

  /** Drop a pending handover at the user's request. */
  cancel(sessionId: string): void {
    this.drop(sessionId, 'cancelled');
  }

  /**
   * PreCompact hook (G3): the CLI just announced its own compaction, so the
   * old context is being discarded right now — deliver immediately, ignoring
   * the lull floor. `deliverNow` removes the pending entry before it awaits,
   * so the silence clock's later expiry finds nothing: no double delivery
   * by construction.
   */
  deliverFromPreCompact(sessionId: string): void {
    if (this.disposed) return;
    void this.deliverNow(sessionId, 'precompact');
  }

  /**
   * A hook-aware CLI got the note through its SessionStart hook, so pasting it
   * as well would only duplicate it. Swap in the kick-off prompt and let the
   * usual lull deliver that instead — the turn still needs starting.
   */
  markDeliveredByHook(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (this.disposed || !entry) return;
    entry.text = HANDOVER_KICKOFF;
    entry.injected = true;
    logger.info(`[HandoverDelivery] Handover for ${sessionId} carried by the SessionStart hook; kick-off pending`);
  }

  /** The user's "Send now": they judged the session ready, so skip the wait. */
  sendNow(sessionId: string): void {
    if (this.disposed) return;
    void this.deliverNow(sessionId, 'manual');
  }

  /** A note is held, also while its command waits at a prompt. For the user's keys ask isLocked. */
  isPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  /** Whether the user is kept out of the terminal: a handover waits or is being pasted, and no prompt needs them. */
  isLocked(sessionId: string): boolean {
    const settlement = this.settlements.get(sessionId);
    return settlement !== undefined && !settlement.atPrompt;
  }

  /**
   * Sessions with a handover waiting or mid-paste — seeds a reloaded
   * renderer's lock, which must hold until the delivered or at-prompt event.
   */
  pendingIds(): string[] {
    return [...this.settlements.keys()].filter(sessionId => this.isLocked(sessionId));
  }

  private releaseAtPrompt(sessionId: string): void {
    // A note armed meanwhile locks the terminal for itself.
    if (!this.pending.has(sessionId)) this.unlockAtPrompt(sessionId);
  }

  private unlockAtPrompt(sessionId: string): void {
    const settlement = this.settlements.get(sessionId);
    if (!settlement) return;
    settlement.atPrompt = true;
    this.emit('handover-at-prompt', { sessionId });
  }

  private relock(sessionId: string): void {
    const settlement = this.settlements.get(sessionId);
    if (!settlement?.atPrompt) return;
    settlement.atPrompt = false;
    this.emit('handover-armed', { sessionId });
  }

  /**
   * Resolves once the session has no handover in flight: immediately when none
   * is armed, otherwise after it is pasted or dropped. A re-arm before then
   * extends the wait to the newer note.
   */
  whenSettled(sessionId: string): Promise<void> {
    return this.settlements.get(sessionId)?.promise ?? Promise.resolve();
  }

  /** Text of the pending handover, for the confirmation dialog to show. */
  peek(sessionId: string): string | undefined {
    const entry = this.pending.get(sessionId);
    return entry?.injected ? undefined : entry?.text;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ptyOutput.off('data', this.onPtyOutput);
    this.sessionManager.off('session:removed', this.onSessionRemoved);
    for (const sessionId of [...this.pending.keys()]) this.clearTimer(sessionId);
    this.pending.clear();
    for (const sessionId of [...this.idleWaits.keys()]) this.clearIdleWait(sessionId);
    for (const sessionId of [...this.settlements.keys()]) this.settle(sessionId);
  }

  private async deliverNow(sessionId: string, trigger: 'silence' | 'ceiling' | 'precompact' | 'manual'): Promise<void> {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    // Taken before the await so a racing edge cannot paste the same text twice.
    this.clearTimer(sessionId);

    logger.info(`[HandoverDelivery] Delivering handover to ${sessionId} (trigger: ${trigger})`);
    try {
      await this.deliver(sessionId, entry.text, () => this.releaseAtPrompt(sessionId));
      // A note armed mid-paste keeps the terminal locked: no stale unlock.
      if (this.pending.has(sessionId)) return;
      this.settle(sessionId);
      this.emit('handover-delivered', { sessionId });
    } catch (error) {
      // Per invariant 7 a failed PTY write never throws upward. The handover is
      // already gone from the map, so this is terminal — say so loudly.
      logger.error(`[HandoverDelivery] Handover delivery failed for ${sessionId}: ${error}`);
      this.notifyLoss(sessionId, 'delivery-failed');
      if (this.pending.has(sessionId)) return;
      this.settle(sessionId);
      this.emit('handover-lost', { sessionId, reason: 'delivery-failed' });
    }
  }

  private drop(sessionId: string, reason: HandoverLossReason): void {
    if (!this.pending.has(sessionId)) return;
    this.clearTimer(sessionId);
    logger.warn(`[HandoverDelivery] Handover for ${sessionId} dropped undelivered (${reason})`);
    this.notifyLoss(sessionId, reason);
    this.settle(sessionId);
    this.emit('handover-lost', { sessionId, reason });
  }

  private settle(sessionId: string): void {
    this.settlements.get(sessionId)?.resolve();
    this.settlements.delete(sessionId);
  }

  private startCeiling(sessionId: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.onCeiling(sessionId), this.ceilingMs);
  }

  /** A busy TUI (stuck menu, spinner) may only need an Esc to settle. */
  private onCeiling(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    if (!entry.escRetry || !this.nudge) {
      void this.deliverNow(sessionId, 'ceiling');
      return;
    }
    entry.escRetry = false;
    logger.info(`[HandoverDelivery] ${sessionId} never fell quiet; sending Esc and waiting once more`);
    entry.ceiling = this.startCeiling(sessionId);
    this.nudge(sessionId);
  }

  /** (Re)start the silence clock; silence inside the floor defers to its end. */
  private armSilence(sessionId: string, delayMs: number): void {
    const entry = this.pending.get(sessionId);
    if (!entry?.ceiling) return;
    clearTimeout(entry.silence);
    entry.silence = setTimeout(() => {
      const remainingFloor = entry.armedAt + entry.floorMs - Date.now();
      if (remainingFloor > 0) this.armSilence(sessionId, remainingFloor);
      else void this.deliverNow(sessionId, 'silence');
    }, delayMs);
  }

  private armIdleSilence(sessionId: string, delayMs: number): void {
    const wait = this.idleWaits.get(sessionId);
    if (!wait || wait.escSent) return;
    clearTimeout(wait.silence);
    if (delayMs <= 0) this.runIdle(sessionId);
    else wait.silence = setTimeout(() => this.runIdle(sessionId), delayMs);
  }

  private runIdle(sessionId: string): void {
    const wait = this.idleWaits.get(sessionId);
    if (!wait) return;
    this.clearIdleWait(sessionId);
    wait.run().catch(error => {
      logger.error(`[HandoverDelivery] Compact after idle failed for ${sessionId}: ${error}`);
      // A session closed meanwhile needs no compact.
      if (this.disposed || !this.sessionManager.getSession(sessionId)) return;
      this.notifyLoss(sessionId, 'command-failed', error instanceof Error ? error.message : String(error));
    });
  }

  private clearIdleWait(sessionId: string): void {
    const wait = this.idleWaits.get(sessionId);
    if (!wait) return;
    clearTimeout(wait.ceiling);
    clearTimeout(wait.silence);
    this.idleWaits.delete(sessionId);
  }

  /** Remove the pending entry and cancel its timers. */
  private clearTimer(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.ceiling);
    clearTimeout(entry.silence);
    this.pending.delete(sessionId);
  }
}
