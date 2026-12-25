import { executeSequenceString } from '../input/sequence-executor.js';
import { parseSequence } from '../input/sequence-parser.js';
import { assertSessionWritable } from './frozen.js';
import { parseSubmitSuffix } from '../mcp/submit-suffix.js';
import type { ConfigLoader } from '../config/loader.js';
import type { PtyManager, WriteIntent } from './pty-manager.js';
import type { SessionManager } from './manager.js';
import { SUBMIT_SETTLE_DELAY_MS, type DeliveryContext, type DeliveryGuard, type TextDeliveryOptions } from './delivery-context.js';
import { logger } from '../utils/logger.js';
import { isShowingStartupPrompt } from './startup-prompt-gate.js';
import { ChoicePromptHold, isChoicePromptOpen, isWaitingAtChoicePrompt, USER_CHOICE_WAIT_MS, type ChoicePromptPolicy } from './choice-prompt-hold.js';
import { deliveryLock as sharedDeliveryLock, DeliveryLock } from './delivery-lock.js';
import {
  verifyDeliveryAfterDelay,
  type DeliveryVerificationResult,
} from './delivery-verification.js';
import { chooseLostPromptRecovery, LOST_PROMPT_SCREEN_LINES } from './lost-prompt.js';
import { promptSubmitSignal } from './prompt-submit-signal.js';

/** Token patterns the sequence parser recognizes as actions, not literal text. */
const RECOGNIZED_TOKEN_PATTERNS = [
  /^(NoSend|NoEnter)$/i,
  /^Wait\s+\d+$/i,
  /^\S+\s+(Down|Up)$/i,
  /.+\+.+/, // combos like Ctrl+C
];

/** Key names the sequence parser resolves to PTY escape sequences. */
const CANONICAL_KEYS = new Set([
  'enter', 'send', 'tab', 'esc', 'escape', 'space', 'backspace', 'delete',
  'up', 'down', 'right', 'left', 'arrowup', 'arrowdown', 'arrowright', 'arrowleft',
  'home', 'end', 'pageup', 'pagedown', 'insert', 'capslock', 'printscreen',
]);

/** Check whether a brace-group content string is a recognized Helm sequence token. */
function isRecognizedToken(token: string): boolean {
  if (!token) return false;
  for (const re of RECOGNIZED_TOKEN_PATTERNS) {
    if (re.test(token)) return true;
  }
  if (/^F\d+$/i.test(token)) return true;
  if (CANONICAL_KEYS.has(token.toLowerCase())) return true;
  return false;
}

/**
 * Escape brace groups that are NOT recognized Helm sequence tokens.
 * Handles nested braces (JSON, code) by tracking depth and escaping
 * the outermost unmatched group. Recognized tokens like {Send}, {NoSend},
 * {Wait 500}, {Ctrl+C} are preserved. Unrecognized groups have their outer
 * braces escaped to {{/}} so they render as literal text through the parser.
 */
function escapeUnrecognizedBraces(text: string): string {
  let result = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '{') {
      // Find matching closing brace by tracking raw depth
      const start = i;
      let depth = 1;
      let j = i + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
        if (depth > 0) j++;
      }

      if (depth !== 0) {
        // Unmatched brace — emit as-is
        result += text.slice(start);
        break;
      }

      const content = text.slice(start + 1, j);

      if (isRecognizedToken(content)) {
        // Recognized token — preserve as-is
        result += text.slice(start, j + 1);
      } else {
        // Escape outer braces to {{/}}, recursively process inner content
        const inner = escapeUnrecognizedBraces(content);
        result += '{{' + inner + '}}';
      }

      i = j + 1;
    } else {
      result += text[i];
      i++;
    }
  }

  return result;
}

/**
 * Deliver prompt text through the sequence executor, honoring the recipient
 * CLI's configured submit suffix.
 *
 * This is the main-process counterpart of renderer/sequence-delivery.ts.
 * It enables {Send}, {NoSend}, {Wait} tokens in MCP inter-session text.
 * Literal curly braces in the text (e.g. JSON envelopes) are smart-escaped:
 * recognized tokens are preserved, unrecognized brace groups are escaped.
 */
