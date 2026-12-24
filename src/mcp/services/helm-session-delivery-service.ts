import { logger } from '../../utils/logger.js';
import { ADHOC_ROLE_ID } from '../../session/role-manager.js';
import { fillTemplate } from '../../config/template-placeholders.js';
import { assertSessionWritable } from '../../session/frozen.js';
import { randomUUID } from 'node:crypto';
import type { ConfigLoader } from '../../config/loader.js';
import type { SessionManager } from '../../session/manager.js';
import type { PtyManager } from '../../session/pty-manager.js';
import type { SessionInfo, UserPromptSource } from '../../types/session.js';
import { contextLevel, factoryContextLimitsFor, resolveContextLimits } from '../../session/context-limits.js';
import type { Factory } from '../../types/factory.js';
import type { DeliveryGuard } from '../../session/delivery-context.js';
import { deliverPromptSequenceToSession, getDeliveryVerifyDelayMs } from '../../session/sequence-delivery.js';
import { buildHelmMsgDirective, buildHelmMsgEnvelope, buildUserNotice } from '../../session/intersession-directive.js';
import type { ReminderDeliveryFn } from '../../session/reminder-delivery.js';
import { isMobileSessionId } from '../../mobile/mobile-identity.js';
import { resolveMobileShareInputPath } from '../../mobile/mobile-share-inbox.js';
import { formatSenderTag } from '../../session/api/api-prompt.js';
import { getApiSessionHost } from '../../session/api/api-session-host.js';
import { getComfyUiSessionHost } from '../../session/comfyui/comfyui-session-host.js';
import type { DeliveryVerificationResult } from '../../session/delivery-verification.js';
import {
  MESSAGE_FLIGHT_REPLY_WINDOW_MS,
  getMessageFlightTimeoutMs,
  type SessionMessageFlight,
} from '../../session/message-flight.js';
import { buildTranscriptResumePrompt, writeStrippedTranscript } from '../../session/transcript-strip.js';
import { pendingStartup, scheduleSessionReloadPrompt } from '../../session/session-reload-prompt.js';
import {
  CHOICE_POLL_MS, ChoicePromptOpenError, isChoicePromptOpen, isWaitingAtChoicePrompt, SESSION_CHOICE_WAIT_MS, USER_CHOICE_WAIT_MS, type ChoicePromptPolicy,
} from '../../session/choice-prompt-hold.js';
import { promptTimerStamp } from '../../session/prompt-staleness.js';
import { noLongerRecipient } from '../../session/broadcast-service.js';
import { lostAtPromptReason } from '../../session/startup-prompt-routing.js';
import { CliExitedError, isShowingStartupPrompt, isStartupPromptLeftToUser, STARTUP_PROMPT_POLL_MS, startupPromptRefusal } from '../../session/startup-prompt-gate.js';
import { parseSequence } from '../../input/sequence-parser.js';
import {
  buildLargeTextTempFileNotice,
  shouldSendLargeTextAsTempFile,
  writeLargeTextTempFile,
} from '../../session/large-text-temp-file.js';

/** Four Escs, spaced so the CLI reads each as its own key. */
const STOP_ESC_BURST = '{Esc}{Wait 150}{Esc}{Wait 150}{Esc}{Wait 150}{Esc}';
const DEFAULT_CLEAR_SETTLE_DELAY_MS = 1500;
const DEFAULT_CLEAR_COMMAND = '/clear';
const API_COMPACT_COMMAND = '/compact {instruction}{Enter}';

/** Advisory returned by worker-control actions — CLIs process clear/compact/export asynchronously. */
const ACTION_WAIT_NOTE =
  'Command delivered. The CLI may take up to ~1 minute to finish — wait before reading its output.';

const IDLE_WAIT_NOTE =
  'Queued: the command is sent once the session has been quiet for 10s (Esc first if still busy after 2 min). End your turn now if this is your own session; after that the CLI may take up to ~1 minute to finish.';

/**
 * Directive appended to every enveloped inter-session message — now shared
 * with the hook-injected form (src/session/intersession-directive.ts), so
 * both delivery paths carry the same rules.
 */
const buildNonBlockingDirective = buildHelmMsgDirective;

/**
 * Flatten a verification result into the caller-facing delivery outcome.
 *
 * The status and retry count travel back to the sending LLM so an unattended
 * caller can tell "the CLI is working on it" from "it never got sent" instead of
 * moving on behind a bare boolean.
 */
function summarizeDelivery(
  verification: DeliveryVerificationResult | undefined,
): { verified: boolean; deliveryStatus: string; retryCount: number; codexBusySubmitRecoverySent: boolean } {
  if (!verification) {
    return { verified: true, deliveryStatus: 'unverified', retryCount: 0, codexBusySubmitRecoverySent: false };
  }
  const verified = verification.status === 'confirmed' || verification.status === 'retry_confirmed';
  return {
    verified,
    deliveryStatus: verification.status,
    retryCount: verification.retryCount,
    codexBusySubmitRecoverySent: verification.codexBusySubmitRecoverySent ?? false,
  };
}

function getClearSettleDelayMs(): number {
  const configured = process.env.HELM_CLEAR_SETTLE_DELAY_MS;
  if (configured === undefined) return DEFAULT_CLEAR_SETTLE_DELAY_MS;
  const parsed = Number(configured);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CLEAR_SETTLE_DELAY_MS;
}

/**
 * Handles inter-session text delivery via PTY stdin.
 * Wraps messages in [HELM_MSG] envelopes unless the recipient CLI disables preamble.
 */
/**
 * The slice of HandoverDelivery this service needs: arm a note, and hold other
 * messages back until it has been pasted.
 */
export interface HandoverArming {
  arm(sessionId: string, text: string, opts?: { floorMs?: number; escRetry?: boolean }): void;
  /** `arm` for the note of `command`: held from now on, dropped when the command fails. */
  armFor(
    sessionId: string,
    text: string,
    command: (onWaiting: () => void, onAnswered: () => void) => Promise<void>,
    opts?: { floorMs?: number; escRetry?: boolean },
  ): Promise<void>;
  isPending(sessionId: string): boolean;
  whenSettled(sessionId: string): Promise<void>;
  /** Queue a compact until the session falls quiet (Esc at the ceiling). */
  runWhenIdle(sessionId: string, run: () => Promise<void>): void;
}

/** Longest a quick compact counts as in flight before the safety net clears it: its /clear alone may wait at a prompt. */
export const QUICK_COMPACT_IN_FLIGHT_MAX_MS = USER_CHOICE_WAIT_MS + 5 * 60_000;

type SendInputOptions = { senderSessionId?: string; senderSessionName?: string; impliedSubmit?: boolean; verify?: boolean };
type SendInputResult = { ok: true; verified: boolean; deliveryStatus: string; retryCount: number; codexBusySubmitRecoverySent: boolean };
type SendTextOptions = { senderSessionId?: string; senderSessionName?: string; expectsResponse?: boolean; userPromptSource?: UserPromptSource; comfyProfileId?: string; comfyImageSizeId?: string; comfyInputImagePath?: string; comfyInputAttachmentIds?: string[]; source?: 'desktop'; walkthrough?: import('../../types/walkthrough.js').WalkthroughContext;
  /** Helm's own word, whoever it names as sender: nobody resends it, so at an open prompt it waits long while the caller goes on. */
  notice?: true };
type SendTextResult = { ok: true; preambleUsed: boolean; verified: boolean; deliveryStatus: string; retryCount: number; codexBusySubmitRecoverySent: boolean } & TargetBusyReport;

/** A compaction this soon after the last one, with the context still green, has nothing left to save. */
export const RECENT_CLI_COMPACT_MS = 5 * 60_000;

/** What a caller is told when its compaction is answered as already done. */
const ALREADY_COMPACTED_NOTE = 'Compacted: the context is fresh. Continue the work.';

/** What a sender learns about the recipient's turn at the moment it sent. */
interface TargetBusyReport {
  targetBusy: boolean;
  cliType: string;
  busyHint?: string;
}

const BUSY_HINT = 'Target was mid-turn: your message is queued and runs after its current turn. '
  + 'Do not resend. If it is still unsubmitted once the target goes idle (e.g. a Codex composer), '
  + 'send session_send_input "{Enter}".';

