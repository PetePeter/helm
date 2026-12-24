/**
 * BroadcastService: one notice from the user to every root session of a profile (docs/broadcast.md).
 *
 * Only the desktop IPC handler and the phone gate hold an instance; there is no MCP tool, which is
 * what keeps AI sessions, factory roles and remote peers out.
 */
import type { SessionInfo } from '../types/session.js';
import { logger } from '../utils/logger.js';
import {
  chooseBroadcastRecipients,
  type BroadcastChoice,
  type BroadcastFacts,
  type BroadcastRecipient,
  type BroadcastSkipReason,
} from './broadcast-recipients.js';

/** The phone gives a call up after 10 s of silence: answer well before, the rest carries on. */
export const BROADCAST_ANSWER_WITHIN_MS = 6_000;
/** Shown to the user as it is, on the desktop and the phone. */
export const SESSIONS_UNCHECKED = 'Helm could not check the sessions, the PC is busy. Try again.';
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REQUESTS = 200;

export type BroadcastSkipCounts = Partial<Record<BroadcastSkipReason, number>>;

export interface BroadcastPreview {
  recipients: BroadcastRecipient[];
  skipped: BroadcastSkipCounts;
  skippedTotal: number;
}

/** `sending`: not finished when the call answered. `busy`: runs after the current turn. `unconfirmed`: written, submit not seen. */
export type BroadcastQueuedReason = 'sending' | 'busy' | 'unconfirmed';

export interface BroadcastResult {
  requestId: string;
  sent: Array<{ sessionId: string; name: string }>;
  queued: Array<{ sessionId: string; name: string; reason: BroadcastQueuedReason }>;
  failed: Array<{ sessionId: string; name: string; error: string }>;
  skipped: BroadcastSkipCounts;
  skippedTotal: number;
}

export interface BroadcastDeps {
  sessions: () => SessionInfo[];
  /** Taken fresh for every choice: whether a CLI is live, or asking something, is only true for a moment. */
  facts: () => Promise<BroadcastFacts>;
  /**
   * Resolves once the text is in the session, rejects when it never got there. `assertStillWanted`
   * must be awaited right before every write; it rejects when the session no longer qualifies.
   */
  deliver: (sessionId: string, text: string, assertStillWanted: () => Promise<void>) => Promise<{ verified: boolean; targetBusy: boolean }>;
  /** Whether the chat history already holds this broadcast for the session: a retry after a Helm restart. */
  wasDelivered: (sessionId: string, originId: string) => boolean;
  /** Put the notice in the session's chat history. */
  record: (sessionId: string, text: string, originId: string) => Promise<void>;
  answerWithinMs?: number;
  now?: () => number;
}

type Outcome = { status: 'sent' } | { status: 'queued'; reason: BroadcastQueuedReason } | { status: 'failed'; error: string };

interface BroadcastProgress {
  preview: BroadcastPreview;
  outcomes: Map<string, Outcome>;
}

interface BroadcastRequest {
  text: string;
  at: number;
  /** Every delivery has ended. Until then the request must be remembered, or a retry would send twice. */
  finished: boolean;
  /** Settles when the call may answer. */
  answer: Promise<BroadcastProgress>;
}

export function noLongerRecipient(reason: BroadcastSkipReason): string {
  return `No longer a recipient: ${reason}`;
}

/** The chat-history origin of a broadcast. No device or desktop prefix: no surface holds a local bubble for it. */
export function broadcastOriginId(requestId: string): string {
  return `broadcast:${requestId}`;
}

export class BroadcastService {
  private readonly requests = new Map<string, BroadcastRequest>();
  private readonly now: () => number;

