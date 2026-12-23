/**
 * Whether Helm may press Esc or type a prompt into a session on its own. Only
 * where the CLI is up and can act on it, and where a key can not answer a
 * question or lose what the user typed. In doubt the answer is no.
 */
import type { SessionInfo } from '../types/session.js';
import { findOpenPrompt } from './open-prompt.js';
import { isShowingStartupPrompt } from './startup-prompt-gate.js';

export interface TypeIntoFacts {
  isRunning(sessionId: string): boolean;
  /** On Windows the PTY outlives a CLI that quit, as a plain shell. */
  hasCliExited(sessionId: string): boolean;
  /** Whether a hook came from the session since Helm started. */
  hookSeen(sessionId: string): boolean;
  hasUnsentInput(sessionId: string): boolean;
  /** The visible rows of its terminal. */
  readScreen(sessionId: string): Promise<string[]>;
  /** When this Helm had its sessions back. */
  startedAt: number;
  now(): number;
}

/** The part that needs no waiting, so it can be asked again right before a key is written. */
export function whyNotNow(session: SessionInfo | null, facts: TypeIntoFacts): string | null {
  if (!session || session.remote || session.comfyUiTool) return 'no terminal of its own';
  if (session.frozen) return 'frozen';
  if (session.hookStall || isOutOfQuota(session, facts.now())) return 'stopped by a limit';
  if (!facts.isRunning(session.id) || facts.hasCliExited(session.id)) return 'not running';
  // A session that is being restored or resumed has shown no life yet.
  if (!facts.hookSeen(session.id) && !((session.lastPromptAt ?? 0) > facts.startedAt)) return 'not heard from since Helm started';
  if (isShowingStartupPrompt(session)) return 'at a startup prompt';
  if (facts.hasUnsentInput(session.id)) return 'unsent text of the user';
  return null;
}

/** The screen when Helm may type into the session, else why not. */
export async function screenToTypeInto(
  getSession: () => SessionInfo | null,
  facts: TypeIntoFacts,
): Promise<{ screen: string[] } | { refused: string }> {
  const refused = whyNotNow(getSession(), facts);
  if (refused) return { refused };
  let screen: string[];
  try {
    screen = await facts.readScreen(getSession()!.id);
  } catch {
    return { refused: 'its screen can not be read' };
  }
  if (findOpenPrompt(screen) !== null) return { refused: 'waiting for a choice' };
  // The session may have changed while the screen was read.
  const changed = whyNotNow(getSession(), facts);
  return changed ? { refused: changed } : { screen };
}

/** Codex reports no stall, so there the quota reading is all there is. */
function isOutOfQuota({ quotaUsage }: SessionInfo, now: number): boolean {
  return [quotaUsage?.fiveHour, quotaUsage?.weekly]
    .some((window) => window !== undefined && window.usedPercent >= 100 && window.resetsAtEpochMs > now);
}