/** Who a delivery speaks for. Only 'user' deliveries count as the user working (time tracking). */
export type DeliveryOrigin = 'user' | 'system';

const terminalLock = new DeliveryLock();

type DeliveryObserver = (sessionId: string, origin: DeliveryOrigin) => void;
let deliveryObserver: DeliveryObserver | null = null;

/** One process-wide observer, like the delivery lock: told of every completed delivery. */
export function setDeliveryObserver(observer: DeliveryObserver | null): void {
  deliveryObserver = observer;
}

const DEFAULT_DELIVERY_VERIFY_DELAY_MS = 4000;

/** How long verification waits before judging a delivery; HELM_INTERSESSION_VERIFY_DELAY_MS overrides. */
export function getDeliveryVerifyDelayMs(): number {
  const configured = process.env.HELM_INTERSESSION_VERIFY_DELAY_MS;
  if (configured === undefined) return DEFAULT_DELIVERY_VERIFY_DELAY_MS;
  const parsed = Number(configured);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DELIVERY_VERIFY_DELAY_MS;
}

export async function deliverPromptSequenceToSession(input: {
  sessionId: string;
  text: string;
  ptyManager: PtyManager;
  sessionManager: SessionManager;
  configLoader: ConfigLoader;
  impliedSubmit?: boolean;
  /** Treat every brace as text — for content that must never become keys (untrusted data). */
  literal?: boolean;
  /**
   * The text is an AUTHORED sequence (a CLI type's action template, its values already escaped with
   * escapeSequenceBraces): parse it as written. Free text gets the escape pass that turns every
   * unrecognised brace group into literal text; running that over an authored sequence would also
   * re-read a value's escaped braces as keys.
   */
  rawSequence?: boolean;
  directTerminal?: boolean;
  /** The keys were chosen by a caller looking at the screen (session_send_input): they may answer an open prompt. */
  explicitKeys?: boolean;
  /** The CLI's stop action: as long as it is keys only, it may go to an open prompt, and gets no implied Enter. */
  stopAction?: boolean;
  /** Asked once, when the first key of the sequence is next to go out: throw to call the delivery off. */
  beforeFirstKey?: () => Promise<void>;
  /** True once the delivery was called off: nothing more is written, re-sends included. */
  isCancelled?: () => boolean;
  /** Called once the whole text, last submit included, is in the terminal; never after a cancelled or refused write. */
  onSubmitted?: () => void;
  deliveryContext?: DeliveryContext;
  writeIntent?: WriteIntent;
  /** Covers the verification's re-sends too. */
  guard?: DeliveryGuard;
  /**
   * Every delivery waits while a permission or choice prompt is open, and is given up at a limit; this sets
   * another limit than the default. Only explicitKeys, stopAction and directTerminal go to an open prompt.
   */
  choicePrompt?: ChoicePromptPolicy;
  /** Defaults to 'system'. Set 'user' where the text is a human speaking (for example, on a phone). */
  origin?: DeliveryOrigin;
  /** Overridable for tests; production uses the process-wide gate. */
  deliveryLock?: DeliveryLock;
  verifyDelivery?: {
    label?: string;
    delayMs?: number;
    retrySubmit?: boolean;
    /** Require a post-delivery submit hook even when the target appears idle. */
    requirePromptSubmit?: boolean;
    /** The first prompt of a fresh CLI, which can drop what is typed before it reads input: see lost-prompt.ts. */
    retypeIfLost?: boolean;
    /** Run verification in background — returns undefined immediately, calls onComplete when done. */
    background?: boolean;
    onComplete?: (result: DeliveryVerificationResult) => void;
  };
}): Promise<DeliveryVerificationResult | undefined> {
  const { sessionId, text, ptyManager, sessionManager, configLoader, impliedSubmit, deliveryContext, verifyDelivery } = input;
  const writeIntent = input.writeIntent ?? (input.origin === 'user' ? 'input' : 'system');
  const session = sessionManager.getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  let targetWasBusy = false;
  let busyBeforeTextInCurrentSubmit: boolean | undefined;
  assertSessionWritable(session);
  if (session.comfyUiTool) {
    throw new Error('ComfyUI sessions accept prompts through chat; terminal and automated prompt delivery is disabled.');
  }

  const cliEntry = configLoader.getCliTypeEntry(session.cliType);
  const submitSuffix = parseSubmitSuffix(cliEntry?.submitSuffix);
  let codexBusySubmitRecoverySent = false;

  const processedText = input.literal ? text.replace(/[{}]/g, brace => brace + brace) : input.rawSequence ? text : escapeUnrecognizedBraces(text);
  // A queued first prompt can hold the normal lock until the startup prompt is answered, so what may
  // answer it must not queue behind it. Elsewhere explicit keys keep their place between deliveries.
  const answersPrompt = input.explicitKeys === true && isShowingStartupPrompt(session)
    && parseSequence(processedText).every(action => action.type !== 'text');
  const isKeysOnlyStop = input.stopAction === true && parseSequence(processedText).every(action => action.type !== 'text');
  const mayAnswer = input.explicitKeys === true || input.directTerminal === true || isKeysOnlyStop;
  // The same for a delivery waiting at a prompt in the middle of work: what may answer it must get past.
  const passesWaiting = mayAnswer && isWaitingAtChoicePrompt(sessionId);
  const lock = input.deliveryLock ?? (input.directTerminal || answersPrompt || passesWaiting ? terminalLock : sharedDeliveryLock);
  // A submit hook seen before this moment belongs to someone else's prompt, such as one typed while we waited.
  let submitCountsFrom = 0;
  // An API tool asks nothing on its screen, and a list in its answer could look like a prompt.
  const hold = mayAnswer || cliEntry?.api ? undefined : new ChoicePromptHold({
    sessionId,
    sessionName: session.name,
    readScreen: () => ptyManager.getTerminalViewport(sessionId),
    isAlive: () => ptyManager.has(sessionId),
    hasCliExited: () => ptyManager.hasCliLeftShell(sessionId),
    isShellBare: () => ptyManager.isShellBare(sessionId),
    ...(input.isCancelled ? { isCancelled: input.isCancelled } : {}),
  }, input.choicePrompt ?? { limitMs: USER_CHOICE_WAIT_MS });
  /** Whether it had to wait. */
  const waitAtChoicePrompt = async (): Promise<boolean> => {
    const waited = await hold?.beforeWrite() ?? false;
    if (waited) submitCountsFrom = Date.now();
    return waited;
  };
  const ownGuard: DeliveryGuard | undefined = hold ? {
    // The caller's own check first, as it may refuse at a prompt where this would wait; again after a wait.
    check: async () => {
      await input.guard?.check();
      if (await waitAtChoicePrompt()) await input.guard?.check();
    },
    onTextWritten: () => { hold.noteTextWritten(); input.guard?.onTextWritten(); },
  } : input.guard;
  // Without a guard the terminal drops a refused write silently, which onSubmitted would report as sent.
  const guard: DeliveryGuard | undefined = ownGuard
    ?? (input.onSubmitted ? { check: async () => {}, onTextWritten: () => {} } : undefined);
  let keyRefused = false;
  const textDeliveryOptions: TextDeliveryOptions | undefined = input.directTerminal || deliveryContext || input.writeIntent || guard || input.isCancelled || input.origin === 'user'
    ? {
      ...(guard ? { guard } : {}),
      ...(input.isCancelled ? { isCancelled: input.isCancelled } : {}),
      ...(input.directTerminal ? { directTerminal: true } : {}),
      ...(deliveryContext ? { deliveryContext } : {}),
      ...(input.writeIntent || input.origin === 'user' ? { writeIntent } : {}),
    }
    : undefined;
  const deliverText = async (sid: string, chunk: string, options?: TextDeliveryOptions): Promise<void> => {
    // Input-origin writes mark an idle session active. Keep the state from just
    // before the payload so that our own write is not mistaken for pre-existing work.
    if (chunk && busyBeforeTextInCurrentSubmit === undefined) {
      busyBeforeTextInCurrentSubmit = sessionManager.getSession(sid)?.activityLevel === 'active';
    }
    if (options) await ptyManager.deliverText(sid, chunk, options);
    else await ptyManager.deliverText(sid, chunk);
  };

  // An automatic key waits like text does: raw, a {Down} would move the selection of an open start-up menu.
  // `chosen`: the caller picked this very key; an Enter Helm adds to it is automatic again.
  let firstKeyDue = true;
  const writeKeys = async (sid: string, data: string, chosen = false): Promise<boolean> => {
    if (!input.directTerminal && !chosen) {
      await (ptyManager as Partial<PtyManager>).waitForDeliveryGate?.(sid, input.isCancelled);
      await waitAtChoicePrompt();
    }
    if (firstKeyDue) {
      firstKeyDue = false;
      await input.beforeFirstKey?.();
    }
    return !input.isCancelled?.() && ptyManager.write(sid, data, writeIntent);
  };

  // For what may go to an open prompt. Whoever is held writes to none at all, automatic Enters included.
  const isPromptOpen = hold || cliEntry?.api ? undefined
    : () => isChoicePromptOpen(sessionId, () => ptyManager.getTerminalViewport(sessionId));

  // Last submit this delivery wrote; verification confirms on output after it.
  let submittedAt: number | undefined;
  const runSequence = () => executeSequenceString({
    sessionId,
    input: processedText,
    write: async (sid, data) => { if (!await writeKeys(sid, data, input.explicitKeys)) keyRefused = true; },
    isCancelled: input.isCancelled,
    deliverText: (sid, chunk) => deliverText(sid, chunk, textDeliveryOptions),
    settle: () => new Promise<void>((resolve) => setTimeout(resolve, SUBMIT_SETTLE_DELAY_MS)),
    submit: async (sid) => {
      const activityLevel = sessionManager.getSession(sid)?.activityLevel;
      targetWasBusy = activityLevel === 'active'
        && !(writeIntent === 'input' && busyBeforeTextInCurrentSubmit === false);
      busyBeforeTextInCurrentSubmit = undefined;
      // When verification owns recovery, let it wait for the submit hook before
      // retrying. An early Enter can still land inside the running turn.
      const verifierOwnsRecovery = verifyDelivery !== undefined && verifyDelivery.retrySubmit !== false;
      const mayRepeatEnter = cliEntry?.provider === 'codex' && targetWasBusy && submitSuffix === '\r' && !verifierOwnsRecovery;
      // An Enter that answers a prompt is not repeated: the next prompt may be open by then.
      const answeredPrompt = mayRepeatEnter && await isPromptOpen?.();
      await deliverText(sid, '', { ...textDeliveryOptions, submitSuffix });
      submittedAt = Date.now();
      if (mayRepeatEnter && !answeredPrompt) {
        await new Promise<void>((resolve) => setTimeout(resolve, SUBMIT_SETTLE_DELAY_MS));
        if (await isPromptOpen?.()) return;
        codexBusySubmitRecoverySent = await writeKeys(sid, submitSuffix);
        if (codexBusySubmitRecoverySent) {
          logger.info(`[SequenceDelivery] Codex busy submit fallback sent for ${sid}`);
        }
      }
    },
    // A prompt the stop keys left open would take an Enter added by Helm as its answer.
    impliedSubmit: !isKeysOnlyStop && (impliedSubmit ?? true),
    ...(isPromptOpen ? { isPromptOpen } : {}),
  });

  /**
   * One delivery, serialized against every other delivery to this session.
   *
   * The gate covers nudge through submit as a single transaction. Locking the
   * write alone would not help: two senders could both nudge before either
   * wrote, dropping one message's resize between the other's payload and its
   * submit.
   *
   * The nudge is a transient resize. Full-screen TUIs (e.g. Copilot CLI) only
   * redraw their input region on SIGWINCH; a hidden session that never received
   * a fit keeps a stale size and renders the delivered text into a mis-sized
   * buffer. Fitted PTYs skip the nudge (see PtyManager.nudgeResize).
   * Harmless for line-based CLIs, which ignore the size change.
   */
  // Stamped inside the gate: a delivery queued ahead of this one must not
  // have its submit hook mistaken for ours.
  let deliveryStartedAt = 0;
  const runTransaction = (): Promise<void> => {
    let state: 'queued' | 'started' | 'given up' = 'queued';
    const run = lock.run(sessionId, async () => {
      if (state === 'given up') return;
      state = 'started';
      deliveryStartedAt = Date.now();
      submitCountsFrom = deliveryStartedAt;
      await ptyManager.nudgeResize(sessionId);
      await runSequence();
    });
    if (!hold) return run;
    const queued = hold.whileQueued(() => state === 'started').catch((error: unknown) => {
      state = 'given up';
      throw error;
    });
    return Promise.race([run, queued.then(() => run)]);
  };

  await runTransaction();
  hold?.startRetrying();
  if (!keyRefused && !input.isCancelled?.()) input.onSubmitted?.();
  deliveryObserver?.(sessionId, input.origin ?? 'system');

  // Verification infers "the CLI took it" from terminal activity, which fits a
  // TUI that repaints constantly. An API tool is an in-process line editor: once
  // the write returns, the line is submitted or queued — nothing to verify, and
  // waiting for its first model output would outlast every caller's deadline.
  if (!verifyDelivery || cliEntry?.api) return undefined;

  const verifyRequest = {
    sessionId,
    text,
    ptyManager,
    submitSuffix,
    deliveryContext,
    writeIntent,
    ...(ownGuard ? { guard: ownGuard } : {}),
    neverRepeatText: input.guard !== undefined,
    ...(input.isCancelled ? { isCancelled: input.isCancelled } : {}),
    label: verifyDelivery.label,
    delayMs: verifyDelivery.delayMs,
    retrySubmit: verifyDelivery.retrySubmit ?? true,
    // Recovery must replay through the sequence executor: `text` still holds
    // {Wait}/{Enter} tokens, which a raw write would type out literally. It
    // re-acquires the gate so a resend cannot interleave with a fresh delivery,
    // but does NOT nudge again — the geometry was already fixed moments ago by
    // the original transaction, and a re-send is about the payload, not the size.
    //
    // This is also why verification runs OUTSIDE the transaction and must stay
    // there. Its polling window is seconds long, so holding the gate across it
    // would serialize every sender behind one message's diagnosis — and worse,
    // this resend would be waiting on a gate its own caller still held. Pulling
    // verification inside the lock deadlocks recovery outright.
    resendPayload: () => lock.run(sessionId, runSequence),
    runExclusive: <T>(task: () => Promise<T>) => lock.run(sessionId, task),
    ...(verifyDelivery.retypeIfLost ? {
      chooseRecovery: async () => {
        try {
          return chooseLostPromptRecovery({
            rows: (await ptyManager.getTerminalScreenTail(sessionId, LOST_PROMPT_SCREEN_LINES)).screen,
            prompt: parseSequence(processedText).map(action => action.type === 'text' ? action.value : '').join(''),
            // Without working hooks a missing submit proves nothing; with them, any event means a turn has begun.
            mayRetype: sessionManager.getSession(sessionId)?.hooked === true && promptSubmitSignal.lastAt(sessionId) === undefined,
          });
        } catch (error) {
          logger.warn(`[SequenceDelivery] Could not judge the screen of ${sessionId}, so only Enter is repeated: ${error}`);
          return 'submit' as const;
        }
      },
      rewrite: runSequence,
    } : {}),
    submittedAt,
    deliveryStartedAt,
    promptSubmit: { since: submitCountsFrom, lastAt: () => promptSubmitSignal.lastAt(sessionId) },
    // Busy targets can redraw their composer while a turn is running. Require
    // the submit hook even for a fresh session with no prior hook observation.
    requirePromptSubmit: verifyDelivery.requirePromptSubmit ?? targetWasBusy,
  };

  if (verifyDelivery.background) {
    verifyDeliveryAfterDelay(verifyRequest)
      .then((result) => verifyDelivery.onComplete?.({ ...result, codexBusySubmitRecoverySent }))
      .catch((err) => logger.warn(`[SequenceDelivery] Background verification error for ${sessionId}: ${err}`));
    return undefined;
  }

  return verifyDeliveryAfterDelay(verifyRequest).then(result => ({ ...result, codexBusySubmitRecoverySent }));
}
