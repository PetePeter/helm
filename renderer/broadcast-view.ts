/** The words of the Broadcast window (docs/broadcast.md). The phone screen uses the same ones. */
import type { BroadcastResult } from '../src/session/broadcast-service.js';
import type { BroadcastRecipientKind, BroadcastSkipReason } from '../src/session/broadcast-recipients.js';

export const RECIPIENT_KIND_LABELS: Record<BroadcastRecipientKind, string> = {
  factoryManager: 'Factory manager',
  individual: 'Session',
};

const SKIP_WORDS: Record<BroadcastSkipReason | 'atPrompt', string> = {
  frozen: 'frozen',
  notAiChat: 'shell',
  factoryMember: 'in a factory',
  childSession: 'started by another session',
  helper: 'helper',
  operator: 'operator',
  remotePeer: 'on another computer',
  notRunning: 'not running',
  cliExited: 'exited',
  notReady: 'not ready',
  atPrompt: 'waiting for your answer',
};

const sessions = (count: number): string => `${count} session${count === 1 ? '' : 's'}`;

export function goesToLine(count: number): string {
  return count === 0 ? 'No sessions to send to' : `Goes to ${sessions(count)}`;
}

/** Reasons this version has no word for are added up as "other". Null when nothing was skipped. */
export function skippedLine(skipped: Readonly<Record<string, number | undefined>>): string | null {
  const parts = Object.entries(SKIP_WORDS)
    .filter(([reason]) => skipped[reason])
    .map(([reason, word]) => `${skipped[reason]} ${word}`);
  const other = Object.entries(skipped)
    .reduce((sum, [reason, count]) => Object.hasOwn(SKIP_WORDS, reason) ? sum : sum + (count ?? 0), 0);
  if (other) parts.push(`${other} other`);
  return parts.length ? `Skipped: ${parts.join(', ')}` : null;
}

/** Everything but the failures, which the window lists by name. */
export function broadcastResultLines(result: BroadcastResult): string[] {
  const queued = (reason: string): number => result.queued.filter(entry => entry.reason === reason).length;
  const lines: string[] = [];
  if (result.sent.length) lines.push(`Sent to ${sessions(result.sent.length)}`);
  if (queued('busy')) lines.push(`${queued('busy')} will see it after their current turn`);
  if (queued('unconfirmed')) lines.push(`${queued('unconfirmed')} not confirmed`);
  if (queued('sending')) lines.push(`${queued('sending')} still sending`);
  return lines;
}

export function isStillSending(result: BroadcastResult): boolean {
  return result.queued.some(entry => entry.reason === 'sending');
}

/**
 * Every delivery failed for good, or no session was left to send to. Only then may the same notice
 * go out again under a new id.
 */
export function reachedNobody(result: BroadcastResult): boolean {
  return result.sent.length === 0 && result.queued.length === 0;
}
