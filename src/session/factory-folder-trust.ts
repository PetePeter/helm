/**
 * Helm answers a CLI's folder-trust dialog, only for the folder it started that CLI in: the dialog must show
 * the session's working directory (a factory member's may also show its own repository). Codex's shows no
 * folder, so there the command line Helm started it with has to prove the folder. Anything unclear is left
 * to the user.
 *
 * Keys are judged on the rendered screen, never sent blind (UAT U14b: an arrow sent on the dialog's
 * first paint was lost, and the Enter confirmed "No, exit"). One loop reads the screen until it has
 * stopped changing, then: prompt gone → do nothing; accept option selected → Enter; otherwise one
 * move and read again. The screen is re-read before every move, so a wrapping list is never
 * overshot. When the selection can't be verified, Enter is never pressed: the prompt goes to the user.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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
  /** The command line Helm started this session's CLI with; undefined once that CLI has quit. */
  launchCommand: (sessionId: string) => string | undefined;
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
 * The label on the lowest row one of the `markers` glyphs marks, or null when no row carries it. Lowest: an
 * inline terminal can keep a dead dialog (with its own marked row) above the live one (UAT U14d).
 */
export function selectedOption(screen: readonly string[], markers: string): string | null {
  for (let row = screen.length - 1; row >= 0; row--) {
    // Only a glyph at the row's start marks a selection (box borders and indentation may precede it).
    const line = screen[row].replace(/^[\s\u2502|]+/, '');
    if (line && markers.includes(line[0])) return line.slice(1).trim();
  }
  return null;
}

const stripBorders = (row: string): string => row.replace(/^[\s\u2502|]+|[\s\u2502|]+$/g, '');
const ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\/|\\\\)/i;
/** Rows a path and the text right under it may take; more is no layout Helm knows. */
const MAX_PATH_ROWS = 8;

/** The live dialog's rows between its title and its options, borders stripped; null when its title is not on screen. */
function dialogBody(rows: readonly string[], prompt: FolderTrustPrompt, title: RegExp, accept: RegExp): string[] | null {
  const text = rows.map(stripBorders);
  const isMarked = (row: string) => row !== '' && prompt.selectedMarker.includes(row[0]);
  const isOption = (row: string) => isMarked(row) || accept.test(row);
  let acceptRow = text.length - 1;
  while (acceptRow >= 0 && !accept.test(isMarked(text[acceptRow]) ? text[acceptRow].slice(1).trim() : text[acceptRow])) acceptRow--;
  let titleRow = acceptRow - 1;
  while (titleRow >= 0 && !title.test(text[titleRow])) titleRow--;
  if (titleRow < 0) return null;
  const body = text.slice(titleRow + 1);
  return body.slice(0, body.findIndex(isOption));
}

/**
 * Whether the dialog shows one of `folders`. A long path wraps, and the screen does not say how: at the edge
 * (no space lost) or at a space, and text may follow it without a gap. So read the rows every way they can be
 * read. The folder shown exists, since a CLI runs in it; when another reading of the same rows, or of these
 * and the next, exists too (`X:\repo` + `-old`), it is unclear which one is meant. A reading of fewer rows is
 * no doubt: the rest of our path would then be dialog text. A POSIX path can also wrap right before a `/`, so
 * a row that starts with one continues the path above it, and only a reading that includes it counts.
 */
function shownFolder(body: readonly string[], folders: readonly string[]): 'expected' | 'other' | 'none' {
  const starts = body.flatMap((row, index) => (ABSOLUTE_PATH.test(row) ? [index] : []));
  if (starts.length === 0) return 'none';
  const gap = body.indexOf('', starts[0]);
  const run = body.slice(starts[0], gap < 0 ? undefined : gap);
  const lastStart = starts[starts.length - 1] - starts[0];
  const continues = (index: number) => index < starts[0] + run.length && body[starts[0]].startsWith('/') && body[index].startsWith('/');
  if (!starts.slice(1).every(continues)) return 'other';
  if (run.length > MAX_PATH_ROWS) return 'other';
  let readings = [run[0]];
  let found = false;
  for (let row = 0; row < run.length; row++) {
    if (row > 0) readings = readings.flatMap(path => [`${path}${run[row]}`, `${path} ${run[row]}`]);
    if (row < lastStart) continue;
    const isOurs = (path: string) => folders.some(folder => samePath(path, folder));
    found ||= readings.some(isOurs);
    if (found && readings.some(path => !isOurs(path) && existsSync(path))) return 'other';
  }
  return found ? 'expected' : 'other';
}

