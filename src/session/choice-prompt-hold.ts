/**
 * Text Helm delivers must never answer a permission or choice prompt a CLI opened in the middle of work: there
 * its Enter takes the marked option, often "Yes". So every delivery waits before each write while such a
 * prompt is on screen, and gives up after a limit: a list that only looks like a prompt must not hold
 * it for ever. Start-up prompts are the job of startup-prompt-gate.ts, which comes first.
 */
import { logger } from '../utils/logger.js';
import { findOpenPrompt } from './open-prompt.js';
import { CLI_EXIT_SETTLE_MS, CliExitedError } from './startup-prompt-gate.js';

/** How long the user's own message, and any text whose sender set no limit, waits for the prompt to be answered. */
export const USER_CHOICE_WAIT_MS = 10 * 60_000;
/** A session's message only waits out a prompt that closes by itself: its sender can act on a refusal. */
export const SESSION_CHOICE_WAIT_MS = 10_000;
export const CHOICE_POLL_MS = 250;

export interface ChoicePromptPolicy {
  /** Longest wait before each write. */
  limitMs: number;
  /** Told when the delivery starts to wait: whoever keeps the user out of the terminal must let them answer. */
  onWaiting?: () => void;
  /** Told when that wait is over and the delivery is about to type. A later prompt starts with onWaiting again. */
  onAnswered?: () => void;
}

interface ChoicePromptFacts {
  sessionId: string;
  sessionName: string;
  readScreen: () => Promise<string[]>;
  isAlive: () => boolean;
  /** The CLI is gone and its shell is left (PtyManager.hasCliLeftShell). */
  hasCliExited: () => boolean;
  /** The same as the operating system sees it, also for a killed CLI (PtyManager.isShellBare). Slow. */
  isShellBare: () => Promise<boolean>;
  isCancelled?: () => boolean;
}

/** The message was given up because the prompt stayed open. */
export class ChoicePromptOpenError extends Error {
  constructor(sessionName: string, readonly textWritten: boolean, what = 'message') {
    super(textWritten
      ? `${sessionName} opened a prompt before the message was submitted. The text is in its input box, not submitted: do not send it again`
      : `${sessionName} is waiting for a choice, so the ${what} was not delivered. Send it again once that is answered`);
    this.name = 'ChoicePromptOpenError';
  }
}

/** The CLI quit while the message waited: only the bare shell is left, which must not get it. */
export class CliExitedAtChoiceError extends CliExitedError {
  constructor(sessionId: string, sessionName: string) {
    super(sessionId);
    this.message = `The CLI in ${sessionName} quit at an open choice, so the message was dropped`;
    this.name = 'CliExitedAtChoiceError';
  }
}

const waiting = new Set<string>();
/**
 * Sessions whose CLI was found gone by a message that waited. What was queued behind that message sees an
 * empty screen, not a prompt, and must not go into the shell either. Holds until a CLI is up again.
 */
const quitAtPrompt = new Set<string>();

/** Whether a message to the session is waiting right now. It holds the delivery lock, so the answer must pass it. */
export function isWaitingAtChoicePrompt(sessionId: string): boolean {
  return waiting.has(sessionId);
}

/**
 * Whether a prompt is open right now: for keys that are free to answer one, such as an Esc, but that Helm
 * would press by itself. `unreadable`: what a screen that cannot be read counts as.
 */
export async function isChoicePromptOpen(
  sessionId: string,
  readScreen: () => Promise<string[]>,
  unreadable = false,
): Promise<boolean> {
  try {
    return findOpenPrompt(await readScreen()) !== null;
  } catch (error) {
    logger.warn(`[ChoicePrompt] Could not read the screen of ${sessionId}: ${error}`);
    return unreadable;
  }
}

/** The wait of one delivery, asked right before each of its writes. */
export class ChoicePromptHold {
  private textWritten = false;
  private retrying = false;
  private toldWaiting = false;

  constructor(private readonly facts: ChoicePromptFacts, private readonly policy: ChoicePromptPolicy) {}

  noteTextWritten(): void {
    this.textWritten = true;
  }

  /** From here on writes are recovery: with a prompt open the CLI most likely took the message, so none waits. */
  startRetrying(): void {
    this.retrying = true;
  }

