/** The words of a plan's conversation: who a message is for, and what became of it. */
import { minutesUntil } from '../../src/session/plan-notes/note-clock.js';
import { startOfLocalDay } from '../utils/local-day.js';
import type { PlanChatEntryView, PlanChatMember, PlanChatTargetInput, PlanChatWaiting } from '../../src/types/plan-chat.js';

type UserEntry = Extract<PlanChatEntryView, { from: 'user' }>;
type SessionEntry = Extract<PlanChatEntryView, { from: 'session' }>;

const WAITING_TEXT: Readonly<Record<PlanChatWaiting, string>> = {
  nobody: 'waiting, nobody is on the plan',
  unavailable: 'waiting, everybody is frozen or out of quota',
  frozen: 'waiting, the session is frozen',
  quota: 'waiting, the session is out of quota',
  left: 'not read, the session left the plan',
};

/** The empty message box says who gets the text; the label above it keeps saying so while there is a draft. */
export function composerPlaceholder(target: PlanChatTargetInput, members: readonly PlanChatMember[]): string {
  if (target.kind === 'question') return 'Ask a question';
  if (target.kind === 'session') {
    const name = members.find((member) => member.sessionId === target.sessionId)?.name;
    if (name) return `Message ${name}`;
  }
  return 'Message everyone';
}

/** What became of a message. `person` belongs behind the text and is drawn in that person's colour. */
export function userEntryStatus(entry: UserEntry): { text: string; person?: { name: string; colour: number } } {
  if (entry.waiting) return { text: WAITING_TEXT[entry.waiting] ?? 'waiting' };
  if (entry.target.kind === 'question') {
    if (entry.answered) return { text: 'answered' };
    return entry.takenBy ? { text: 'taken by', person: entry.takenBy } : { text: 'not taken yet' };
  }
  if (entry.seen.count === 0) return { text: 'not seen yet' };
  return entry.target.kind === 'session' ? { text: 'seen by', person: entry.target } : { text: `seen by ${entry.seen.count} of ${entry.seen.of}` };
}

export function sessionEntryLabel(entry: SessionEntry): string {
  if (entry.replyToKind === 'question') return `${entry.author.name}, answering your question`;
  return entry.lead ? `${entry.author.name}, lead` : entry.author.name;
}

export function factsAddedText(count: number): string {
  return `${count} ${count === 1 ? 'fact' : 'facts'} added to the notebook`;
}

/** The clock today, with the date in front on any other day. Local time, as in Chat. */
export function entryTime(at: number, now: number): string {
  const date = new Date(at);
  const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (startOfLocalDay(at) === startOfLocalDay(now)) return clock;
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}/${two(date.getMonth() + 1)}/${two(date.getDate())} ${clock}`;
}

/** What is left of a taken note's time; empty when no limit is known. */
export function timeLeftText(taken: { releasesAt?: number }, now: number): string {
  return taken.releasesAt === undefined ? '' : `${minutesUntil(taken.releasesAt, now)} min left`;
}

/** "12 min", "3 h", "2 days". */
export function spanText(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day' : `${days} days`;
}