/** `isApiTool`: Helm's own loop queues input and never leaves it unsent, so no {Enter} advice. */
function reportTargetBusy(session: SessionInfo, isApiTool: boolean): TargetBusyReport {
  const targetBusy = session.activityLevel === 'active';
  return { targetBusy, cliType: session.cliType, ...(targetBusy && !isApiTool ? { busyHint: BUSY_HINT } : {}) };
}

/** Text that would arrive as nothing: blank, or only key tokens like {Enter}. */
function isEmptyMessage(text: string): boolean {
  return !text.replace(/\{[A-Za-z+ ]+(?: \d+)?\}/g, '').trim();
}

/** How much of a dropped message its sender is shown, to recognise it by. */
const DROPPED_TEXT_START = 80;

/** How long a phone's call stays open while its message waits at a prompt. */
const PHONE_ANSWER_MS = 10_000;

function isFromUser(options: SendTextOptions | undefined): boolean {
  return options?.source === 'desktop' || Boolean(options?.senderSessionId && isMobileSessionId(options.senderSessionId));
}

export class HelmSessionDeliveryService {
  private reminderDelivery?: ReminderDeliveryFn;
  /** Renderer-side flight gate; resolving it releases the held PTY paste. */
  private messageFlightSink?: (flight: SessionMessageFlight) => Promise<void> | void;
  /** Ordered pair → last send time, for reverse-direction reply detection. */
  private lastDirectionAt = new Map<string, number>();
  /** Per-session tail of messages held behind a pending handover, in arrival order. */
  private readonly startupChat = new WeakMap<SessionInfo, Promise<void>>();
  private heldBehindHandover = new Map<string, Promise<unknown>>();

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly ptyManager: PtyManager,
    private readonly configLoader: ConfigLoader,
    private handover?: HandoverArming,
  ) {}

  /**
   * Late-bind the handover sink.
   *
   * HandoverDelivery needs the StateDetector, which is wired after the MCP
   * services are built. A setter keeps that ordering out of an already
   * ten-argument constructor chain.
   */
  /** Late-bound: a member's factory, whose own amber/red limits win over the CLI type's. */
  setFactoryLookup(lookup: (factoryId: string) => Factory | null): void {
    this.factoryLookup = lookup;
  }
  private factoryLookup: ((factoryId: string) => Factory | null) | null = null;

  setHandoverDelivery(handover: HandoverArming): void {
    this.handover = handover;
  }

  /** Late-bind the compaction snapshot (HookTracker): a Quick Compact's /clear fires no PreCompact. */
  setCompactSnapshot(snapshot: (sessionId: string) => void): void {
    this.compactSnapshot = snapshot;
  }
  private compactSnapshot?: (sessionId: string) => void;
  /** Sessions with a compaction queued behind their idle wait. */
  private readonly compactsPending = new Set<string>();
  /** Quick compacts from call until their reload prompt has landed (clear, then reload, both touch the cache clock). */
  private readonly quickCompactsInFlight = new Set<string>();

  /**
   * Late-bind the G9 reminder-delivery resolver used by the ContextInjector.
   *
   * For the `helmMsgRules` reminder: 'pty' prepends the directive as today;
   * 'hook' skips it — the recipient's hook supplies the same rules
   * out-of-band the moment the message is submitted; 'off' suppresses it on
   * both paths. No resolver wired = prepend, byte-identical to pre-G4.
   */
  setReminderDelivery(reminderDelivery: ReminderDeliveryFn): void {
    this.reminderDelivery = reminderDelivery;
  }

  /** Late-bind who a recipient asks (escalationOf); unset or null = interactive wording. */
  setEscalation(escalation: (session: SessionInfo) => string | null): void {
    this.escalation = escalation;
  }
  private escalation?: (session: SessionInfo) => string | null;

  /** Late-bind the session's chat: where the user finds a message of theirs that was given up. */
  setChatLine(postLine: (sessionId: string, text: string) => Promise<unknown>): void {
    this.postChatLine = postLine;
  }
  private postChatLine?: (sessionId: string, text: string) => Promise<unknown>;

  /**
   * Late-bind the renderer flight gate (Session List envelope animation).
   *
   * The sink's promise resolves when the renderer acks the landing; this
   * service races it against HELM_MESSAGE_FLIGHT_TIMEOUT_MS so delivery
   * proceeds even with no renderer attached.
   */
  setMessageFlightSink(sink: (flight: SessionMessageFlight) => Promise<void> | void): void {
    this.messageFlightSink = sink;
  }

  /**
   * Broadcast the flight and hold the paste until it lands (or times out).
   *
   * A message is a "reply" when the reverse direction was seen inside the
   * reply window — replies to replies included, since every exchange keeps
   * refreshing the pair in both directions.
   */
  private async runMessageFlight(
    session: SessionInfo,
    options: { senderSessionId?: string; senderSessionName?: string; expectsResponse?: boolean },
  ): Promise<void> {
    if (!this.messageFlightSink) return;
    const senderSessionId = options.senderSessionId!;
    const now = Date.now();
    const reverseAt = this.lastDirectionAt.get(`${session.id}\u0000${senderSessionId}`) ?? Number.NEGATIVE_INFINITY;
    const isReply = now - reverseAt <= MESSAGE_FLIGHT_REPLY_WINDOW_MS;
    this.lastDirectionAt.set(`${senderSessionId}\u0000${session.id}`, now);

    const flight: SessionMessageFlight = {
      flightId: randomUUID(),
      senderSessionId,
      senderSessionName: options.senderSessionName!,
      recipientSessionId: session.id,
      recipientName: session.name,
      expectsResponse: options.expectsResponse ?? false,
      isReply,
    };

    try {
      await Promise.race([
        Promise.resolve(this.messageFlightSink(flight)),
        new Promise<void>(resolve => { setTimeout(resolve, getMessageFlightTimeoutMs()); }),
      ]);
    } catch (error) {
      // The animation is decoration; delivery must survive a broken renderer.
      logger.warn(`[HelmSessionDelivery] Message flight ${flight.flightId} failed: ${error}`);
    }
  }

  /**
   * Queue a send behind the session's pending handover.
   *
   * A message pasted mid-compaction resets the silence the handover waits on,
   * and during a quick compact it can land before the /clear and be wiped with
   * the old context. Held messages run after the handover in arrival order;
   * the caller is answered at once so a phone or MCP client never times out on
   * a compaction that can take minutes. Returns null when nothing is held.
   * `onFailed` hears of a send that failed or was dropped with the queue.
   */
  private holdBehindHandover(
    sessionId: string,
    send: () => Promise<unknown>,
    joinQueue: boolean,
    onFailed?: (error: unknown) => void,
  ): { ok: true; preambleUsed: false; verified: false; deliveryStatus: 'held-for-handover'; retryCount: 0; codexBusySubmitRecoverySent: false } | null {
    // A released message is the queue's own head: it may only re-wait on a
    // handover armed since, never on the tail it is part of.
    const tail = joinQueue ? this.heldBehindHandover.get(sessionId) : undefined;
    if (!tail && !this.handover?.isPending(sessionId)) return null;
    const next = (tail ?? this.handover!.whenSettled(sessionId))
      .then(send)
      .catch((error: unknown) => {
        logger.warn(`[HelmSessionDelivery] Held message for ${sessionId} failed after handover: ${error}`);
        onFailed?.(error);
        // As in afterStartup: only the bare shell is left, so the rest of the queue must not run.
        if (error instanceof CliExitedError) throw error;
      })
      .finally(() => {
        if (this.heldBehindHandover.get(sessionId) === next) this.heldBehindHandover.delete(sessionId);
      });
    next.catch(() => undefined);
    this.heldBehindHandover.set(sessionId, next);
    logger.info(`[HelmSessionDelivery] Holding message for ${sessionId} until its handover is pasted`);
    return { ok: true, preambleUsed: false, verified: false, deliveryStatus: 'held-for-handover', retryCount: 0, codexBusySubmitRecoverySent: false };
  }

  /** A user turn from the desktop Chat pane; CLI recipients reply into that same pane. */
  async sendDesktopChatTextToSession(
    sessionRef: string,
    text: string,
  ): Promise<{ ok: true; preambleUsed: boolean; verified: boolean; deliveryStatus: string; retryCount: number; codexBusySubmitRecoverySent: boolean } & TargetBusyReport> {
    return this.sendTextToSession(sessionRef, text, { source: 'desktop', expectsResponse: true });
  }

  /**
   * Send text to a session's PTY with optional [HELM_MSG] envelope.
   * The envelope carries sender metadata and reply-routing instructions.
   */
  async sendTextToSession(
    sessionRef: string,
    text: string,
    options?: SendTextOptions,
  ): Promise<SendTextResult> {
    const target = this.findSession(sessionRef);
    if (!target) return this.sendText(sessionRef, text, options, true);
    const send = () => this.sendText(target.id, text, options, true);
    if (isFromUser(options)) {
      const sent = this.afterStartup(target, send);
      // Out here, not where it is written: a message queued behind the one that failed is never written.
      sent.catch((error: unknown) => {
        if (lostAtPromptReason(error)) this.postUndelivered(target.id, text, error);
      });
      return options?.source === 'desktop' ? sent : this.answerWhileWaiting(target, sent, PHONE_ANSWER_MS);
    }
    if (options?.notice) return this.answerWhileWaiting(target, this.afterStartupUnlessLeftToUser(target, send, USER_CHOICE_WAIT_MS), 0);
    return this.afterStartupUnlessLeftToUser(target, send, SESSION_CHOICE_WAIT_MS);
  }

  /** The user may have closed the pane or the phone minutes ago: the session's chat keeps their words. */
  private postUndelivered(sessionId: string, text: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    void this.postChatLine?.(sessionId, `[Helm] ${reason}.\n\nYour message:\n${text}`)
      .catch((failure: unknown) => logger.warn(`[HelmSessionDelivery] Could not post the undelivered message of ${sessionId}: ${failure}`));
  }

  /** A session that was told "held" hears here that nothing came of it. One that is gone has only the log line. */
  private tellSenderOfDrop(target: SessionInfo, senderSessionId: string | undefined, text: string, error: unknown): void {
    const sender = senderSessionId ? this.sessionManager.getSession(senderSessionId) : null;
    if (!sender) return;
    // Any reason, not only an open prompt (lostAtPromptReason): the session may have been closed meanwhile.
    const reason = error instanceof Error ? error.message : String(error);
    const start = text.slice(0, DROPPED_TEXT_START).replace(/\s+/g, ' ').trim();
    const notice = `Your held message to ${target.name} (${target.id}) did not go through. Reason: ${reason}. It began: "${start}"`;
    // Quoted, so no {Enter} in it may become a key.
    this.sendTextToSession(sender.id, notice.replace(/{/g, '(').replace(/}/g, ')'), { senderSessionId: 'helm', senderSessionName: 'Helm', notice: true })
      .catch((failure: unknown) => logger.warn(`[HelmSessionDelivery] Could not tell ${sender.id} of its dropped message: ${failure}`));
  }

  /**
   * Answer the caller with `held-for-prompt` once the session's messages have waited `afterMs` at a prompt; the
   * message goes on waiting. A phone's call would time out, and a Helm notice may run inside another tool call.
   */
  private async answerWhileWaiting(target: SessionInfo, sent: Promise<SendTextResult>, afterMs: number): Promise<SendTextResult> {
    const answer = onceWaitedAtChoicePrompt(target.id, afterMs);
    let answered = false;
    sent.catch((error: unknown) => {
      if (answered) logger.warn(`[HelmSessionDelivery] Message for ${target.id} was dropped after it waited at a prompt: ${error}`);
    });
    try {
      return await Promise.race([sent, answer.waited.then((): SendTextResult => {
        answered = true;
        return {
          ok: true, preambleUsed: false, verified: false, deliveryStatus: 'held-for-prompt', retryCount: 0,
          codexBusySubmitRecoverySent: false, ...reportTargetBusy(target, false),
        };
      })]);
    } finally {
      answer.stop();
    }
  }

  /**
   * A session's message takes its place behind the first prompt too, but never waits for a person: once the
   * startup prompt is left to the user it is refused, as a sender that hangs for hours cannot act on it.
   */
  private async afterStartupUnlessLeftToUser<T>(target: SessionInfo, send: () => Promise<T>, choiceWaitMs: number): Promise<T> {
    const refusal = () => new Error(startupPromptRefusal(target));
    if (isStartupPromptLeftToUser(target)) throw refusal();
    let state: 'queued' | 'sending' | 'refused' = 'queued';
    const queued = this.afterStartup(target, async () => {
      // A resume registers no start-up to wait for, so the prompt Helm is answering is waited out here.
      while (isShowingStartupPrompt(target) && !isStartupPromptLeftToUser(target) && this.sessionManager.getSession(target.id) === target) {
        await new Promise<void>(resolve => { setTimeout(resolve, STARTUP_PROMPT_POLL_MS); });
      }
      if (state === 'refused' || isStartupPromptLeftToUser(target)) throw refusal();
      state = 'sending';
      return send();
    });
    // The first prompt may be held for as long as the user takes; the sender hears of it now.
    let timer: ReturnType<typeof setInterval> | undefined;
    const leftToUser = new Promise<never>((_resolve, reject) => {
      timer = setInterval(() => {
        if (state !== 'queued' || !isStartupPromptLeftToUser(target)) return;
        state = 'refused';
        reject(refusal());
      }, STARTUP_PROMPT_POLL_MS);
    });
    // Nor for as long as a message queued ahead of it may wait at a prompt opened since.
    const choice = onceWaitedAtChoicePrompt(target.id, choiceWaitMs);
    const stuckBehind = choice.waited.then(() => {
      if (state !== 'queued') return queued;
      state = 'refused';
      throw new ChoicePromptOpenError(target.name, false);
    });
    try {
      return await Promise.race([queued, leftToUser, stuckBehind]);
    } finally {
      clearInterval(timer);
      choice.stop();
    }
  }

  /** Run a send now, or in order behind the session's startup. */
  private async afterStartup<T>(target: SessionInfo, send: () => Promise<T>): Promise<T> {
    const wait = this.startupChat.get(target) ?? pendingStartup(target);
    if (!wait) return send();
    // Pin the original process and serialize the entire send, including
    // submit verification. A failed turn must not strand later messages.
    const result = wait.then(() => {
      if (this.sessionManager.getSession(target.id) !== target) {
        throw new Error(`Session closed during startup: ${target.id}`);
      }
      return send();
    });
    // But one whose CLI quit leaves the bare shell: what is queued behind it must not run there.
    const tail = result.then(() => undefined, (error: unknown) => {
      if (error instanceof CliExitedError) throw error;
    });
    tail.catch(() => undefined);
    this.startupChat.set(target, tail);
    try {
      return await result;
    } finally {
      if (this.startupChat.get(target) === tail) this.startupChat.delete(target);
    }
  }

  /**
   * One copy of a user broadcast (docs/broadcast.md). Unlike a chat turn it resolves only once the
   * text is in the session, even behind a handover: the caller writes chat history on it.
   * It leaves lastUserPromptAt alone, because that stamp settles an open factory_ask question.
   */
  async sendNoticeToSession(
    sessionId: string,
    text: string,
    assertStillWanted: () => Promise<void>,
  ): Promise<{ verified: boolean; targetBusy: boolean }> {
    const target = this.findSession(sessionId);
    if (!target) throw new Error(`Session not found: ${sessionId}`);
    let written = false;
    const guard = { check: assertStillWanted, onTextWritten: () => { written = true; } };
    try {
      return await this.afterStartup(target, () => new Promise((resolve, reject) => {
        const send = () => this.deliverNotice(target, text, guard).then(resolve);
        if (!this.holdBehindHandover(target.id, send, true, reject)) send().catch(reject);
      }));
    } catch (error) {
      // Only out here: the queues above must see the error, since a CLI that quit stops them.
      if (!written) throw error;
      logger.warn(`[HelmSessionDelivery] Notice is in ${target.id} but was not submitted: ${error}`);
      return { verified: false, targetBusy: false };
    }
  }

  private async deliverNotice(
    session: SessionInfo,
    text: string,
    guard: DeliveryGuard,
  ): Promise<{ verified: boolean; targetBusy: boolean }> {
    // Refused here because the delivery gate would hold the text until someone answers.
    if (isShowingStartupPrompt(session)) throw new Error(noLongerRecipient('atPrompt'));
    const entry = this.configLoader.getCliTypeEntry(session.cliType);
    const body = !entry?.api && shouldSendLargeTextAsTempFile(entry?.largeTextAsTempFile, text)
      ? buildLargeTextTempFileNotice(writeLargeTextTempFile(text, 'broadcast'), 'notice')
      : text;
    // Read before delivery: the paste itself turns the dot green.
    const targetBusy = session.activityLevel === 'active';
    const verification = await deliverPromptSequenceToSession({
      sessionId: session.id,
      text: buildUserNotice(body),
      literal: true,
      guard,
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      origin: 'user',
      verifyDelivery: { label: 'user notice', delayMs: getDeliveryVerifyDelayMs(), retrySubmit: true },
    });
    this.sessionManager.updateSession(session.id, promptTimerStamp(session, Date.now()));
    return { verified: summarizeDelivery(verification).verified, targetBusy };
  }

  private async sendText(
    sessionRef: string,
    text: string,
    options: SendTextOptions | undefined,
    mayHold: boolean,
  ): Promise<SendTextResult> {
    const session = this.findSession(sessionRef);
    if (!session) {
      throw new Error(`Session not found: ${sessionRef}`);
    }
    if (!this.ptyManager.has(session.id)) {
      throw new Error(`Session PTY is not running: ${session.id}`);
    }
    const desktopOrigin = options?.source === 'desktop';
    if (!desktopOrigin && (!options?.senderSessionId || !options?.senderSessionName)) {
      throw new Error('senderSessionId and senderSessionName are required — anonymous messages are not allowed');
    }
    if (!desktopOrigin && session.id === options?.senderSessionId) {
      throw new Error('Cannot send a message from a session to itself — sender and receiver must be different sessions');
    }
    assertSessionWritable(session);
    // Its submit would answer the prompt; Claude's folder trust answers "No, exit" and the CLI quits.
    if (isShowingStartupPrompt(session)) throw new Error(startupPromptRefusal(session));
    const held = this.holdBehindHandover(session.id, () => this.sendText(sessionRef, text, options, false), mayHold,
      // Its sender is answered below, so whatever goes wrong later reaches the user only here.
      error => {
        if (isFromUser(options)) this.postUndelivered(session.id, text, error);
        else if (!options?.notice) this.tellSenderOfDrop(session, options?.senderSessionId, text, error);
      });
    if (held) return { ...held, ...reportTargetBusy(session, false) };
    const hasComfyImageInput = Boolean(options?.comfyInputImagePath || options?.comfyInputAttachmentIds?.length);
    if (isEmptyMessage(text) && !(session.comfyUiTool && hasComfyImageInput)) {
      throw new Error('text is empty — session_send_text delivers a message; use session_send_input for bare keys like {Enter}');
    }

    if (options?.comfyInputImagePath && !session.comfyUiTool) {
      throw new Error('comfyInputImagePath is only valid for a ComfyUI session');
    }
    if (options?.comfyInputAttachmentIds && !session.comfyUiTool) {
      throw new Error('comfyInputAttachmentIds is only valid for a ComfyUI session');
    }

    if (session.comfyUiTool) {
      let comfyInputImagePath: string | undefined;
      const comfyInputAttachmentIds = options?.comfyInputAttachmentIds ?? [];
      if (comfyInputAttachmentIds.some(id => typeof id !== 'string' || !id.trim())) {
        throw new Error('ComfyUI reference image ids must be non-empty strings');
      }
      if (options?.comfyInputImagePath) {
        if (!isMobileSessionId(options.senderSessionId)) {
          throw new Error('ComfyUI image paths from session_send_text are accepted only from a paired phone');
        }
        if (text.trim() === '/cancel') throw new Error('Do not attach an image to a ComfyUI cancellation request');
        comfyInputImagePath = resolveMobileShareInputPath(options.comfyInputImagePath);
      }
      if (text.trim() === '/cancel' && (comfyInputImagePath || comfyInputAttachmentIds.length > 0)) {
        throw new Error('Do not attach images to a ComfyUI cancellation request');
      }
      if (!text.trim() && !comfyInputImagePath && comfyInputAttachmentIds.length === 0) {
        throw new Error('Enter a prompt or attach a reference image');
      }
      if (!desktopOrigin) await this.runMessageFlight(session, options);
      if (text.trim() === '/cancel') {
        const cancelled = await getComfyUiSessionHost().cancel(session.id);
        if (!cancelled) throw new Error('This ComfyUI session has no active generation to cancel');
      } else {
        // Only a local session needs telling: a phone already sees the chat.
        const requesterSessionId = options.senderSessionId && this.sessionManager.getSession(options.senderSessionId)
          ? options.senderSessionId
          : undefined;
        getComfyUiSessionHost().submit(
          session.id, text, options.comfyProfileId, options.comfyImageSizeId, requesterSessionId, comfyInputImagePath, comfyInputAttachmentIds,
        );
      }
      const submittedAt = Date.now();
      const userPromptSource = options.userPromptSource ?? (desktopOrigin ? 'chat' : undefined);
      this.sessionManager.updateSession(session.id, {
        ...promptTimerStamp(session, submittedAt),
        ...(userPromptSource ? { lastUserPromptAt: submittedAt, lastUserPromptSource: userPromptSource } : {}),
      });
      return { ok: true, preambleUsed: false, verified: true, deliveryStatus: 'accepted', retryCount: 0, codexBusySubmitRecoverySent: false, ...reportTargetBusy(session, true) };
    }

    // Determine if recipient wants the Helm preamble
    const recipientEntry = this.configLoader.getCliTypeEntry(session.cliType);
    // An API tool is not a CLI agent: Helm posts its answer to chat itself, so
    // reply routing is noise. Session senders still get a sender tag; desktop
    // Chat gets the original user text without one.
    const isApiTool = Boolean(recipientEntry?.api);
    // Validated above: every non-desktop send names its sender session.
    const sender = desktopOrigin
      ? { id: 'desktop', name: 'Desktop Chat' }
      : { id: options.senderSessionId!, name: options.senderSessionName! };
    const mobileOrigin = isMobileSessionId(sender.id);
    // Read before delivery: the paste itself turns the dot green.
    const busyReport = reportTargetBusy(session, isApiTool);
    const usePreamble = !isApiTool && (desktopOrigin || (recipientEntry?.helmPreambleForInterSession ?? true));
    let deliveryText = isApiTool && !mobileOrigin && !desktopOrigin
      ? formatSenderTag({
        sessionId: sender.id,
        sessionName: sender.name,
        awaitingReply: options.expectsResponse ?? false,
      }) + text
      : text;
    // The temp-file redirect exists because big PTY pastes break TUIs. An API tool
    // has no paste limit (the text goes straight into its message), so it always
    // gets the text inline — no file for the model to fetch, none to clean up.
    if (!isApiTool && shouldSendLargeTextAsTempFile(recipientEntry?.largeTextAsTempFile, text)) {
      const tempFilePath = writeLargeTextTempFile(text, 'session-send-text');
      deliveryText = buildLargeTextTempFileNotice(tempFilePath, 'session_send_text payload');
      logger.info(`[HelmSessionDelivery] Wrote large session_send_text payload to temp file for ${session.id}: ${tempFilePath}`);
    }

    if (isApiTool && options.walkthrough) {
      deliveryText = buildHelmMsgEnvelope(sender, false, 'desktop', options.walkthrough) + deliveryText;
    }

    let deliveryVerification: DeliveryVerificationResult | undefined;
    const fromUser = isFromUser(options);
    // A session's message released from a handover queue was already answered: its sender hears of no refusal.
    const choiceWaitMs = fromUser || options.notice || !mayHold ? USER_CHOICE_WAIT_MS : SESSION_CHOICE_WAIT_MS;
    const deliver = async (message: string): Promise<DeliveryVerificationResult | undefined> => {
      return deliverPromptSequenceToSession({
        sessionId: session.id,
        text: message,
        ptyManager: this.ptyManager,
        sessionManager: this.sessionManager,
        configLoader: this.configLoader,
        origin: fromUser ? 'user' : 'system',
        choicePrompt: { limitMs: choiceWaitMs },
        verifyDelivery: {
          label: 'inter-session message',
          delayMs: getDeliveryVerifyDelayMs(),
          retrySubmit: true,
        },
      });
    };

    // Fly the envelope before any bytes reach the composer — the paste is
    // held until the renderer acks the landing (or the timeout releases it).
    if (!desktopOrigin) await this.runMessageFlight(session, options);

    if (usePreamble) {
      // Send with [HELM_MSG] envelope
      const envelope = buildHelmMsgEnvelope(sender, options.expectsResponse ?? false, desktopOrigin ? 'desktop' : undefined, options.walkthrough);
      // Envelope JSON braces will be smart-escaped by escapeUnrecognizedBraces
      // (unrecognized brace groups get {{/}}), while user text tokens like {Send}
      // are preserved since they are recognized tokens.
      //
      // Frame, payload and directive are concatenated with no separator, so the
      // documented "[HELM_MSG]{json}" opening and the user text stay byte-exact
      // for existing envelope parsers.
      //
      // They are deliberately NOT split with {Wait} tokens: a wait forces the
      // sequence executor to flush, turning one message into three PTY writes —
      // three bracketed pastes into the recipient's composer, each one a chance
      // for a full-screen TUI to still be ingesting when the submit lands. Same
      // bytes, one race instead of three.
      // G9 reminder delivery: pty prepends the directive as today (the
      // no-hooks default, byte-identical); hook leaves it to the recipient's
      // own injection; off drops it entirely. One message never carries both
      // forms — both sides resolve from the same fn and settings.
      const channel = this.reminderDelivery
        ? (await this.reminderDelivery(session, 'helmMsgRules')).channel
        : 'pty';
      const directive = channel === 'pty'
        ? buildNonBlockingDirective(sender.id, desktopOrigin ? 'desktop' : undefined, this.escalation?.(session) ?? null)
        : '';
      const message = `${envelope}${deliveryText}${directive}`;

      deliveryVerification = await deliver(message);
    } else {
      // Send plain text only — no envelope. Smart escaping handles both tokens and literals.
      deliveryVerification = await deliver(deliveryText);
    }

    if (deliveryVerification && deliveryVerification.status !== 'confirmed' && deliveryVerification.status !== 'retry_confirmed') {
      logger.warn(`[HelmSessionDelivery] Delivery verification for ${session.id}: ${deliveryVerification.status} (${deliveryVerification.detail})`);
    }
    // A message is a prompt — it re-arms a dormant session even when its CLI
    // has no UserPromptSubmit hook to say so.
    const submittedAt = Date.now();
    const userPromptSource = options.userPromptSource ?? (desktopOrigin ? 'chat' : undefined);
    this.sessionManager.updateSession(session.id, {
      ...promptTimerStamp(session, submittedAt),
      ...(userPromptSource ? { lastUserPromptAt: submittedAt, lastUserPromptSource: userPromptSource } : {}),
    });

    const codexBusySubmitRecoverySent = deliveryVerification?.codexBusySubmitRecoverySent ?? false;
    const deliveryBusyReport = codexBusySubmitRecoverySent
      ? { ...busyReport, busyHint: 'Target was mid-turn and the Codex submit fallback was sent. Check the terminal before retrying.' }
      : busyReport;
    return { ok: true, preambleUsed: usePreamble, ...summarizeDelivery(deliveryVerification), ...deliveryBusyReport };
  }

  /**
   * Send sequence-style terminal input to a session's PTY without HELM_MSG envelope.
   * Used for TUI navigation: Esc, Tab, arrows, Ctrl combos, waits, and literal text.
   */
  async sendInputToSession(
    sessionRef: string,
    sequence: string,
    options?: SendInputOptions,
  ): Promise<SendInputResult> {
    return this.sendInput(sessionRef, sequence, options, true);
  }

  private async sendInput(
    sessionRef: string,
    sequence: string,
    options: SendInputOptions | undefined,
    mayHold: boolean,
  ): Promise<SendInputResult> {
    const session = this.findSession(sessionRef);
    if (!session) {
      throw new Error(`Session not found: ${sessionRef}`);
    }
    if (!this.ptyManager.has(session.id)) {
      throw new Error(`Session PTY is not running: ${session.id}`);
    }
    if (!options?.senderSessionId || !options?.senderSessionName) {
      throw new Error('senderSessionId and senderSessionName are required — anonymous input is not allowed');
    }
    if (session.id === options.senderSessionId) {
      throw new Error('Cannot send input from a session to itself — sender and receiver must be different sessions');
    }
    if (session.comfyUiTool) {
      throw new Error('ComfyUI sessions accept prompts through chat; terminal input is disabled.');
    }
    // The paired phone's Terminal is interactive. Chat and agent submissions stay gated.
    const directTerminal = isMobileSessionId(options.senderSessionId);
    if (!directTerminal && isShowingStartupPrompt(session) && sequenceSubmits(sequence, options.impliedSubmit ?? false)) {
      throw new Error(startupPromptRefusal(session));
    }
    // Keys disturb a compacting TUI and reset the silence the handover waits on.
    // Once it is pasted they pass the messages it held: one of those may wait at a prompt these keys answer.
    // The same while its clear or compact waits at a prompt: held, these keys would wait for the answer they are.
    const joinQueue = mayHold && (this.handover?.isPending(session.id) ?? false);
    const answersPrompt = joinQueue && isWaitingAtChoicePrompt(session.id) && await this.isAtChoicePrompt(session.id);
    const held = !directTerminal && !answersPrompt && this.holdBehindHandover(session.id, () => this.sendInput(sessionRef, sequence, options, false), joinQueue,
      error => this.tellSenderOfDrop(session, options.senderSessionId, sequence, error));
    if (held) return held;

    logger.debug(`[HelmSessionDelivery] session_send_input from "${options.senderSessionName}" to "${session.name}" (${session.id}): ${sequence.slice(0, 80)}`);

    const verify = options.verify ?? true;
    const deliveryVerification = await deliverPromptSequenceToSession({
      sessionId: session.id,
      text: sequence,
      directTerminal,
      explicitKeys: true,
      origin: directTerminal ? 'user' : 'system',
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      impliedSubmit: options.impliedSubmit ?? false,
      verifyDelivery: verify ? { label: 'terminal input', delayMs: getDeliveryVerifyDelayMs(), retrySubmit: false } : undefined,
    });

    if (deliveryVerification && deliveryVerification.status !== 'confirmed' && deliveryVerification.status !== 'retry_confirmed') {
      logger.warn(`[HelmSessionDelivery] Delivery verification for terminal input to ${session.id}: ${deliveryVerification.status} (${deliveryVerification.detail})`);
    }

    return { ok: true, ...summarizeDelivery(deliveryVerification) };
  }

  /**
   * Deliver one app-owned system reminder without an inter-session envelope.
   * This deliberately has no sender identity: it is local Helm system input,
   * not a message pretending to come from another session.
   */
  async sendSystemReminder(
    sessionRef: string,
    text: string,
    /** `literal`: every brace is text, for a line with words Helm did not write. */
    options?: { onVerification?: (verified: boolean) => void; guard?: DeliveryGuard; literal?: boolean },
  ): Promise<void> {
    const session = this.requireRunningSession(sessionRef);
    if (!text || text.includes('\n') || text.includes('\r')) {
      throw new Error('System reminders must be exactly one non-empty line');
    }

    await deliverPromptSequenceToSession({
      sessionId: session.id,
      text,
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      deliveryContext: 'background',
      writeIntent: 'system',
      // Some callers wait for it in a round over all sessions.
      choicePrompt: { limitMs: SESSION_CHOICE_WAIT_MS },
      ...(options?.guard ? { guard: options.guard } : {}),
      ...(options?.literal ? { literal: true } : {}),
      verifyDelivery: {
        label: 'System reminder',
        delayMs: getDeliveryVerifyDelayMs(),
        retrySubmit: true,
        background: true,
        onComplete: result => options?.onVerification?.(
          result.status === 'confirmed' || result.status === 'retry_confirmed',
        ),
      },
    });
  }

  /**
   * Clear a session's context by delivering its configured clear command, then
   * optionally relay a "note to future self" so the freshly-cleared session
   * retains what matters. Targets any session by sessionId (required).
   *
   * The clear sequence is resolved from helmActions.clear, falling back to the
   * legacy clearCommand, then '/clear'. Large context notes are offloaded to a
   * temp file (same path as session_send_text).
   */
  async clearSession(
    sessionRef: string,
    options: { senderSessionId?: string; senderSessionName?: string; context?: string },
    /** How long the command waits at an open prompt. */
    choiceWaitMs = SESSION_CHOICE_WAIT_MS,
  ): Promise<{ ok: true; action: 'clear'; sessionId: string; contextRelayed: boolean; usedTempFile: boolean; note: string }> {
    const session = this.requireRunningSession(sessionRef);
    const entry = this.configLoader.getCliTypeEntry(session.cliType);
    // helmActions.clear is the modern mapping; clearCommand is the legacy fallback.
    const template = entry?.helmActions?.clear?.trim() || entry?.clearCommand?.trim() || DEFAULT_CLEAR_COMMAND;

    const by = options.senderSessionName ? ` by "${options.senderSessionName}"` : '';
    logger.info(`[HelmSessionDelivery] session_clear for "${session.name}" (${session.id})${by} using "${template}"`);

    // With a handover wired, the note is pasted once the cleared CLI goes idle —
    // never before its own prompt delay — rather than after a blind fixed sleep.
    // Held before the clear is written, so a hook of the clear finds it; dropped if the clear is not.
    const context = options.context?.trim();
    if (context && this.handover) {
      const rawContext = options.context as string;
      const deliveryText = this.offloadIfLarge(session.cliType, rawContext, 'session-clear-context', 'session_clear context');
      await this.handover.armFor(
        session.id,
        deliveryText,
        (onWaiting, onAnswered) =>
          this.deliverActionSequence(session.id, template, { choicePrompt: { limitMs: choiceWaitMs, onWaiting, onAnswered } }),
        { floorMs: entry?.initialPromptDelay ?? 0, escRetry: true },
      );
      return {
        ok: true, action: 'clear', sessionId: session.id, contextRelayed: true,
        usedTempFile: deliveryText !== rawContext, note: ACTION_WAIT_NOTE,
      };
    }

    await this.deliverActionSequence(session.id, template, { choicePrompt: { limitMs: choiceWaitMs } });

    // Give the CLI time to process the clear before relaying the note.
    await new Promise((resolve) => setTimeout(resolve, getClearSettleDelayMs()));

    if (!context) {
      return { ok: true, action: 'clear', sessionId: session.id, contextRelayed: false, usedTempFile: false, note: ACTION_WAIT_NOTE };
    }

    const rawContext = options.context as string;
    const deliveryText = this.offloadIfLarge(
      session.cliType,
      rawContext,
      'session-clear-context',
      'session_clear context',
    );
    const usedTempFile = deliveryText !== rawContext;

    await deliverPromptSequenceToSession({
      sessionId: session.id,
      text: deliveryText,
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      literal: true,
      choicePrompt: { limitMs: SESSION_CHOICE_WAIT_MS },
      verifyDelivery: {
        label: 'session_clear context',
        delayMs: getDeliveryVerifyDelayMs(),
        retrySubmit: true,
      },
    });

    return { ok: true, action: 'clear', sessionId: session.id, contextRelayed: true, usedTempFile, note: ACTION_WAIT_NOTE };
  }

  /**
   * Helm's own compaction: strip the CLI's transcript to a markdown file, clear
   * the session, then have it read the file back. Lossless on prompts, replies
   * and tool calls, where the CLI's /compact summarises and loses detail.
   */
  async quickCompactSession(
    sessionRef: string,
    options: { senderSessionId?: string; senderSessionName?: string; handover?: string },
  ): Promise<
    | { ok: true; action: 'quick_compact'; sessionId: string; note: string }
    | { ok: true; action: 'quick_compact'; sessionId: string; transcriptFile: string; archiveFile: string; note: string }
    | { ok: true; action: 'quick_compact'; sessionId: string; queued: true; note: string }
    | { ok: true; action: 'quick_compact'; sessionId: string; transcriptFile: string; note: string }
  > {
    const session = this.requireRunningSession(sessionRef);
    if (this.alreadyCompacted(session, 'session_quick_compact')) {
      return { ok: true, action: 'quick_compact', sessionId: session.id, note: ALREADY_COMPACTED_NOTE };
    }
    if (this.configLoader.getCliTypeEntry(session.cliType)?.api) {
      // The API process owns the canonical ChatMessage history; there is no CLI transcript or /clear to deliver.
      const compacted = await getApiSessionHost().quickCompactSession(session.id, options.handover);
      if (session.frozen) this.sessionManager.setSessionFrozen(session.id, false);
      if (compacted.queued) {
        return { ok: true, action: 'quick_compact', sessionId: session.id, queued: true, note: 'Quick compact queued after the active API turn.' };
      }
      logger.info(`[HelmSessionDelivery] API session_quick_compact for "${session.name}" (${session.id}) → ${compacted.transcriptFile}`);
      return {
        ok: true,
        action: 'quick_compact',
        sessionId: session.id,
        transcriptFile: compacted.transcriptFile,
        archiveFile: compacted.archiveFile,
        note: 'API history quick compacted; the next turn can read the saved transcript.',
      };
    }

    // Refused before anything changes: its stop action would answer the prompt, or cancel what asked.
    await this.refuseQuickCompactAtPrompt(session);
    // Another request may have come in during that look at the screen.
    if (this.compactsPending.has(session.id)) {
      return { ok: true, action: 'quick_compact', sessionId: session.id, note: ALREADY_COMPACTED_NOTE };
    }
    const transcriptFile = writeStrippedTranscript(session);
    this.compactSnapshot?.(session.id);
    const withdrawCompactRequest = this.noteCompactRequested(session);
    // Compacting a frozen session is an explicit ask to bring it back: the
    // /clear and the resume prompt both have to reach it.
    if (session.frozen) this.sessionManager.setSessionFrozen(session.id, false);
    logger.info(`[HelmSessionDelivery] session_quick_compact for "${session.name}" (${session.id}) → ${transcriptFile}`);
    this.compactsPending.add(session.id);
    this.quickCompactsInFlight.add(session.id);
    // Safety net: a reload that never lands must not keep a sleeping manager from ever waking.
    const inFlightTimeout = setTimeout(() => {
      if (!this.quickCompactsInFlight.delete(session.id)) return;
      logger.warn(`[HelmSessionDelivery] Quick compact of "${session.name}" (${session.id}) still in flight after ${QUICK_COMPACT_IN_FLIGHT_MAX_MS / 60_000} min: reload never confirmed landed; clearing`);
    }, QUICK_COMPACT_IN_FLIGHT_MAX_MS);
    inFlightTimeout.unref?.();
    const landed = () => { clearTimeout(inFlightTimeout); this.quickCompactsInFlight.delete(session.id); };
    const clear = () => this.clearSession(session.id, {
      ...(options.senderSessionId ? { senderSessionId: options.senderSessionId } : {}),
      ...(options.senderSessionName ? { senderSessionName: options.senderSessionName } : {}),
    }, this.handover ? USER_CHOICE_WAIT_MS : SESSION_CHOICE_WAIT_MS).then(() => {
      this.stampCompacted(session.id);
      scheduleSessionReloadPrompt({
        sessionId: session.id,
        cliSessionName: session.cliSessionName ?? '',
        isResume: false,
        cfg: this.configLoader.getCliTypeEntry(session.cliType),
        ptyManager: this.ptyManager,
        sessionManager: this.sessionManager,
        configLoader: this.configLoader,
        contextText: buildTranscriptResumePrompt(transcriptFile, options.handover),
        ...(this.handover ? {
          armContextText: (sessionId: string, text: string) => {
            this.handover?.arm(sessionId, text, { floorMs: 0, escRetry: true });
            void this.handover?.whenSettled(sessionId).finally(landed);
          },
        } : {}),
        onPromptAborted: landed,
        fallbackCompleteDelayMs: 0,
      });
      if (!this.handover) landed();
    }, (error) => { landed(); return withdrawCompactRequest(error); })
      .finally(() => this.compactsPending.delete(session.id));
    // A half-typed composer or open menu can swallow the /clear: the stop action
    // unwedges it and interrupts any turn, whose Stop the injector lets through
    // while the compact is pending. It may queue behind another delivery, so the screen is read again
    // right before its first key; not between its keys, as the first Escs may open a menu the next ones close.
    try {
      await this.stopSession(session.id, () => this.refuseQuickCompactAtPrompt(session));
    } catch (error) {
      landed();
      this.compactsPending.delete(session.id);
      withdrawCompactRequest(error);
    }
    // Never clear mid-turn: a session quick-compacting itself finishes its turn first.
    if (this.handover) {
      this.handover.runWhenIdle(session.id, clear);
      return { ok: true, action: 'quick_compact', sessionId: session.id, transcriptFile, note: IDLE_WAIT_NOTE };
    }
    await clear();
    return { ok: true, action: 'quick_compact', sessionId: session.id, transcriptFile, note: ACTION_WAIT_NOTE };
  }

  private async refuseQuickCompactAtPrompt(session: SessionInfo): Promise<void> {
    if (await isChoicePromptOpen(session.id, () => this.ptyManager.getTerminalViewport(session.id))) {
      throw new ChoicePromptOpenError(session.name, false, 'quick compact');
    }
  }

  /**
   * Any compaction request — agent, user, phone, scheduler, forced or not — is
   * answered as done when the context is green and something compacted it in
   * the last 5 minutes: the CLI (PreCompact hook) or Helm itself. A resumed
   * agent re-reading its own "compact me" turn would otherwise compact twice.
   * A context reading older than that compaction is stale, so it counts as green.
   */
  /** A quick compact is still between its call and its reload prompt landing. */
  isQuickCompactInFlight(sessionId: string): boolean {
    return this.quickCompactsInFlight.has(sessionId);
  }

  private alreadyCompacted(session: SessionInfo, tool: string): boolean {
    // One already waiting for the session to go idle will do the job.
    if (this.compactsPending.has(session.id)) {
      logger.info(`[HelmSessionDelivery] ${tool} for "${session.name}" (${session.id}) answered as done: a compaction is already pending`);
      return true;
    }
    const at = session.lastCliCompactAt;
    if (at === undefined || Date.now() - at >= RECENT_CLI_COMPACT_MS) return false;
    const usage = session.contextUsage;
    const measuredAt = usage?.measuredAtIso ? Date.parse(usage.measuredAtIso) : Number.NaN;
    if (usage && measuredAt > at) {
      const limits = resolveContextLimits(this.configLoader.getCliTypeEntry(session.cliType), usage.window,
        factoryContextLimitsFor(session.factoryId ? this.factoryLookup?.(session.factoryId) : null, session));
      if (contextLevel(usage.tokens, limits) !== 'ok') return false;
    }
    logger.info(`[HelmSessionDelivery] ${tool} for "${session.name}" (${session.id}) answered as done: compacted ${Math.round((Date.now() - at) / 1000)}s ago, context green`);
    return true;
  }

  /** Helm's own compaction counts too — a CLI fires no PreCompact for /clear. */
  private stampCompacted(sessionId: string): void {
    this.sessionManager.updateSession(sessionId, { lastCliCompactAt: Date.now() });
  }

  /**
   * Stamp the compact as requested at call time — before the session's own
   * Stop, which would otherwise be held up by todo/ETA nudges the compact
   * makes moot. The hook injector treats the stamp as spent once a compact or
   * clear lands. Returns a rejection handler that withdraws the stamp and rethrows.
   */
  private noteCompactRequested(session: SessionInfo): (err: unknown) => never {
    // API tools fire no compact hooks to spend the stamp, and their reset path
    // re-supplies todos itself — only CLI sessions are stamped.
    if (this.configLoader.getCliTypeEntry(session.cliType)?.api) return err => { throw err; };
    const at = Date.now();
    this.sessionManager.updateSession(session.id, { compactRequestedAt: at });
    return err => {
      if (this.sessionManager.getSession(session.id)?.compactRequestedAt === at) {
        this.sessionManager.updateSession(session.id, { compactRequestedAt: undefined });
      }
      throw err;
    };
  }

  /**
   * Compact a session's context via its configured helmActions.compact command.
   * {instruction} is substituted with the caller's focus (empty if omitted).
   */
  async compactSession(
    sessionRef: string,
    options?: { instruction?: string; handover?: string },
  ): Promise<{ ok: true; action: 'compact'; sessionId: string; handoverPending: boolean; note: string } | Awaited<ReturnType<HelmSessionDeliveryService['quickCompactSession']>>> {
    const session = this.requireRunningSession(sessionRef);
    // A factory role's CLI summary (codex /compact keeps recent turns too) barely shrinks a manager's
    // context; its state lives in Helm (factory_status, plans), so a fresh context is the real compact.
    if (session.factoryRoleId && session.factoryRoleId !== ADHOC_ROLE_ID) {
      try {
        const quick = await this.quickCompactSession(session.id, options?.handover ? { handover: options.handover } : {});
        logger.info(`[HelmSessionDelivery] session_compact for factory role "${session.name}" (${session.id}) ran as a quick compact`);
        return quick;
      } catch (error) {
        // At an open prompt the CLI's own compact is no way out either.
        if (error instanceof ChoicePromptOpenError) throw error;
        // No transcript yet (hooks never reported one): the CLI's own compact is the only one possible.
        logger.warn(`[HelmSessionDelivery] Quick compact of factory role "${session.name}" (${session.id}) impossible, using the CLI's compact: ${error}`);
      }
    }
    if (this.alreadyCompacted(session, 'session_compact')) {
      return { ok: true, action: 'compact', sessionId: session.id, handoverPending: false, note: ALREADY_COMPACTED_NOTE };
    }
    const template = this.requireActionTemplate(session.cliType, 'compact');
    const sequence = fillTemplate(template, { instruction: options?.instruction?.trim() ?? '' }, { sequence: true });

    const handoverText = options?.handover?.trim();
    const handover = this.handover;
    const handoverPending = Boolean(handoverText && handover);
    const deliveryText = handoverText && handover
      ? this.offloadIfLarge(session.cliType, handoverText, 'session-compact-handover', 'session_compact handover')
      : undefined;

    const withdrawCompactRequest = this.noteCompactRequested(session);
    this.compactsPending.add(session.id);
    const limitMs = handover ? USER_CHOICE_WAIT_MS : SESSION_CHOICE_WAIT_MS; // Not queued: the caller waits for it.
    const command = (onWaiting?: () => void, onAnswered?: () => void) =>
      this.deliverActionSequence(session.id, sequence, { choicePrompt: { limitMs, onWaiting, onAnswered } });
    const compact = async (): Promise<void> => {
      logger.info(`[HelmSessionDelivery] session_compact for "${session.name}" (${session.id})`);
      // Held before the write, never after: the CLI's own compact hook must find the note.
      await (deliveryText && handover ? handover.armFor(session.id, deliveryText, command) : command())
        .then(() => this.stampCompacted(session.id), withdrawCompactRequest)
        .finally(() => this.compactsPending.delete(session.id));
    };
    // Never compact mid-turn: a session compacting itself finishes its turn first.
    if (handover) handover.runWhenIdle(session.id, compact);
    else await compact();

    const waitNote = handover ? IDLE_WAIT_NOTE : ACTION_WAIT_NOTE;
    return {
      ok: true,
      action: 'compact',
      sessionId: session.id,
      handoverPending,
      note: handoverPending
        ? `${waitNote} Your handover will be pasted back automatically once the session falls quiet.`
        : waitNote,
    };
  }

  /**
   * Swap oversized text for a pointer to a temp file holding it.
   *
   * A multi-thousand-character paste into a TUI composer is where delivery goes
   * wrong — partial writes, wrapped submits, mangled newlines. A one-line notice
   * always lands, and the CLI reads the file itself.
   */
  private offloadIfLarge(cliType: string, text: string, filePrefix: string, label: string): string {
    const entry = this.configLoader.getCliTypeEntry(cliType);
    // An API tool has no paste limit and no tool to delete a file, so it always
    // gets the text inline — same rule as session_send_text.
    if (entry?.api || !shouldSendLargeTextAsTempFile(entry?.largeTextAsTempFile, text)) {
      return text;
    }
    const tempFilePath = writeLargeTextTempFile(text, filePrefix);
    logger.info(`[HelmSessionDelivery] Wrote large ${label} to temp file: ${tempFilePath}`);
    return buildLargeTextTempFileNotice(tempFilePath, label);
  }

  /**
   * Export a session's detail to a caller-supplied file path via its configured
   * helmActions.export command. {path} is substituted; the path is echoed back so
   * the caller can read the file once the CLI finishes writing it.
   */
  async exportSession(
    sessionRef: string,
    options: { path: string },
  ): Promise<{ ok: true; action: 'export'; sessionId: string; path: string; note: string }> {
    const exportPath = options.path?.trim();
    if (!exportPath) {
      throw new Error('path is required for session_export');
    }
    const session = this.requireRunningSession(sessionRef);
    const template = this.requireActionTemplate(session.cliType, 'export');
    const sequence = fillTemplate(template, { path: exportPath }, { sequence: true });

    logger.info(`[HelmSessionDelivery] session_export for "${session.name}" (${session.id}) → ${exportPath}`);
    await this.deliverActionSequence(session.id, sequence);

    return {
      ok: true,
      action: 'export',
      sessionId: session.id,
      path: exportPath,
      note: `${ACTION_WAIT_NOTE} Then read the exported file at the returned path.`,
    };
  }

  /** Resolve a running session or throw a caller-friendly error. */
  private requireRunningSession(sessionRef: string): SessionInfo {
    const session = this.findSession(sessionRef);
    if (!session) {
      throw new Error(`Session not found: ${sessionRef}`);
    }
    if (!this.ptyManager.has(session.id)) {
      throw new Error(`Session PTY is not running: ${session.id}`);
    }
    return session;
  }

  /** Resolve the configured helmActions template for an action, or throw if unconfigured. */
  private requireActionTemplate(cliType: string, action: 'clear' | 'compact' | 'export'): string {
    const entry = this.configLoader.getCliTypeEntry(cliType);
    // An API tool's "CLI" is Helm's own loop, which always understands /compact.
    const builtIn = entry?.api && action === 'compact' ? API_COMPACT_COMMAND : undefined;
    const template = entry?.helmActions?.[action]?.trim() || builtIn;
    if (!template) {
      throw new Error(
        `CLI type "${this.configLoader.getCliTypeLabel(cliType)}" has no "${action}" action configured. Set helmActions.${action} in its CLI config to enable session_${action}.`,
      );
    }
    return template;
  }

  /** Interrupt a session with its CLI's stop action (default: an even Esc burst —
   *  pairs cancel Esc-Esc toggles): cancels a turn, closes menus, empties the composer. */
  async stopSession(sessionRef: string, beforeFirstKey?: () => Promise<void>): Promise<void> {
    const session = this.requireRunningSession(sessionRef);
    const stop = this.configLoader.getCliTypeEntry(session.cliType)?.helmActions?.stop?.trim();
    await this.deliverActionSequence(session.id, stop || STOP_ESC_BURST, { stopAction: true, ...(beforeFirstKey ? { beforeFirstKey } : {}) });
  }

  /** Whether a key Helm presses by itself would answer a prompt now. An API tool asks nothing on its screen. */
  async isAtChoicePrompt(sessionId: string): Promise<boolean> {
    if (this.sessionManager.getSession(sessionId)?.apiTool) return false;
    return isChoicePromptOpen(sessionId, () => this.ptyManager.getTerminalViewport(sessionId));
  }

  /** Sessions whose stop was withheld at the prompt they show now, so that it is logged once. */
  private readonly stopWithheld = new WeakSet<SessionInfo>();

  /** stopSession for a stop nobody asked for. Resolves false when an open prompt kept it from sending anything. */
  async stopUnlessAtPrompt(sessionRef: string): Promise<boolean> {
    const session = this.requireRunningSession(sessionRef);
    let keysSent = false;
    try {
      await this.stopSession(session.id, async () => {
        if (await this.isAtChoicePrompt(session.id)) throw new ChoicePromptOpenError(session.name, false, 'stop');
        keysSent = true;
      });
    } catch (error) {
      if (!(error instanceof ChoicePromptOpenError) || keysSent || error.textWritten) throw error;
      if (!this.stopWithheld.has(session)) logger.info(`[HelmSessionDelivery] Not stopping ${session.id}: a prompt is open`);
      this.stopWithheld.add(session);
      return false;
    }
    this.stopWithheld.delete(session);
    return true;
  }

  /**
   * End the running turn and nothing else: one Esc, where stopSession also empties the input box.
   * A stop action configured for the CLI type is the user's choice and goes first.
   */
  async interruptTurn(sessionRef: string, isCancelled: () => boolean): Promise<void> {
    const session = this.requireRunningSession(sessionRef);
    const stop = this.configLoader.getCliTypeEntry(session.cliType)?.helmActions?.stop?.trim();
    await this.deliverActionSequence(session.id, stop || '{Esc}{NoSend}', { stopAction: true, isCancelled });
  }

  /** Deliver an action sequence to a PTY with an implied submit ({NoSend} suppresses it). Its caller is waiting for the answer. */
  private async deliverActionSequence(
    sessionId: string,
    sequence: string,
    options: { stopAction?: boolean; isCancelled?: () => boolean; beforeFirstKey?: () => Promise<void>; choicePrompt?: ChoicePromptPolicy } = {},
  ): Promise<void> {
    await deliverPromptSequenceToSession({
      sessionId,
      text: sequence,
      ptyManager: this.ptyManager,
      sessionManager: this.sessionManager,
      configLoader: this.configLoader,
      impliedSubmit: true,
      rawSequence: true,
      choicePrompt: { limitMs: SESSION_CHOICE_WAIT_MS },
      ...options,
    });
  }

  private findSession(sessionRef: string): SessionInfo | null {
    // An id first, then a unique name: a name can never shadow an id. A session renamed to another's
    // id would otherwise intercept what is sent to that id, and the factory messaging gate resolves
    // in this same order, so the session it checks is the session that is reached.
    const byId = this.sessionManager.getSession(sessionRef);
    if (byId) return byId;
    const nameMatches = this.sessionManager.getAllSessions().filter((session) => session.name === sessionRef);
    if (nameMatches.length > 1) {
      throw new Error(`Multiple sessions found with name: ${sessionRef}. Use sessionId instead.`);
    }
    return nameMatches[0] ?? null;
  }
}

/** `waited` resolves once messages to the session have waited `afterMs` on end at a choice prompt; never after `stop`. */
function onceWaitedAtChoicePrompt(sessionId: string, afterMs: number): { waited: Promise<void>; stop: () => void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  const waited = new Promise<void>(resolve => {
    let since: number | undefined;
    timer = setInterval(() => {
      since = isWaitingAtChoicePrompt(sessionId) ? since ?? Date.now() : undefined;
      if (since !== undefined && Date.now() - since >= afterMs) resolve();
    }, CHOICE_POLL_MS);
  });
  return { waited, stop: () => clearInterval(timer) };
}

/** Whether delivering `sequence` would press Enter. */
function sequenceSubmits(sequence: string, impliedSubmit: boolean): boolean {
  const actions = parseSequence(sequence);
  if (actions.some(action => action.type === 'noSubmit')) impliedSubmit = false;
  return impliedSubmit || actions.some(action =>
    (action.type === 'key' && (action.key === 'Enter' || action.key === 'Send')) || (action.type === 'text' && /[\r\n]/.test(action.value)));
}
