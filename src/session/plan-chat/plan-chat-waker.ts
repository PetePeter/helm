/**
 * Gets a message to sessions that no hook will reach by itself.
 *
 * A working session reads the message in its next hook, so nobody is woken while
 * one works. When all are quiet, the one that has to answer gets a prompt of one
 * line, and the hook of that prompt brings the message. A CLI without hooks gets
 * the message itself, as soon as it is quiet.
 *
 * Typing is the last resort, and only where it is safe: what may not be typed now
 * waits, for a later try or for the session's next hook.
 */
import { logger } from '../../utils/logger.js';
import { cleanNoteText } from '../plan-notes/note-lines.js';
import type { DeliveryGuard } from '../delivery-context.js';
import type { PlanItem } from '../../types/plan.js';
import type { SessionInfo } from '../../types/session.js';
import type { PlanChatFeed } from './plan-chat-feed.js';
import { isAvailable, isOpen, type PlanChat } from './plan-chat.js';
import type { UserEntry } from './plan-chat-store.js';

const SETTLE_MS = 1_500;
const RETRY_MS = 30_000;
const MAX_FAILURES = 5;
/** Nothing came back about the delivery: count it as not seen rather than block the session's next one. */
const ANSWER_WITHIN_MS = 60_000;

export interface PlanChatWakerDeps {
  chat: PlanChat;
  feed: PlanChatFeed;
  getPlan(planId: string): PlanItem | null;
  /** Why Helm may not type into the session now (src/session/can-type-into.ts); null when it may. */
  whyNotType(sessionId: string): Promise<string | null>;
  /**
   * Submit one line, every brace as text. The guard is asked before each write: text, Enter and retries.
   * Resolves to whether the line was seen to arrive.
   */
  send(sessionId: string, line: string, guard: DeliveryGuard): Promise<boolean>;
}

/** Not a failure: the session is not to be typed into now. */
class NotNow extends Error {}

interface Line {
  text: string;
  /** Asked right before it is written: a hook may have said it meanwhile. */
  wanted(): boolean;
  written?(): void;
  /** It was seen to arrive. Without this, written is enough. */
  arrived?(): void;
}

export class PlanChatWaker {
  private readonly timers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly sending = new Set<string>();
  /** Messages a session was woken for, so one that ignores them is not woken again. */
  private readonly wokenFor = new Map<string, Set<string>>();
  private readonly failures = new Map<string, number>();
  private readonly onSent = (planId: string) => {
    // The user tries again, so Helm does too.
    this.failures.clear();
    this.check(planId);
  };
  private readonly onChanged = (planId: string) => this.schedule(planId, SETTLE_MS);

  constructor(private readonly deps: PlanChatWakerDeps) {
    deps.chat.on('sent', this.onSent);
    deps.chat.on('changed', this.onChanged);
  }

  dispose(): void {
    this.deps.chat.off('sent', this.onSent);
    this.deps.chat.off('changed', this.onChanged);
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** The earliest check stands: a busy plan changes all the time and must not push it ahead of itself. */
  private schedule(planId: string, delay: number): void {
    const at = Date.now() + delay;
    const planned = this.timers.get(planId);
    if (planned && planned.at <= at) return;
    clearTimeout(planned?.timer);
    const timer = setTimeout(() => {
      this.timers.delete(planId);
      this.check(planId);
    }, delay);
    timer.unref?.();
    this.timers.set(planId, { at, timer });
  }

  private check(planId: string): void {
    try {
      const plan = this.deps.getPlan(planId);
      if (!plan || !isOpen(plan)) return;
      const members = this.deps.chat.liveMembers(plan).filter((session) => isAvailable(session) && !session.comfyUiTool && !session.remote);
      // A manager only gets copies, and only one without hooks needs them brought.
      const managers = this.deps.chat.managersOf(plan).filter((session) => isAvailable(session) && !session.hooked);
      const quiet = [...members, ...managers].filter((session) => session.activityLevel !== 'active' && !this.sending.has(session.id));
      for (const session of quiet) {
        // Unknown until the disk check answers; that answer is a change, which comes back here.
        if (session.hooked === undefined && !session.apiTool) continue;
        const line = (session.hooked || session.apiTool ? this.wakeLine(plan, session, members) : this.messageLine(session))
          ?? this.reminderLine(plan, session);
        if (line) void this.deliver(planId, session.id, line);
      }
    } catch (error) {
      logger.error(`[PlanChat] Could not check who to wake on ${planId}: ${String(error)}`);
    }
  }

  private wakeLine(plan: PlanItem, session: SessionInfo, members: SessionInfo[]): Line | null {
    const { chat, feed } = this.deps;
    // What the hook of this prompt will bring. The rest is not counted as woken for, so it gets a wake of its own.
    let brings: string[] = [];
    const wanted = () => {
      if (this.works(plan, session)) return false;
      const woken = this.wokenFor.get(session.id);
      brings = chat.userEntries(plan.id).some((entry) => this.mustWake(plan, entry, session, members))
        ? feed.next(session.id)?.entryIds ?? [] : [];
      return brings.some((id) => !woken?.has(id));
    };
    if (!wanted()) return null;
    return {
      text: `The user wrote to ${plan.humanId ?? 'your plan'}. The message comes with this prompt, in the HELM_PLAN_CHAT block: read it and act on it.`,
      wanted,
      arrived: () => {
        this.wokenFor.set(session.id, new Set([...this.wokenFor.get(session.id) ?? [], ...brings]));
        chat.markReminded(plan.id, session.id, chat.userEntries(plan.id)
          .filter((entry) => brings.includes(entry.id) && chat.isOnlySettled(plan.id, entry)).map((entry) => entry.id));
      },
    };
  }

  /** It began a turn since the check: its hooks bring the message. */
  private works(plan: PlanItem, session: SessionInfo): boolean {
    return this.deps.chat.liveMembers(plan).some(({ id, activityLevel }) => id === session.id && activityLevel === 'active');
  }

  /** The question is settled, but the user has no answer: said once to the one who owes it. */
  private reminderLine(plan: PlanItem, session: SessionInfo): Line | null {
    const { chat } = this.deps;
    const owes = (entry: UserEntry) => chat.isOnlySettled(plan.id, entry) && !entry.reminded?.includes(session.id)
      && chat.answererOf(plan, entry) === session.id;
    const entry = chat.userEntries(plan.id).find(owes);
    if (!entry) return null;
    return {
      text: `The user's question on ${plan.humanId ?? 'your plan'} is settled, but the user has no answer yet: `
        + `"${cleanNoteText(entry.text, 200)}". You give it: plan_reply {"messageId": "${entry.id}", "message": "..."}`,
      wanted: () => !this.works(plan, session) && owes(chat.userEntries(plan.id).find(({ id }) => id === entry.id) ?? entry),
      written: () => chat.markReminded(plan.id, session.id, [entry.id]),
    };
  }

  private mustWake(plan: PlanItem, entry: UserEntry, session: SessionInfo, members: SessionInfo[]): boolean {
    const { chat } = this.deps;
    if (!chat.isUnanswered(plan.id, entry)) return false;
    const answerer = chat.answererOf(plan, entry);
    if (entry.target.kind === 'session') return answerer === session.id && !entry.asked?.includes(session.id);
    if (members.some((member) => member.activityLevel === 'active')) return false;
    // A question nobody took has no answerer yet: the first who is there reads it, and can take it.
    return answerer ? answerer === session.id && !entry.asked?.includes(session.id)
      : members[0]?.id === session.id && !chat.isTold(plan.id, session.id, entry.id);
  }

  private messageLine(session: SessionInfo): Line | null {
    const block = this.deps.feed.next(session.id);
    if (!block) return null;
    return {
      // A line break would submit the first half.
      text: block.text.replace(/\s*[\r\n]+\s*/g, ' '),
      wanted: () => this.deps.feed.next(session.id)?.text === block.text,
      // Told once written, seen to arrive or not: the same instruction twice is worse than a doubtful "seen".
      written: block.sent,
    };
  }

  private async deliver(planId: string, sessionId: string, line: Line): Promise<void> {
    if ((this.failures.get(sessionId) ?? 0) >= MAX_FAILURES) return;
    this.sending.add(sessionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let written = false;
    let notKept: unknown;
    try {
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ANSWER_WITHIN_MS);
        timer.unref?.();
      });
      const seen = await Promise.race([this.deps.send(sessionId, line.text, {
        check: async () => {
          const reason = await this.deps.whyNotType(sessionId);
          if (reason) throw new NotNow(reason);
          if (!written && !line.wanted()) throw new NotNow('a hook said it first');
        },
        onTextWritten: () => {
          written = true;
          // Thrown from here it would keep the Enter away from a line that is already there.
          try { line.written?.(); } catch (error) { notKept = error; }
        },
      }), late]);
      if (notKept) throw notKept;
      if (!written) throw new Error('it was not written in time');
      if (line.arrived) {
        if (!seen) throw new Error('it was not seen to arrive');
        line.arrived();
      }
      this.failures.delete(sessionId);
      // What came in for it meanwhile.
      this.schedule(planId, SETTLE_MS);
    } catch (error) {
      if (error instanceof NotNow && !written) {
        logger.debug(`[PlanChat] Not typing into ${sessionId} now: ${error.message}`);
      } else {
        const count = (this.failures.get(sessionId) ?? 0) + 1;
        this.failures.set(sessionId, count);
        logger.warn(`[PlanChat] Could not reach ${sessionId} (${count} of ${MAX_FAILURES}): ${String(error)}`);
      }
      this.schedule(planId, RETRY_MS);
    } finally {
      clearTimeout(timer);
      this.sending.delete(sessionId);
    }
  }
}
