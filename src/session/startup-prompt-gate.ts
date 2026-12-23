/**
 * Text must never be submitted into a CLI's blocking startup prompt: there an Enter answers the
 * prompt instead of sending a message. Claude Code's folder trust defaults to "No, exit", so a first
 * prompt landing on it quits the CLI. The StartupPromptWatcher marks such a session `blockedOn`;
 * this is what every delivery asks of that mark.
 */
import type { SessionInfo } from '../types/session.js';

export const STARTUP_PROMPT_POLL_MS = 250;
/** How long a released hold waits out Claude Code's brief bracketed-paste "off" after its trust dialog is answered. */
export const CLI_EXIT_SETTLE_MS = 1_500;

/** A held delivery whose CLI quit during startup: the PTY now runs the bare shell, which must not get the text. */
export class CliExitedError extends Error {
  constructor(readonly sessionId: string) {
    super(`The CLI in session ${sessionId} exited during startup; its held prompt was dropped`);
    this.name = 'CliExitedError';
  }
}

export function isShowingStartupPrompt(session: Pick<SessionInfo, 'blockedOn'> | null | undefined): boolean {
  return session?.blockedOn === 'startup-prompt';
}

/** Why a send to a session on a startup prompt is refused rather than delivered into it. */
export function startupPromptRefusal(session: Pick<SessionInfo, 'name'>): string {
  return `${session.name} is showing a startup prompt (such as a folder-trust or sign-in choice); it must be answered first`;
}

/**
 * Resolves once the session is past its startup prompt, or gone. No time budget: a person may take
 * as long as they like to answer, and the alternative is answering "No, exit" for them. `isHeld`
 * asks the StartupPromptWatcher, which reads the screen fresh, so a prompt painted after the last
 * output check still holds the write; `blockedOn` covers a session it no longer watches.
 */
export async function waitWhileStartupPrompt(
  sessionId: string,
  deps: {
    getSession: (sessionId: string) => Pick<SessionInfo, 'blockedOn'> | null | undefined;
    isAlive: (sessionId: string) => boolean;
    isHeld?: (sessionId: string) => Promise<boolean>;
    /**
     * The CLI announced bracketed paste and has dropped it since. Asked only of a delivery that was
     * held, or whose start showed a prompt (UAT U14c): on Windows the PTY outlives its CLI as cmd.exe, so a CLI that quit at
     * its trust dialog would otherwise have its first prompt typed into the shell.
     */
    hasCliExited?: (sessionId: string) => boolean;
    /** This start showed a prompt: the CLI may have quit there before this delivery came to look. */
    wasPrompted?: (sessionId: string) => boolean;
    onCliExited?: (sessionId: string) => void;
    pollMs?: number;
    exitSettleMs?: number;
  },
  /** The delivery was called off: stop waiting. The writer checks it again right before it writes. */
  isCancelled: () => boolean = () => false,
): Promise<void> {
  const pollMs = deps.pollMs ?? STARTUP_PROMPT_POLL_MS;
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const held = async () => isShowingStartupPrompt(deps.getSession(sessionId)) || (await deps.isHeld?.(sessionId) ?? false);
  let wasHeld = false;
  while (!isCancelled() && deps.isAlive(sessionId) && await held()) {
    wasHeld = true;
    await sleep(pollMs);
  }
  if (isCancelled() || !(wasHeld || deps.wasPrompted?.(sessionId)) || !deps.hasCliExited?.(sessionId)) return;
  // Claude Code turns the mode off while its trust dialog is answered, then on again as it starts.
  await sleep(deps.exitSettleMs ?? CLI_EXIT_SETTLE_MS);
  if (isCancelled() || !deps.isAlive(sessionId) || !deps.hasCliExited(sessionId)) return;
  deps.onCliExited?.(sessionId);
  throw new CliExitedError(sessionId);
}
