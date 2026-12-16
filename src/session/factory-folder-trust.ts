/**
 * Factory members answer Claude Code's folder-trust prompt without a person.
 *
 * Every factory worktree is a brand-new folder, and trusting a parent does not cover a child, so
 * every member Claude would sit on the prompt (and, before the startup-prompt gate, quit on it).
 * The user created the factory for its project: that is the consent, and it reaches no further
 * than the project's own directory and the worktrees Helm cut beside it. Any other session keeps
 * the prompt for its user.
 */
import { CLAUDE_FOLDER_TRUST_ACCEPT_KEYS, CLAUDE_FOLDER_TRUST_PROMPT } from '../config/startup-prompt-rules.js';
import type { Factory, FactoryEvent } from '../types/factory.js';
import type { SessionInfo } from '../types/session.js';
import { isProjectWorktree, samePath } from './factory-git.js';
import type { StartupPromptBlockedEvent } from './startup-prompt-watcher.js';
import { SUBMIT_SETTLE_DELAY_MS } from './delivery-context.js';
import { logger } from '../utils/logger.js';

export interface FactoryFolderTrustDeps {
  getSession: (sessionId: string) => SessionInfo | null | undefined;
  getFactory: (factoryId: string) => Factory | null;
  projectDir: (projectId: string) => string | undefined;
  write: (sessionId: string, data: string) => void;
  recordEvent: (factoryId: string, event: FactoryEvent) => void;
  /** Between keypresses, so the TUI reads the arrow before the Enter. */
  keyGapMs?: number;
}

/**
 * Answer the prompt when the blocked session is a factory member in its factory's project.
 * Resolves true when it answered, so the caller does not also alert the creator. A repeat
 * (the prompt outlived an answer) is left to the person: pressing again would only loop.
 */
export async function answerFactoryFolderTrust(event: StartupPromptBlockedEvent, deps: FactoryFolderTrustDeps): Promise<boolean> {
  if (event.repeat || event.rule !== CLAUDE_FOLDER_TRUST_PROMPT.regex) return false;
  const session = deps.getSession(event.sessionId);
  const factory = session?.factoryId ? deps.getFactory(session.factoryId) : null;
  const projectDir = factory ? deps.projectDir(factory.projectId) : undefined;
  const dir = session?.workingDir;
  if (!session || !factory || !projectDir || !dir) return false;
  if (!samePath(dir, projectDir) && !isProjectWorktree(dir, projectDir)) return false;

  const gap = deps.keyGapMs ?? SUBMIT_SETTLE_DELAY_MS;
  for (const [index, key] of CLAUDE_FOLDER_TRUST_ACCEPT_KEYS.entries()) {
    if (index > 0) await new Promise<void>(resolve => setTimeout(resolve, gap));
    deps.write(session.id, key);
  }
  logger.info(`[FactoryFolderTrust] Trusted ${dir} for ${session.name} (${session.id}) in factory ${factory.id}`);
  deps.recordEvent(factory.id, { at: Date.now(), kind: 'trust', text: `trusted folder ${dir} for ${session.name}`, sessionId: session.id });
  return true;
}
