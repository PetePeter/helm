/**
 * Text must never be submitted into a CLI's blocking startup prompt: there an Enter answers the
 * prompt instead of sending a message. Claude Code's folder trust defaults to "No, exit", so a first
 * prompt landing on it quits the CLI. The StartupPromptWatcher marks such a session `blockedOn`;
 * this is what every delivery asks of that mark.
 */
import type { SessionInfo } from '../types/session.js';

export const STARTUP_PROMPT_POLL_MS = 250;

export function isShowingStartupPrompt(session: Pick<SessionInfo, 'blockedOn'> | null | undefined): boolean {
  return session?.blockedOn === 'startup-prompt';
}

/** Why a send to a session on a startup prompt is refused rather than delivered into it. */
export function startupPromptRefusal(session: Pick<SessionInfo, 'name'>): string {
  return `${session.name} is showing a startup prompt (such as Claude's folder-trust prompt); it must be answered first`;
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
    pollMs?: number;
  },
): Promise<void> {
  const pollMs = deps.pollMs ?? STARTUP_PROMPT_POLL_MS;
  const held = async () => isShowingStartupPrompt(deps.getSession(sessionId)) || (await deps.isHeld?.(sessionId) ?? false);
  while (deps.isAlive(sessionId) && await held()) {
    await new Promise<void>(resolve => setTimeout(resolve, pollMs));
  }
}
