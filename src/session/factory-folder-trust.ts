/**
 * Factory members answer their CLI's folder-trust prompt without a person.
 *
 * Every factory worktree is a brand-new folder, and trusting a parent does not cover a child, so
 * every member would sit on the prompt (Claude Code, before the startup-prompt gate, quit on it).
 * The user created the factory for its project: that is the consent, and it reaches no further
 * than the project's own directory and the worktrees Helm cut beside it. Any other session keeps
 * the prompt for its user. The answer is the least persistent "yes" each CLI offers
 * (see startup-prompt-rules.ts).
 *
 * Keys are judged on the rendered screen, never sent blind (UAT U14b: an arrow sent on the dialog's
 * first paint was lost, and the Enter confirmed "No, exit"). One loop reads the screen until it has
 * stopped changing, then: prompt gone → do nothing; accept option selected → Enter; otherwise one
 * move and read again. The screen is re-read before every move, so a wrapping list is never
 * overshot. When the selection can't be verified, Enter is never pressed: the prompt goes to the user.
 */
import { ENTER, folderTrustPromptFor, type FolderTrustPrompt } from '../config/startup-prompt-rules.js';
import { compileCaseInsensitiveRegex } from './pattern-matcher.js';
import type { HookProvider } from './hooks/hook-normaliser.js';
import type { Factory, FactoryEvent } from '../types/factory.js';
import type { SessionInfo } from '../types/session.js';
import { isProjectWorktree, samePath } from './factory-git.js';
import { livePromptMatch, type StartupPromptBlockedEvent } from './startup-prompt-watcher.js';
import { logger } from '../utils/logger.js';

export interface FactoryFolderTrustDeps {
  getSession: (sessionId: string) => SessionInfo | null | undefined;
  /** The CLI type's stored provider: which CLI's dialog this is. */
  providerOf: (cliType: string) => HookProvider | null | undefined;
  getFactory: (factoryId: string) => Factory | null;
  /** The repository the factory works in (session/factory-repos.ts). */
  repoDir: (factory: Factory) => string | undefined;
  write: (sessionId: string, data: string) => void;
  /** The session's rendered screen rows (the startup-prompt watcher's view). */
  readScreen: (sessionId: string) => Promise<string[]>;
  recordEvent: (factoryId: string, event: FactoryEvent) => void;
  /** Between screen reads. */
  pollMs?: number;
}

/** Identical reads in a row before the screen counts as settled (with pollMs, the settle time). */
const SETTLE_READS = 3;
const DEFAULT_POLL_MS = 150;
/** Reads before giving up on a screen that never settles or a cursor that never arrives (~15 s). */
const MAX_READS = 100;
const MAX_MOVES = 3;

/**
 * The label on the lowest row the cursor glyph marks, or null when no row carries it. Lowest: an
 * inline terminal can keep a dead dialog (with its own marked row) above the live one (UAT U14d).
 */
export function selectedOption(screen: readonly string[], marker: string): string | null {
  for (let row = screen.length - 1; row >= 0; row--) {
    const line = screen[row];
    const at = line.indexOf(marker);
    // Only a glyph at the row's start marks a selection (box borders and indentation may precede it).
    if (at >= 0 && /^[\s\u2502|]*$/.test(line.slice(0, at))) return line.slice(at + marker.length).trim();
  }
  return null;
}

type Outcome = 'accepted' | 'gone' | 'unverified';

async function steerAndAccept(sessionId: string, prompt: FolderTrustPrompt, deps: FactoryFolderTrustDeps): Promise<Outcome> {
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const promptRegex = compileCaseInsensitiveRegex(prompt.rule.regex);
  const acceptRegex = compileCaseInsensitiveRegex(prompt.acceptOption);
  if (!promptRegex || !acceptRegex) return 'unverified';
  let last: string | null = null;
  let sameReads = 0;
  let moves = 0;
  for (let reads = 0; reads < MAX_READS; reads++) {
    if (reads > 0) await new Promise<void>(resolve => setTimeout(resolve, pollMs));
    const rows = (await deps.readScreen(sessionId)).map(line => line.trimEnd());
    const screen = rows.join('\n');
    sameReads = screen === last ? sameReads + 1 : 1;
    last = screen;
    if (sameReads < SETTLE_READS) continue;
    if (!livePromptMatch(screen, promptRegex)) return 'gone';
    const selected = selectedOption(rows, prompt.selectedMarker);
    if (selected !== null && acceptRegex.test(selected)) {
      deps.write(sessionId, ENTER);
      return 'accepted';
    }
    if (!prompt.moveKey || moves >= MAX_MOVES) return 'unverified';
    deps.write(sessionId, prompt.moveKey);
    moves++;
    sameReads = 0;
  }
  return 'unverified';
}

/**
 * Answer the prompt when the blocked session is a factory member in its factory's project.
 * Resolves true when it answered (or the prompt left the screen meanwhile), so the caller does not
 * also alert the creator; false leaves the prompt to the user. A repeat
 * (the prompt outlived an answer) is left to the person: pressing again would only loop.
 */
export async function answerFactoryFolderTrust(event: StartupPromptBlockedEvent, deps: FactoryFolderTrustDeps): Promise<boolean> {
  if (event.repeat) return false;
  const session = deps.getSession(event.sessionId);
  const prompt = session ? folderTrustPromptFor(deps.providerOf(session.cliType), event.rule) : undefined;
  const factory = session?.factoryId ? deps.getFactory(session.factoryId) : null;
  const projectDir = factory ? deps.repoDir(factory) : undefined;
  const dir = session?.workingDir;
  if (!session || !prompt || !factory || !projectDir || !dir) return false;
  if (!samePath(dir, projectDir) && !isProjectWorktree(dir, projectDir)) return false;

  const outcome = await steerAndAccept(session.id, prompt, deps);
  if (outcome === 'gone') {
    // Answered by someone else (or the CLI moved on): nothing left to press or to alert about.
    logger.info(`[FactoryFolderTrust] The folder-trust prompt of ${session.name} (${session.id}) left the screen before Helm answered`);
    return true;
  }
  if (outcome === 'unverified') {
    logger.warn(`[FactoryFolderTrust] Left the folder-trust prompt of ${session.name} (${session.id}) to the user: could not see the accept option selected`);
    return false;
  }
  logger.info(`[FactoryFolderTrust] Trusted ${dir} for ${session.name} (${session.id}) in factory ${factory.id}`);
  deps.recordEvent(factory.id, { at: Date.now(), kind: 'trust', text: `trusted folder ${dir} for ${session.name}`, sessionId: session.id });
  return true;
}
