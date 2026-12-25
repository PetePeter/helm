import { EventEmitter } from 'node:events';
import type { StartupPromptRule } from '../config/loader.js';
import { CodexIdleSign } from './codex-idle-sign.js';
import { findOpenPrompt, hasComposerBelow } from './open-prompt.js';
import { setShowsUnknownChoice } from './startup-prompt-gate.js';
import { compileCaseInsensitiveRegex } from './pattern-matcher.js';
import { logger } from '../utils/logger.js';

export interface StartupPromptStart {
  sessionId: string;
  cliType: string;
  creatorSessionId?: string;
}

export interface StartupPromptBlockedEvent {
  sessionId: string;
  cliType: string;
  creatorSessionId?: string;
  excerpt: string;
  /** The matched rule's regex source: names which prompt it is. Empty for a choice screen no rule knows. */
  rule: string;
  repeat: boolean;
}

/** A CLI that quit during startup, leaving its held first prompt with nowhere to go (UAT U14c). */
export interface StartupCliExitedEvent {
  sessionId: string;
  cliType: string;
  creatorSessionId?: string;
}

export interface StartupPromptWatcherOptions {
  /** The CLI type's known prompts; null when its owner switched prompt detection off. */
  getPrompts: (cliType: string) => StartupPromptRule[] | null;
  updateSession: (sessionId: string, updates: { blockedOn: 'startup-prompt' | undefined }) => void;
  /** The session's visible terminal rows, controls applied (PtyManager.getTerminalViewport). */
  readScreen: (sessionId: string) => Promise<string[]>;
  /**
   * True for a CLI that reports readiness (its SessionStart hook): until then a first prompt is held,
   * since its startup prompt may not have painted yet.
   */
  awaitsReady?: (sessionId: string) => boolean;
  /**
   * True for a CLI that reports nothing: its first prompt is held until its screen has settled. False for a
   * plain shell, which is only held while a prompt shows.
   */
  awaitsSettled?: (sessionId: string) => boolean;
  /** True for a CLI that says when it can take a prompt (Codex, codex-idle-sign.ts): held until then, for a while. */
  awaitsIdleSign?: (sessionId: string) => boolean;
  /** The CLI has bracketed paste on (PtyManager.isBracketedPasteEnabled): it reads input. */
  isPasteEnabled?: (sessionId: string) => boolean;
  /** The CLI is gone and its shell is left (PtyManager.hasCliLeftShell). */
  hasCliExited?: (sessionId: string) => boolean;
  startupWindowMs?: number;
  reminderDelayMs?: number;
}

interface CompiledPrompt {
  source: string;
  regex: RegExp;
}

/** A choice screen no rule names: held and reported like the others, never answered. */
const UNKNOWN_CHOICE: CompiledPrompt = { source: '', regex: /(?!)/ };

interface WatchState extends StartupPromptStart {
  prompts: CompiledPrompt[];
  startupTimer: ReturnType<typeof setTimeout>;
  reminderTimer?: ReturnType<typeof setTimeout>;
  blockedPrompt?: CompiledPrompt;
  /** The live match's text, for reminders. */
  excerpt?: string;
  /** Readiness arrived; the watch ends as soon as no prompt is on screen. */
  ready: boolean;
  /** When output last arrived; undefined before the first. */
  lastOutputAt?: number;
  /** The screen settled with no prompt on it. A prompt that shows later starts the wait again. */
  settled: boolean;
  idleSign: CodexIdleSign;
  /** Since when the idle sign can be expected: the CLI reads input, and its last prompt was answered. */
  idleSignDueSince: number;
  gaveUpOnIdleSign: boolean;
  /** The CLI Helm started was seen to quit: whatever runs in this terminal now, Helm did not start. */
  sawCliExit: boolean;
  /** The screen read in flight, and whether output arrived since it started. */
  checking?: Promise<void>;
  recheck: boolean;
}

const DEFAULT_STARTUP_WINDOW_MS = 60_000;
const DEFAULT_REMINDER_DELAY_MS = 30_000;
/** Silence that counts as settled once the CLI reads input. */
const SETTLED_QUIET_MS = 300;
/** The same for a CLI that never turns bracketed paste on: long, as the silence of a slow start looks alike. */
const SETTLED_QUIET_WITHOUT_PASTE_MS = 5_000;
/** How long a prompt waits for the idle sign: 95% of live Codex starts were ready within 11 s (P-3141). */
const IDLE_SIGN_BUDGET_MS = 20_000;
const MAX_EXCERPT_LENGTH = 240;
/** Non-blank lines a live dialog may show below its matched line: its other options and footer. */
const MAX_LINES_BELOW_PROMPT = 4;