/** Whether a CLI started in `dir` with this command line also works there: no `cd` before it, no -C/--cd to elsewhere. When in doubt it does not. */
export function launchStaysIn(commandLine: string, dir: string): boolean {
  if (/(?:^|[\s&|;("'])(?:cd|chdir|pushd|set-location)(?=[\s/\\.])/i.test(commandLine)) return false;
  const tokens = (commandLine.match(/(?:"[^"]*"|[^\s"])+/g) ?? []).map(token => token.replace(/"/g, ''));
  return tokens.every((token, index) => {
    // A quoted argument can be a command line of its own: cmd /c "codex --cd …".
    if (/\s/.test(token) && !launchStaysIn(token, dir)) return false;
    const glued = /^(?:-C=?|--cd=)(.+)$/.exec(token)?.[1];
    if (glued === undefined && token !== '-C' && token !== '--cd') return true;
    const target = glued ?? tokens[index + 1];
    return target !== undefined && samePath(resolve(dir, target), dir);
  });
}

type Outcome = 'accepted' | 'gone' | 'unverified';

async function steerAndAccept(sessionId: string, prompt: FolderTrustPrompt, deps: FactoryFolderTrustDeps, folders: readonly string[]): Promise<Outcome> {
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const promptRegex = compileCaseInsensitiveRegex(prompt.rule.regex);
  const acceptRegex = compileCaseInsensitiveRegex(prompt.acceptOption);
  const titleRegex = compileCaseInsensitiveRegex(prompt.title);
  if (!promptRegex || !acceptRegex || !titleRegex) return 'unverified';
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
    const body = dialogBody(rows, prompt, titleRegex, acceptRegex);
    const shown = body && shownFolder(body, folders);
    if (shown !== 'expected' && (shown !== 'none' || prompt.namesFolder)) return 'unverified';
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
 * Answer a recognized folder prompt for the session's working directory.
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
  if (!session || !prompt || !dir) return false;
  if (session.factoryId && (!factory || !projectDir ||
    (!samePath(dir, projectDir) && !isProjectWorktree(dir, projectDir)))) return false;

  if (!prompt.namesFolder) {
    const command = deps.launchCommand(session.id);
    if (command === undefined || !launchStaysIn(command, dir)) {
      logger.warn(`[FactoryFolderTrust] Left the folder-trust prompt of ${session.name} (${session.id}) to the user: it names no folder, and the command line does not prove one`);
      return false;
    }
  }

  const outcome = await steerAndAccept(session.id, prompt, deps, projectDir ? [dir, projectDir] : [dir]);
  if (outcome === 'gone') {
    // Answered by someone else (or the CLI moved on): nothing left to press or to alert about.
    logger.info(`[FactoryFolderTrust] The folder-trust prompt of ${session.name} (${session.id}) left the screen before Helm answered`);
    return true;
  }
  if (outcome === 'unverified') {
    logger.warn(`[FactoryFolderTrust] Left the folder-trust prompt of ${session.name} (${session.id}) to the user: could not see ${dir} on it with the accept option selected`);
    return false;
  }
  logger.info(`[FactoryFolderTrust] Trusted ${dir} for ${session.name} (${session.id})`);
  if (factory) deps.recordEvent(factory.id, { at: Date.now(), kind: 'trust', text: `trusted folder ${dir} for ${session.name}`, sessionId: session.id });
  return true;
}
