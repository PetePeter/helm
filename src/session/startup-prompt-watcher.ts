import { EventEmitter } from 'node:events';
import type { StartupPromptRule } from '../config/loader.js';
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
  /** The matched rule's regex source: names which prompt it is. */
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
  getPrompts: (cliType: string) => StartupPromptRule[];
  updateSession: (sessionId: string, updates: { blockedOn: 'startup-prompt' | undefined }) => void;
  /** The session's visible terminal rows, controls applied (PtyManager.getTerminalViewport). */
  readScreen: (sessionId: string) => Promise<string[]>;
  /**
   * True for a CLI that reports readiness (its SessionStart hook): until then a first prompt is held,
   * since its startup prompt may not have painted yet. Others are only held while a prompt shows.
   */
  awaitsReady?: (sessionId: string) => boolean;
  startupWindowMs?: number;
  reminderDelayMs?: number;
}

interface CompiledPrompt {
  source: string;
  regex: RegExp;
}

interface WatchState extends StartupPromptStart {
  prompts: CompiledPrompt[];
  startupTimer: ReturnType<typeof setTimeout>;
  reminderTimer?: ReturnType<typeof setTimeout>;
  blockedPrompt?: CompiledPrompt;
  /** The live match's text, for reminders. */
  excerpt?: string;
  /** Readiness arrived; the watch ends as soon as no prompt is on screen. */
  ready: boolean;
  /** The screen read in flight, and whether output arrived since it started. */
  checking?: Promise<void>;
  recheck: boolean;
}

const DEFAULT_STARTUP_WINDOW_MS = 60_000;
const DEFAULT_REMINDER_DELAY_MS = 30_000;
const MAX_EXCERPT_LENGTH = 240;
/** Non-blank lines a live dialog may show below its matched line: its other options and footer. */
const MAX_LINES_BELOW_PROMPT = 4;

/**
 * The lowest match of `regex` on `screen`, only while it is the live bottom of the screen. An inline
 * TUI leaves a dead dialog in place above whatever came next (exit text, a relaunched CLI), so a
 * match with real content below it is gone, not blocking (UAT U14d).
 */
export function livePromptMatch(screen: string, regex: RegExp): RegExpMatchArray | null {
  const all = [...screen.matchAll(new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`))];
  const match = all[all.length - 1];
  if (!match || match.index === undefined) return null;
  const lineEnd = screen.indexOf('\n', match.index + match[0].length);
  const below = lineEnd < 0 ? [] : screen.slice(lineEnd + 1).split('\n').filter(line => line.trim());
  return below.length <= MAX_LINES_BELOW_PROMPT ? match : null;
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
  private readonly startupWindowMs: number;
  private readonly reminderDelayMs: number;

  constructor(private readonly options: StartupPromptWatcherOptions) {
    super();
    this.startupWindowMs = options.startupWindowMs ?? DEFAULT_STARTUP_WINDOW_MS;
    this.reminderDelayMs = options.reminderDelayMs ?? DEFAULT_REMINDER_DELAY_MS;
  }

  /** Arm only configured CLI types; unknown types stay inert. */
  watch(start: StartupPromptStart): void {
    this.finish(start.sessionId, true);
    this.starts.set(start.sessionId, start);
    this.exitReported.delete(start.sessionId);
    let configured: StartupPromptRule[];
    try {
      configured = this.options.getPrompts(start.cliType);
    } catch (error) {
      logger.warn(`[StartupPromptWatcher] Could not load prompts for ${start.cliType}: ${String(error)}`);
      return;
    }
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
    if (!prompts.length) return;

    const state: WatchState = {
      ...start,
      prompts,
      ready: false,
      recheck: false,
      startupTimer: setTimeout(() => this.endStartupWindow(start.sessionId), this.startupWindowMs),
    };
    this.watches.set(start.sessionId, state);
  }

  /** Output arrived: re-read the screen. Only the rendered screen is judged, never the chunk. */
  processOutput(sessionId: string, _rawText?: string): void {
    const state = this.watches.get(sessionId);
    if (state) void this.check(state);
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
   * painted after the last check still counts), or a CLI that reports readiness has not yet done so.
   */
  async isHoldingDelivery(sessionId: string): Promise<boolean> {
    const state = this.watches.get(sessionId);
    if (!state) return false;
    await this.check(state);
    if (this.watches.get(sessionId) !== state) return false;
    return Boolean(state.blockedPrompt) || Boolean(this.options.awaitsReady?.(sessionId));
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
  }

  dispose(): void {
    for (const sessionId of [...this.watches.keys()]) this.finish(sessionId, true);
    this.starts.clear();
    this.exitReported.clear();
    this.removeAllListeners();
  }

  /**
   * The window bounds watching a CLI that never shows a prompt. One still waiting on its answer stays
   * watched: clearing blockedOn under a live prompt would release a held initial prompt into it.
   */
  private endStartupWindow(sessionId: string): void {
    const state = this.watches.get(sessionId);
    if (!state) return;
    if (!state.blockedPrompt) {
      this.finish(sessionId, true);
      return;
    }
    state.startupTimer = setTimeout(() => this.endStartupWindow(sessionId), this.startupWindowMs);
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
        let screen: string;
        try {
          screen = (await this.options.readScreen(state.sessionId)).map(line => line.trimEnd()).join('\n');
        } catch (error) {
          logger.debug(`[StartupPromptWatcher] Could not read screen for ${state.sessionId}: ${String(error)}`);
          return;
        }
        if (this.watches.get(state.sessionId) !== state) return;
        this.judge(state, screen);
      } while (state.recheck && this.watches.get(state.sessionId) === state);
    };
    state.checking = run().finally(() => { state.checking = undefined; });
    return state.checking;
  }

  private judge(state: WatchState, screen: string): void {
    // A dialog's question sits above its options: when several rules match, the lowest on screen is
    // the one to name, since the current rules (which say how to answer) anchor on option labels.
    const found = state.prompts
      .map(prompt => ({ prompt, match: livePromptMatch(screen, prompt.regex) }))
      .filter(candidate => candidate.match)
      .sort((a, b) => (b.match?.index ?? 0) - (a.match?.index ?? 0))[0];
    if (!found?.match) {
      this.clearBlocked(state);
      if (state.ready) this.finish(state.sessionId, true);
      return;
    }
    state.excerpt = found.match[0];
    if (state.blockedPrompt === found.prompt) return;

    const wasBlocked = Boolean(state.blockedPrompt);
    this.clearReminder(state);
    state.blockedPrompt = found.prompt;
    if (!wasBlocked) this.updateBlockedOn(state.sessionId, 'startup-prompt');
    this.emitBlocked(state, found.match[0], false);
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