  /**
   * The same limit for a delivery still queued behind one that waits: its sender must not hang for as long as
   * that one may wait. Resolves once it has started.
   */
  async whileQueued(hasStarted: () => boolean): Promise<void> {
    let since: number | undefined;
    while (!hasStarted()) {
      await sleep(CHOICE_POLL_MS);
      since = waiting.has(this.facts.sessionId) ? since ?? Date.now() : undefined;
      if (since !== undefined && !hasStarted()) this.tellWaiting();
      if (since !== undefined && Date.now() - since >= this.policy.limitMs && !hasStarted()) throw this.givenUp();
    }
  }

  /** Resolves once no prompt is open, to whether it had to wait. Rejects when the message must not be written. */
  async beforeWrite(): Promise<boolean> {
    const waited = await this.waitWhileOpen();
    if (this.toldWaiting) {
      this.toldWaiting = false;
      this.policy.onAnswered?.();
    }
    return waited;
  }

  private async waitWhileOpen(): Promise<boolean> {
    const { sessionId, isCancelled, hasCliExited } = this.facts;
    if (this.retrying) {
      // The message itself was submitted, so a CLI that quit since only ends the recovery: it is no dropped message.
      if (hasCliExited()) await sleep(CLI_EXIT_SETTLE_MS);
      if (hasCliExited() || await this.isOpen(false)) throw this.givenUp();
      return false;
    }
    if (quitAtPrompt.has(sessionId)) {
      if (hasCliExited() || await this.facts.isShellBare()) throw this.cliExited();
      quitAtPrompt.delete(sessionId);
    }
    if (!await this.isOpen(false)) return false;
    let deadline = Date.now() + this.policy.limitMs;
    logger.info(`[ChoicePrompt] Message for ${sessionId} waits: a prompt is open`);
    waiting.add(sessionId);
    this.tellWaiting();
    try {
      let clear = 0;
      let settled = false;
      let foundRunning = false;
      for (;;) {
        if (isCancelled?.()) return true;
        if (Date.now() >= deadline) throw hasCliExited() ? this.cliExited() : this.givenUp();
        await sleep(CHOICE_POLL_MS);
        if (!this.facts.isAlive()) throw this.cliExited();
        if (await this.isOpen(true)) {
          clear = 0;
          settled = false;
          foundRunning = false;
          continue;
        }
        // Two clear reads in a row: a CLI that quits, or asks the next question, clears its screen first.
        if (++clear < 2) continue;
        if (!hasCliExited()) {
          if (foundRunning) return true;
          // A killed CLI could not turn paste mode off, so only the operating system knows that it is gone.
          const askedAt = Date.now();
          if (await this.facts.isShellBare()) throw this.cliExited();
          const took = Date.now() - askedAt;
          // The next prompt may have opened, or the CLI quit, meanwhile. After a quick answer one look is enough.
          if (took < CHOICE_POLL_MS && !await this.isOpen(true) && !hasCliExited()) return true;
          // Else the wait goes on. The time the answer took is Helm's, not the prompt's.
          deadline += took;
          foundRunning = true;
          clear = 0;
          continue;
        }
        if (settled) throw this.cliExited();
        // A CLI can turn paste mode off for a moment while it closes a dialog. The next one may open meanwhile,
        // so the screen is read again after it.
        await sleep(CLI_EXIT_SETTLE_MS);
        settled = true;
        clear = 0;
      }
    } finally {
      waiting.delete(sessionId);
    }
  }

  private isOpen(unreadable: boolean): Promise<boolean> {
    return isChoicePromptOpen(this.facts.sessionId, this.facts.readScreen, unreadable);
  }

  private tellWaiting(): void {
    if (this.toldWaiting) return;
    this.toldWaiting = true;
    this.policy.onWaiting?.();
  }

  private givenUp(): ChoicePromptOpenError {
    return new ChoicePromptOpenError(this.facts.sessionName, this.textWritten);
  }

  private cliExited(): CliExitedAtChoiceError {
    quitAtPrompt.add(this.facts.sessionId);
    return new CliExitedAtChoiceError(this.facts.sessionId, this.facts.sessionName);
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });
