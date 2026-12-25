/**
 * Marks a session `blockedOn: 'choice-prompt'` while its CLI sits on a permission or choice prompt in the middle
 * of work, so the lists can show that it waits for the user. Display only: deliveries read the screen themselves
 * (choice-prompt-hold.ts) and ask only for the 'startup-prompt' mark, which StartupPromptWatcher owns.
 *
 * The screen is read after output, never on a clock of its own, so a silent session costs nothing.
 */
import type { SessionManager } from './manager.js';
import type { SessionInfo } from '../types/session.js';
import { findOpenPrompt } from './open-prompt.js';
import { logger } from '../utils/logger.js';

/** Between two reads of a session that is not marked, and how long a prompt must stay to be marked. */
export const CHOICE_READ_INTERVAL_MS = 1_000;
/** From output to a read when none was due yet, and between the two clear reads that end a mark. */
export const CHOICE_SETTLE_MS = 250;

type Mark = SessionInfo['blockedOn'];
type Sessions = Pick<SessionManager, 'getSession' | 'updateSession' | 'on' | 'off'>;

export interface ChoicePromptWatcherOptions {
  sessions: Sessions;
  /** The session's visible rows (PtyManager.getTerminalViewport). Empty when it has no terminal. */
  readScreen: (sessionId: string) => Promise<string[]>;
  /** The CLI is gone and its shell is left (PtyManager.hasCliLeftShell): its dead dialog asks nothing. */
  hasCliExited: (sessionId: string) => boolean;
}

interface WatchState {
  timer?: ReturnType<typeof setTimeout>;
  reading: boolean;
  /** Output came while the screen was being read. */
  outputWhileReading: boolean;
  lastReadAt: number;
  /** The options of a prompt seen once and not marked yet. */
  candidate: string | null;
  /** A marked session's last read showed no prompt. */
  missed: boolean;
}

/** The start-up watcher's own write. Its clear must leave a mark that is not its own. */
export function writeStartupMark(sessions: Pick<Sessions, 'getSession' | 'updateSession'>, sessionId: string, mark: Mark): void {
  if (!mark && sessions.getSession(sessionId)?.blockedOn !== 'startup-prompt') return;
  sessions.updateSession(sessionId, { blockedOn: mark });
}

export class ChoicePromptWatcher {
  private readonly states = new Map<string, WatchState>();
  private readonly frozen = new Set<string>();

  constructor(private readonly options: ChoicePromptWatcherOptions) {
    options.sessions.on('session:starting', this.onStarting);
    options.sessions.on('session:removed', this.onRemoved);
    options.sessions.on('session:updated', this.onUpdated);
  }

  processOutput(sessionId: string): void {
    const session = this.options.sessions.getSession(sessionId);
    if (!session || session.frozen) return;
    const state = this.stateOf(sessionId);
    if (state.reading) {
      state.outputWhileReading = true;
      return;
    }
    // A pending read sees this output too.
    if (state.timer) return;
    this.schedule(sessionId, state, this.delayAfterOutput(session, state));
  }

  dispose(): void {
    this.options.sessions.off('session:starting', this.onStarting);
    this.options.sessions.off('session:removed', this.onRemoved);
    this.options.sessions.off('session:updated', this.onUpdated);
    for (const sessionId of [...this.states.keys()]) this.drop(sessionId);
    this.frozen.clear();
  }

  /** A new CLI in the same session: what the old one asked is gone. */
  private readonly onStarting = ({ sessionId }: { sessionId: string }): void => {
    this.drop(sessionId);
    this.setMark(sessionId, undefined);
  };

  private readonly onRemoved = ({ sessionId }: { sessionId: string }): void => {
    this.drop(sessionId);
    this.frozen.delete(sessionId);
  };

  private readonly onUpdated = ({ id, frozen }: SessionInfo): void => {
    if (!!frozen === this.frozen.has(id)) return;
    if (frozen) {
      this.frozen.add(id);
      this.drop(id);
      // After this event has reached every listener: a change made inside it would arrive before it, and
      // the older event would then put the mark back in the windows.
      queueMicrotask(() => {
        if (this.options.sessions.getSession(id)?.frozen) this.setMark(id, undefined);
      });
      return;
    }
    this.frozen.delete(id);
    // A prompt still open prints nothing, so look once.
    this.schedule(id, this.stateOf(id), CHOICE_SETTLE_MS);
  };

  private stateOf(sessionId: string): WatchState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { reading: false, outputWhileReading: false, lastReadAt: 0, candidate: null, missed: false };
      this.states.set(sessionId, state);
    }
    return state;
  }

  private drop(sessionId: string): void {
    clearTimeout(this.states.get(sessionId)?.timer);
    this.states.delete(sessionId);
  }

  private delayAfterOutput(session: Pick<SessionInfo, 'blockedOn'>, state: WatchState): number {
    if (session.blockedOn === 'choice-prompt') return CHOICE_SETTLE_MS;
    return Math.max(CHOICE_SETTLE_MS, state.lastReadAt + CHOICE_READ_INTERVAL_MS - Date.now());
  }

  private schedule(sessionId: string, state: WatchState, delayMs: number): void {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.read(sessionId, state);
    }, delayMs);
  }

  private async read(sessionId: string, state: WatchState): Promise<void> {
    state.reading = true;
    state.outputWhileReading = false;
    let rows: string[] = [];
    try {
      rows = await this.options.readScreen(sessionId);
    } catch (error) {
      logger.debug(`[ChoicePromptWatcher] Could not read screen for ${sessionId}: ${String(error)}`);
    }
    state.reading = false;
    state.lastReadAt = Date.now();
    // Removed, restarted or frozen meanwhile: what was read belongs to the past.
    if (this.states.get(sessionId) !== state) return;
    const session = this.options.sessions.getSession(sessionId);
    if (!session) return this.drop(sessionId);

    const next = rows.length > 0 ? this.judge(session, state, rows) : this.retryDelay(state);
    if (next !== null) this.schedule(sessionId, state, next);
    else if (state.outputWhileReading) this.schedule(sessionId, state, this.delayAfterOutput(session, state));
  }

  /** An unreadable screen says nothing; a second look that was due is still due. */
  private retryDelay(state: WatchState): number | null {
    return state.candidate !== null || state.missed ? CHOICE_READ_INTERVAL_MS : null;
  }

  /** Acts on one screen. Returns when to look again, or null when the next output decides. */
  private judge(session: SessionInfo, state: WatchState, rows: string[]): number | null {
    const prompt = this.options.hasCliExited(session.id) ? null : findOpenPrompt(rows);
    if (session.blockedOn === 'choice-prompt') {
      state.candidate = null;
      if (prompt !== null) {
        state.missed = false;
        return null;
      }
      // A redraw can be read half done, so one screen without the prompt does not end it.
      if (!state.missed) {
        state.missed = true;
        return CHOICE_SETTLE_MS;
      }
      state.missed = false;
      this.setMark(session.id, undefined);
      return null;
    }
    state.missed = false;
    if (prompt === null || session.blockedOn) {
      state.candidate = null;
      return null;
    }
    // The same options twice: a list that is still being printed grows in between.
    if (state.candidate !== prompt) {
      state.candidate = prompt;
      return CHOICE_READ_INTERVAL_MS;
    }
    state.candidate = null;
    this.setMark(session.id, 'choice-prompt');
    return null;
  }

  /** Writes only this watcher's own mark, over nothing else, and only a change. */
  private setMark(sessionId: string, mark: 'choice-prompt' | undefined): void {
    const session = this.options.sessions.getSession(sessionId);
    if (!session || session.blockedOn !== (mark ? undefined : 'choice-prompt')) return;
    this.options.sessions.updateSession(sessionId, { blockedOn: mark });
  }
}
