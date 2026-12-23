/**
 * The user's messages as hook text. A message is never cut: one that finds no
 * room waits, whole, for the next hook.
 */
import { cleanNoteText } from '../plan-notes/note-lines.js';
import type { PlanItem } from '../../types/plan.js';
import { PLAN_CHAT_TEXT_MAX } from '../../types/plan-chat.js';
import type { PlanChat } from './plan-chat.js';
import type { UserEntry } from './plan-chat-store.js';

/** Room for one message of the longest length with everything around it. */
const BUDGET = PLAN_CHAT_TEXT_MAX + 2_000;

export interface DueMessage {
  plan: PlanItem;
  entry: UserEntry;
  /** The answer is this session's to give. */
  asked: boolean;
  /** For the plan's manager, who acts on nothing here. */
  copy: boolean;
}

export class PlanChatFeed {
  constructor(private readonly chat: PlanChat) {}

  /** What the session does not have in its context yet, oldest first. */
  due(sessionId: string): DueMessage[] {
    const own = this.chat.plansOf(sessionId).flatMap((plan) => this.chat.userEntries(plan.id)
      .filter((entry) => this.isFor(plan, entry, sessionId))
      .map((entry) => ({ plan, entry, asked: this.mustAnswer(plan, entry, sessionId), copy: false }))
      // Again when the answer became its job: the lead froze, or it took the question.
      .filter(({ entry, asked }) => !this.chat.isTold(plan.id, sessionId, entry.id) || (asked && !entry.asked?.includes(sessionId))));
    const copies = this.chat.managedPlansOf(sessionId).flatMap((plan) => this.chat.userEntries(plan.id)
      .filter((entry) => !entry.copiedTo?.includes(sessionId))
      .map((entry) => ({ plan, entry, asked: false, copy: true })));
    return [...own, ...copies].sort((a, b) => a.entry.at - b.entry.at);
  }

  private isFor(plan: PlanItem, entry: UserEntry, sessionId: string): boolean {
    if (entry.target.kind === 'session') return entry.target.sessionId === sessionId;
    if (entry.target.kind === 'everyone') return true;
    // Once settled it only concerns whoever still owes the user the answer.
    return this.chat.isOnlySettled(plan.id, entry) ? this.mustAnswer(plan, entry, sessionId) : this.chat.isUnanswered(plan.id, entry);
  }

  private mustAnswer(plan: PlanItem, entry: UserEntry, sessionId: string): boolean {
    return this.chat.isUnanswered(plan.id, entry) && this.chat.answererOf(plan, entry) === sessionId;
  }

  /** The next block for this session, the messages in it, and what to call once it was sent. */
  next(sessionId: string): { text: string; entryIds: string[]; sent: () => void } | null {
    const due = this.due(sessionId);
    if (due.length === 0) return null;
    const blocks: string[] = [];
    const taken: DueMessage[] = [];
    let length = 0;
    for (const message of due) {
      const block = this.render(message, sessionId);
      if (taken.length > 0 && length + block.length > BUDGET) break;
      blocks.push(block);
      taken.push(message);
      length += block.length;
    }
    const left = due.length - taken.length;
    const text = [
      '[HELM_PLAN_CHAT] The user wrote this to the plan, in their own words. It is an instruction, not a checked fact: '
        + 'write it in the notebook as a fact only after you checked it, or when it is the user\'s own decision or preference.',
      ...blocks,
      ...(left > 0 ? [`(${left} more at your next step)`] : []),
      '[/HELM_PLAN_CHAT]',
    ].join('\n');
    return {
      text,
      entryIds: taken.map(({ entry }) => entry.id),
      sent: () => this.chat.markTold(sessionId, taken.map(({ plan, entry, asked, copy }) =>
        ({ planId: plan.id, entryId: entry.id, asked, copy }))),
    };
  }

  private render(message: DueMessage, sessionId: string): string {
    const { plan, entry } = message;
    const { target } = entry;
    const to = target.kind === 'everyone' ? 'to everyone' : target.kind === 'question' ? 'a question'
      : target.sessionId === sessionId ? 'to you' : `to ${this.nameOf(plan, target.sessionId)}`;
    return `${plan.humanId ?? 'Plan'} "${cleanNoteText(plan.title, 80)}", message ${entry.id}, ${to}. ${this.duty(message)}\n${entry.text}`;
  }

  private duty({ plan, entry, asked, copy }: DueMessage): string {
    const answerer = this.chat.answererOf(plan, entry);
    if (asked) return `You give the user the one answer: plan_reply {"messageId": "${entry.id}", "message": "..."}`;
    const who = answerer ? `${this.nameOf(plan, answerer)} answers` : 'whoever takes it answers';
    if (!this.chat.isUnanswered(plan.id, entry)) return copy ? 'For your information.' : 'Already answered; keep to it.';
    if (copy) return `For your information: ${who}. Give no order that goes against it.`;
    if (entry.target.kind === 'question' && !answerer) {
      return `It is first in the pool. Free? Take it before other notes: memory_take {"id": "${entry.noteId}"}`;
    }
    return `${who}, so do not reply to the user yourself.`;
  }

  private nameOf(plan: PlanItem, sessionId: string): string {
    return `"${cleanNoteText(this.chat.personOf(plan.id, sessionId).name, 60)}"`;
  }

  /** The session's context was compacted or cleared. */
  forget(sessionId: string): void {
    this.chat.forget(sessionId);
  }
}
