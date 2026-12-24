import type { SessionInfo } from '../types/session.js';
import type { StartupCliExitedEvent, StartupPromptBlockedEvent } from './startup-prompt-watcher.js';
import { ChoicePromptOpenError, CliExitedAtChoiceError } from './choice-prompt-hold.js';
import { logger } from '../utils/logger.js';

export interface StartupPromptRoutingDependencies {
  getSession: (sessionId: string) => SessionInfo | null;
  sendSystemReminder: (sessionId: string, text: string) => Promise<void>;
  notify: (sessionId: string, title: string, content: string) => void;
}

/** Route the detected prompt to its live local creator, or alert on the blocked session. */
export async function routeStartupPrompt(
  event: StartupPromptBlockedEvent,
  dependencies: StartupPromptRoutingDependencies,
): Promise<void> {
  // No rule: a menu Helm knows only by its shape, so it says what the options are.
  const what = event.rule ? 'a startup prompt' : 'a startup choice Helm does not know';
  const message = `Session ${event.sessionId} (${event.cliType}) is blocked by ${what}: ${event.excerpt}`;
  await routeToCreator(event, message, 'Startup prompt blocked', dependencies);
}

/** The CLI quit during startup (e.g. "No, exit" on its trust dialog): its held first prompt was dropped. */
export async function routeStartupExit(
  event: StartupCliExitedEvent,
  dependencies: StartupPromptRoutingDependencies,
): Promise<void> {
  const message = `Session ${event.sessionId} (${event.cliType}) exited during startup; its first prompt was not delivered. Restart the session to retry.`;
  await routeToCreator(event, message, 'CLI exited at startup', dependencies);
}

/** Text Helm sent by itself was given up at an open permission or choice prompt. Holds the reason, never the text. */
export interface LostAtPromptEvent {
  sessionId: string;
  reason: string;
}

/** Why a delivery was lost at an open prompt; null for any other failure. */
export function lostAtPromptReason(error: unknown): string | null {
  return error instanceof ChoicePromptOpenError || error instanceof CliExitedAtChoiceError ? error.message : null;
}

/** The first prompt of a session never went in: its creator handed out that work, so it is told first. */
export async function routeLostContext(
  event: LostAtPromptEvent,
  dependencies: StartupPromptRoutingDependencies,
): Promise<void> {
  const session = dependencies.getSession(event.sessionId);
  if (!session) return; // Closed meanwhile: nobody waits for it.
  const message = `The first prompt of session ${event.sessionId} was given up: ${event.reason}`;
  await routeToCreator({ sessionId: event.sessionId, creatorSessionId: session.createdBySessionId }, message, 'First prompt not delivered', dependencies);
}

async function routeToCreator(
  event: { sessionId: string; creatorSessionId?: string },
  message: string,
  title: string,
  dependencies: StartupPromptRoutingDependencies,
): Promise<void> {
  const creatorSessionId = event.creatorSessionId;
  if (creatorSessionId && dependencies.getSession(creatorSessionId)) {
    try {
      await dependencies.sendSystemReminder(creatorSessionId, message);
      return;
    } catch (error) {
      logger.warn(`[StartupPromptRouting] Creator delivery failed for ${creatorSessionId}: ${String(error)}`);
    }
  }
  dependencies.notify(event.sessionId, title, message);
}