  constructor(private readonly deps: BroadcastDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Rejects when a session could not be checked: a shorter list would read as if it were complete. */
  async preview(): Promise<BroadcastPreview> {
    const { recipients, skipped, unknown } = await this.choose();
    if (unknown.length) throw new Error(SESSIONS_UNCHECKED);
    const counts: BroadcastSkipCounts = {};
    for (const { reason } of skipped) counts[reason] = (counts[reason] ?? 0) + 1;
    return { recipients, skipped: counts, skippedTotal: skipped.length };
  }

  /** A repeat of a request id joins the first send and reports how it stands now; it never sends again. */
  async send(input: unknown): Promise<BroadcastResult> {
    const { requestId, text } = parseBroadcastInput(input);
    let request = this.requests.get(requestId);
    if (request && request.text !== text) throw new Error('This requestId was already used for a different notice');
    if (!request) {
      this.forgetFinishedRequests();
      request = this.start(requestId, text);
      this.requests.set(requestId, request);
    }
    return resultOf(requestId, await request.answer);
  }

  private start(requestId: string, text: string): BroadcastRequest {
    const answer = this.run(requestId, text, () => { request.finished = true; }).catch((error: unknown) => {
      this.requests.delete(requestId); // failed before any delivery began, so a retry may start over
      throw error;
    });
    const request: BroadcastRequest = { text, at: this.now(), finished: false, answer };
    return request;
  }

  private async run(requestId: string, text: string, onFinished: () => void): Promise<BroadcastProgress> {
    const startedAt = Date.now();
    const preview = await this.preview();
    const outcomes = new Map<string, Outcome>();
    // In parallel: one session waiting out its startup or a compaction must not hold up the others.
    const all = Promise.all(preview.recipients.map(async ({ sessionId, name }) => {
      outcomes.set(sessionId, { status: 'queued', reason: 'sending' });
      const outcome = await this.sendOne(sessionId, text, broadcastOriginId(requestId));
      if (outcome.status === 'failed') logger.warn(`[Broadcast] Not delivered to ${name} (${sessionId}): ${outcome.error}`);
      outcomes.set(sessionId, outcome);
    })).then(onFinished);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, (this.deps.answerWithinMs ?? BROADCAST_ANSWER_WITHIN_MS) - (Date.now() - startedAt)); });
    logger.info(`[Broadcast] ${requestId}: ${preview.recipients.length} recipient(s), ${preview.skippedTotal} skipped`);
    await Promise.race([all, timeout]);
    clearTimeout(timer);
    return { preview, outcomes };
  }

  private async sendOne(sessionId: string, text: string, originId: string): Promise<Outcome> {
    try {
      if (this.deps.wasDelivered(sessionId, originId)) return { status: 'sent' };
      const { verified, targetBusy } = await this.deps.deliver(sessionId, text, () => this.assertStillRecipient(sessionId));
      // Only now: a history row means "delivered", and a retry after a restart skips on it.
      try {
        await this.deps.record(sessionId, text, originId);
      } catch (error) {
        logger.warn(`[Broadcast] Delivered to ${sessionId} but not recorded in its chat: ${error}`);
      }
      if (targetBusy) return { status: 'queued', reason: 'busy' };
      return verified ? { status: 'sent' } : { status: 'queued', reason: 'unconfirmed' };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The sessions are read after the facts, so nothing is awaited between this answer and the write it allows. */
  private async choose(): Promise<BroadcastChoice> {
    const facts = await this.deps.facts();
    return chooseBroadcastRecipients(this.deps.sessions(), facts);
  }

  private async assertStillRecipient(sessionId: string): Promise<void> {
    const { recipients, skipped, unknown } = await this.choose();
    if (recipients.some(recipient => recipient.sessionId === sessionId)) return;
    if (unknown.some(entry => entry.sessionId === sessionId)) throw new Error(SESSIONS_UNCHECKED);
    const reason = skipped.find(entry => entry.sessionId === sessionId)?.reason;
    throw new Error(reason ? noLongerRecipient(reason) : 'The session has closed');
  }

  /** Oldest first, and only to make room for a new one. */
  private forgetFinishedRequests(): void {
    for (const [id, { at, finished }] of this.requests) {
      if (finished && (this.now() - at > REQUEST_TTL_MS || this.requests.size >= MAX_REQUESTS)) this.requests.delete(id);
    }
  }
}

function parseBroadcastInput(input: unknown): { requestId: string; text: string } {
  const { requestId, text } = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (typeof text !== 'string' || !text.trim()) throw new Error('The notice is empty');
  if (typeof requestId !== 'string' || !/^[\w-]{8,100}$/.test(requestId)) {
    throw new Error('requestId must be 8 to 100 letters, digits, "-" or "_"');
  }
  return { requestId, text };
}

function resultOf(requestId: string, { preview, outcomes }: BroadcastProgress): BroadcastResult {
  const result: BroadcastResult = {
    requestId, sent: [], queued: [], failed: [], skipped: { ...preview.skipped }, skippedTotal: preview.skippedTotal,
  };
  for (const { sessionId, name } of preview.recipients) {
    const outcome = outcomes.get(sessionId)!;
    if (outcome.status === 'sent') result.sent.push({ sessionId, name });
    else if (outcome.status === 'queued') result.queued.push({ sessionId, name, reason: outcome.reason });
    else result.failed.push({ sessionId, name, error: outcome.error });
  }
  return result;
}
