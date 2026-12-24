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

/**
 * Sessions whose startup prompt Helm is answering itself, from the prompt until it is known to be left to the
 * user. Read together with `blockedOn`, which ends it once the prompt is gone.
 */
const answering = new Set<string>();

export function setHelmAnswering(sessionId: string, isAnswering: boolean): void {
  if (isAnswering) answering.add(sessionId);
  else answering.delete(sessionId);
}

/** A startup prompt shows and nobody but the user will answer it. */
export function isStartupPromptLeftToUser(session: Pick<SessionInfo, 'id' | 'blockedOn'> | null | undefined): boolean {
  return isShowingStartupPrompt(session) && !answering.has(session!.id);
}

const SHELL_PROGRAM = /^(?:cmd|powershell|pwsh|bash|sh|zsh|fish|nu|wsl)(?:\.exe)?$/i;
/** Arguments that leave a shell interactive. Any other may give it a command or script to run, so it counts as one. */
const INTERACTIVE_SHELL_ARGS = /^(?:\s+(?:\/[adqu]|\/[efv]:(?:on|off)|-nologo|-noprofile|-nop|-noexit|-(?:executionpolicy|ep)\s+\w+|-i|-l|-il|-li|--login|(?:-d|--distribution)\s+[\w.-]+))*\s*$/i;

/**
 * Whether a session's command line starts a plain interactive shell (none: the bare PTY shell). Judged by the
 * command line, as a CLI type without a provider can be a shell or an agent Helm does not know, also one started
 * through a shell (`cmd /c mycli`), and only the agent has a start-up to wait for.
 */
export function launchesPlainShell(commandLine: string | undefined): boolean {
  const program = /^\s*(?:"([^"]*)"|(\S+))/.exec(commandLine ?? '');
  if (!program) return true;
  return SHELL_PROGRAM.test((program[1] ?? program[2]).split(/[\\/]/).pop()!)
    && INTERACTIVE_SHELL_ARGS.test(commandLine!.slice(program[0].length));
}

/**
 * Sessions whose blocking screen is a choice no start-up rule knows: as likely a permission prompt in the middle
 * of work, in the first minute of a CLI that never says it is ready. Read only while the session is blocked.
 */
const unknownChoice = new Set<string>();

export function setShowsUnknownChoice(sessionId: string, isUnknown: boolean): void {
  if (isUnknown) unknownChoice.add(sessionId);
  else unknownChoice.delete(sessionId);
}

/** Why a send to a session on a startup prompt is refused rather than delivered into it. */
export function startupPromptRefusal(session: Pick<SessionInfo, 'id' | 'name'>): string {
  if (unknownChoice.has(session.id)) return `${session.name} is waiting for a choice; it must be answered first`;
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