/**
 * The lowest match of `regex` on `screen`, only while it is the live bottom of the screen. An inline
 * TUI leaves a dead dialog in place above whatever came next (exit text, a relaunched CLI), so a
 * match with real content below it is gone, not blocking (UAT U14d). So is one above the CLI's idle
 * composer: a resumed conversation can quote a prompt's wording.
 */
export function livePromptMatch(screen: string, regex: RegExp): RegExpMatchArray | null {
  const all = [...screen.matchAll(new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`))];
  const match = all[all.length - 1];
  if (!match || match.index === undefined) return null;
  const lineEnd = screen.indexOf('\n', match.index + match[0].length);
  const below = lineEnd < 0 ? [] : screen.slice(lineEnd + 1).split('\n').filter(line => line.trim());
  if (below.length > MAX_LINES_BELOW_PROMPT) return null;
  const lastRow = screen.slice(0, match.index + match[0].length).split('\n').length - 1;
  return hasComposerBelow(screen.split('\n'), lastRow) ? null : match;
}

/**
 * Observes a new CLI's startup screen and reports trust prompts without answering them.
 *
 * It judges what the terminal shows now, not the output stream: TUIs repaint their dialogs in place
 * (cursor home, erase, redraw), so a prompt's text is never "the end of the output", and a prompt
 * already answered is gone from the screen even though its bytes are still in the history.
 */
export class StartupPromptWatcher extends EventEmitter {
  private readonly watches = new Map<string, WatchState>();
  /** Every watched session's start, kept past the watch so a later exit can still be attributed. */
  private readonly starts = new Map<string, StartupPromptStart>();
  private readonly exitReported = new Set<string>();
  /** Starts that showed a prompt, until the CLI is seen running past it. Kept for one that quit there. */
  private readonly prompted = new Set<string>();
  private readonly startupWindowMs: number;
  private readonly reminderDelayMs: number;

  constructor(private readonly options: StartupPromptWatcherOptions) {
    super();
    this.startupWindowMs = options.startupWindowMs ?? DEFAULT_STARTUP_WINDOW_MS;
    this.reminderDelayMs = options.reminderDelayMs ?? DEFAULT_REMINDER_DELAY_MS;
  }

  /**
   * Arm for any CLI: known prompts by their rules, others by the shape of a choice screen. A CLI type
   * whose rules were emptied is left alone.
   */
  watch(start: StartupPromptStart): void {
    this.finish(start.sessionId, true);
    this.starts.set(start.sessionId, start);
    this.exitReported.delete(start.sessionId);
    this.prompted.delete(start.sessionId);
    let configured: StartupPromptRule[] | null;
    try {
      configured = this.options.getPrompts(start.cliType);
    } catch (error) {
      logger.warn(`[StartupPromptWatcher] Could not load prompts for ${start.cliType}: ${String(error)}`);
      return;
    }
    if (!configured) return;
    const prompts = configured.flatMap((rule, index) => {
      if (!rule || typeof rule.regex !== 'string' || !rule.regex.trim()) {
        logger.warn(`[StartupPromptWatcher] Missing regex for ${start.cliType}[${index}]`);
        return [];
      }
      const regex = compileCaseInsensitiveRegex(rule.regex);
      if (!regex) {
        logger.warn(`[StartupPromptWatcher] Invalid regex for ${start.cliType}[${index}]: ${rule.regex}`);
        return [];
      }
      return [{ source: rule.regex, regex }];
    });
    const state: WatchState = {
      ...start,
      prompts,
      ready: false,
      settled: false,
      idleSign: new CodexIdleSign(),
      idleSignDueSince: Date.now(),
      gaveUpOnIdleSign: false,
      sawCliExit: false,
      recheck: false,
      startupTimer: setTimeout(() => { void this.endStartupWindow(start.sessionId); }, this.startupWindowMs),
    };
    this.watches.set(start.sessionId, state);
  }

  /** Output arrived: re-read the screen. Prompts are judged on it alone; only the idle sign is in the chunk. */
  processOutput(sessionId: string, rawText = ''): void {
    const state = this.watches.get(sessionId);
    if (!state) return;
    state.lastOutputAt = Date.now();
    state.idleSign.observe(rawText);
    if (this.options.hasCliExited?.(sessionId)) state.sawCliExit = true;
    void this.check(state);
  }

  /**
   * A correlated hook means the CLI is ready for its first instruction. A prompt still on screen keeps
   * the watch (and the hold) until it is answered: hook order is the CLI's business, not a guarantee.
   */
  markReady(sessionId: string): void {
    const state = this.watches.get(sessionId);
    if (!state) return;
    state.ready = true;
    // Judged on a fresh read: the dialog may have painted since the last check.
    void this.check(state);
  }

  /**
   * Whether a text delivery must wait: a startup prompt is on screen now (read fresh, so a dialog
   * painted after the last check still counts), or the CLI is not up yet: it reports readiness and has
   * not done so, its idle sign has not come, or it reports nothing and its screen has not settled. The
   * startup window ends each wait.
   */
  async isHoldingDelivery(sessionId: string): Promise<boolean> {
    const state = this.watches.get(sessionId);
    if (!state) return false;
    await this.check(state);
    if (this.watches.get(sessionId) !== state) return false;
    if (state.blockedPrompt) return true;
    if (this.options.awaitsReady?.(sessionId)) return state.prompts.length > 0;
    // Its own word decides: a screen that keeps repainting would never count as settled.
    if (this.options.awaitsIdleSign?.(sessionId)) return this.isIdleSignDue(state);
    if (!this.options.awaitsSettled?.(sessionId)) return false;
    // Judged right after the screen read above, so output that came since makes it noisy again.
    state.settled ||= this.isQuiet(state);
    return !state.settled;
  }

  /** Bounded, so a CLI version without the sign still gets its prompt; lost-prompt.ts repairs one sent too early. */
  private isIdleSignDue(state: WatchState): boolean {
    if (state.idleSign.seen || state.gaveUpOnIdleSign) return false;
    // Not even reading input yet: a slow start, not a version without the sign. The startup window bounds it.
    if (this.options.isPasteEnabled?.(state.sessionId) === false) state.idleSignDueSince = Date.now();
    if (Date.now() - state.idleSignDueSince < IDLE_SIGN_BUDGET_MS) return true;
    state.gaveUpOnIdleSign = true;
    logger.warn(`[StartupPromptWatcher] First prompt released for ${state.sessionId}: no idle sign from ${state.cliType} within ${IDLE_SIGN_BUDGET_MS / 1000} s`);
    return false;
  }

  private isQuiet(state: WatchState): boolean {
    if (state.lastOutputAt === undefined) return false;
    const needed = this.options.isPasteEnabled?.(state.sessionId) ? SETTLED_QUIET_MS : SETTLED_QUIET_WITHOUT_PASTE_MS;
    return Date.now() - state.lastOutputAt >= needed;
  }

  /** Whether the CLI Helm started in this terminal has quit since; also true once start-up is no longer watched. */
  hasStartedCliQuit(sessionId: string): boolean {
    return this.watches.get(sessionId)?.sawCliExit ?? true;
  }

  /** Whether this start showed a prompt the CLI is not yet known to have got past. */
  wasPrompted(sessionId: string): boolean {
    return this.prompted.has(sessionId);
  }

  /** A held delivery found the CLI gone: say so once per spawn, for whoever started it. */
  reportCliExited(sessionId: string): void {
    const start = this.starts.get(sessionId);
    if (!start || this.exitReported.has(sessionId)) return;
    this.exitReported.add(sessionId);
    this.emit('cli-exited', {
      sessionId,
      cliType: start.cliType,
      ...(start.creatorSessionId ? { creatorSessionId: start.creatorSessionId } : {}),
    } satisfies StartupCliExitedEvent);
  }

  /** Drop timers without mutating a session that is already being removed. */
  removeSession(sessionId: string): void {
    this.finish(sessionId, false);
    this.starts.delete(sessionId);
    this.exitReported.delete(sessionId);
    this.prompted.delete(sessionId);
  }

  dispose(): void {
    for (const sessionId of [...this.watches.keys()]) this.finish(sessionId, true);
    this.starts.clear();
    this.exitReported.clear();
    this.prompted.clear();
    this.removeAllListeners();
  }

  /**
   * The window bounds watching a CLI that never shows a prompt. One still waiting on its answer stays
   * watched: clearing blockedOn under a live prompt would release a held initial prompt into it. The
   * screen is read once more first, so a prompt painted a moment ago still holds.
   */
  private async endStartupWindow(sessionId: string): Promise<void> {
    const state = this.watches.get(sessionId);
    if (!state) return;
    await this.check(state);
    if (this.watches.get(sessionId) !== state) return;
    if (!state.blockedPrompt) {
      this.endWatch(sessionId);
      return;
    }
    state.startupTimer = setTimeout(() => { void this.endStartupWindow(sessionId); }, this.startupWindowMs);
  }

  private async repeatIfStillBlocked(state: WatchState): Promise<void> {
    state.reminderTimer = undefined;
    const before = state.blockedPrompt;
    if (!before) return;
    await this.check(state);
    if (this.watches.get(state.sessionId) !== state || state.blockedPrompt !== before || !state.excerpt) return;
    this.emitBlocked(state, state.excerpt, true);
  }

  /** Serialised per session: one read at a time, re-run once if output arrived meanwhile. */
  private check(state: WatchState): Promise<void> {
    if (state.checking) {
      state.recheck = true;
      return state.checking;
    }
    const run = async (): Promise<void> => {
      do {
        state.recheck = false;
        let rows: string[];
        try {
          rows = (await this.options.readScreen(state.sessionId)).map(line => line.trimEnd());
        } catch (error) {
          logger.debug(`[StartupPromptWatcher] Could not read screen for ${state.sessionId}: ${String(error)}`);
          return;
        }
        if (this.watches.get(state.sessionId) !== state) return;
        this.judge(state, rows);
      } while (state.recheck && this.watches.get(state.sessionId) === state);
    };
    state.checking = run().finally(() => { state.checking = undefined; });
    return state.checking;
  }

  private judge(state: WatchState, rows: string[]): void {
    const screen = rows.join('\n');
    // A dialog's question sits above its options: when several rules match, the lowest on screen is
    // the one to name, since the current rules (which say how to answer) anchor on option labels.
    const found = state.prompts
      .map(prompt => ({ prompt, match: livePromptMatch(screen, prompt.regex) }))
      .filter(candidate => candidate.match)
      .sort((a, b) => (b.match?.index ?? 0) - (a.match?.index ?? 0))[0];
    if (found?.match) return this.block(state, found.prompt, found.match[0]);
    const choice = findOpenPrompt(rows);
    if (choice) return this.block(state, UNKNOWN_CHOICE, choice);
    this.clearBlocked(state);
    if (state.ready) this.endWatch(state.sessionId);
  }

  /** Start-up is over. A CLI still running got past its prompts, so quitting later is no start-up exit. */
  private endWatch(sessionId: string): void {
    if (!this.options.hasCliExited?.(sessionId)) this.prompted.delete(sessionId);
    this.finish(sessionId, true);
  }

  private block(state: WatchState, prompt: CompiledPrompt, excerpt: string): void {
    state.excerpt = excerpt;
    state.settled = false;
    this.prompted.add(state.sessionId);
    if (state.blockedPrompt === prompt) return;

    const wasBlocked = Boolean(state.blockedPrompt);
    this.clearReminder(state);
    state.blockedPrompt = prompt;
    setShowsUnknownChoice(state.sessionId, prompt === UNKNOWN_CHOICE);
    if (!wasBlocked) this.updateBlockedOn(state.sessionId, 'startup-prompt');
    this.emitBlocked(state, excerpt, false);
    state.reminderTimer = setTimeout(() => { void this.repeatIfStillBlocked(state); }, this.reminderDelayMs);
  }

  private emitBlocked(state: WatchState, matchedText: string, repeat: boolean): void {
    const excerpt = matchedText.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, MAX_EXCERPT_LENGTH).trim();
    this.emit('blocked', {
      sessionId: state.sessionId,
      cliType: state.cliType,
      ...(state.creatorSessionId ? { creatorSessionId: state.creatorSessionId } : {}),
      excerpt,
      rule: state.blockedPrompt?.source ?? '',
      repeat,
    } satisfies StartupPromptBlockedEvent);
  }

  private clearBlocked(state: WatchState): void {
    if (!state.blockedPrompt) return;
    state.blockedPrompt = undefined;
    state.idleSignDueSince = Date.now();
    setShowsUnknownChoice(state.sessionId, false);
    this.clearReminder(state);
    this.updateBlockedOn(state.sessionId, undefined);
  }

  private clearReminder(state: WatchState): void {
    if (state.reminderTimer) clearTimeout(state.reminderTimer);
    state.reminderTimer = undefined;
  }

  private finish(sessionId: string, clearBlocked: boolean): void {
    const state = this.watches.get(sessionId);
    if (!state) return;
    clearTimeout(state.startupTimer);
    this.clearReminder(state);
    this.watches.delete(sessionId);
    setShowsUnknownChoice(sessionId, false);
    if (clearBlocked) this.clearBlocked(state);
  }

  private updateBlockedOn(sessionId: string, blockedOn: 'startup-prompt' | undefined): void {
    try {
      this.options.updateSession(sessionId, { blockedOn });
    } catch (error) {
      logger.debug(`[StartupPromptWatcher] Could not update session ${sessionId}: ${String(error)}`);
    }
  }
}
