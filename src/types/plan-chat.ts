/**
 * The plan's conversation as the desktop and the phone read it (docs/plan-chat.md).
 * This file is the contract for both screens: add fields, never change one.
 */
import type { MemoryReadKind } from './memory.js';
import type { PlanStatus } from './plan.js';
import type { ActivityLevel } from './session.js';

export type PlanChatTargetInput = { kind: 'everyone' } | { kind: 'question' } | { kind: 'session'; sessionId: string };

/** Somebody who is, or was, on the plan. */
export interface PlanChatPerson {
  sessionId: string;
  name: string;
  /** 1, 2, 3 ... Unique among those on the plan now. Each screen maps it to a colour of its own. */
  colour: number;
}

/** What a session is working on: the open note it took. */
export interface PlanChatTaken {
  noteId: string;
  kind: MemoryReadKind;
  text: string;
  at: number;
  /** When Helm takes it back; new evidence moves it. Absent: no limit known. */
  releasesAt?: number;
}

export interface PlanChatMember extends PlanChatPerson {
  lead: boolean;
  roleId?: string;
  activity: ActivityLevel;
  lastActiveAt?: number;
  frozen?: true;
  outOfQuota?: true;
  taken?: PlanChatTaken;
}

/**
 * Why a message still waits: nobody is on the plan, everybody on it is frozen or
 * out of quota, or the picked session is frozen, out of quota or gone.
 */
export type PlanChatWaiting = 'nobody' | 'unavailable' | 'frozen' | 'quota' | 'left';

export type PlanChatEntryView = { id: string; at: number; text: string } & (
  | {
    from: 'user';
    target: { kind: 'everyone' } | { kind: 'question' } | ({ kind: 'session' } & PlanChatPerson);
    /** "seen by 2 of 3". For one session it is out of 1. */
    seen: { count: number; of: number };
    waiting?: PlanChatWaiting;
    /** Questions only. */
    noteId?: string;
    takenBy?: PlanChatPerson;
    answered: boolean;
  }
  | {
    from: 'session';
    author: PlanChatPerson;
    /** The author led the plan when it wrote this. */
    lead?: true;
    replyTo: string;
    /** What it answers: 'question' reads "answering your question". */
    replyToKind: PlanChatTargetInput['kind'];
    /** Facts it added between the message and this answer. */
    factsAdded?: number;
  }
  /** One small line: "<author> found a fact: <text>". */
  | { from: 'fact'; author: PlanChatPerson; noteId: string }
  /** Helm telling the user something about a message. */
  | { from: 'helm'; about?: string }
);

export interface PlanChatPlan {
  id: string;
  humanId?: string;
  title: string;
  status: PlanStatus;
  /** Whether the user can still write to it. */
  open: boolean;
  /** How many workers its huddle has. Absent: it has none. */
  huddle?: number;
}

export interface PlanChatView {
  plan: PlanChatPlan;
  /** Lead first. */
  members: PlanChatMember[];
  /** Oldest first; the newest page unless `before` was given. */
  entries: PlanChatEntryView[];
  /** There are older entries: read again with `before` = the first entry's id. */
  more: boolean;
}

export interface PlanNotebookNote {
  id: string;
  kind: MemoryReadKind;
  text: string;
  detail?: string;
  /** Absent: the user wrote it ("From you"). */
  author?: PlanChatPerson;
  at: number;
  taken?: PlanChatPerson & { at: number; releasesAt?: number };
  /** Came back too often without new evidence: no session can take it for now. */
  stuck?: true;
  /** How often it was put back. */
  tries?: number;
  scope?: string;
  evidence?: { quote: string; source: string };
}

export interface PlanNotebookView {
  plan: PlanChatPlan;
  /** Questions, guesses and ideas nobody has settled, in the order they are taken: the user's questions first. */
  open: PlanNotebookNote[];
  /** Newest first, as are the next two. */
  facts: PlanNotebookNote[];
  deadEnds: PlanNotebookNote[];
  /** Answered questions, and notes without a kind. */
  other: PlanNotebookNote[];
}

export interface PlanChatReadInput {
  planId: string;
  before?: string;
  limit?: number;
}

export interface PlanChatSendInput {
  /** Chosen by the screen. The same id again never sends twice. */
  requestId: string;
  planId: string;
  target: PlanChatTargetInput;
  text: string;
}

export interface PlanChatSendResult {
  entryId: string;
  /** Set when nobody can act on it yet; the conversation has a line that says so. */
  waiting?: PlanChatWaiting;
}

export const PLAN_CHAT_TEXT_MAX = 4_000;
/** One answer for every plan a caller may not see, so it cannot tell which exist. */
export const PLAN_NOT_FOUND = 'Plan not found';
