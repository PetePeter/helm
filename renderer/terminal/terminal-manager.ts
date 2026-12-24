/**
 * Terminal Manager — orchestrates multiple embedded terminal instances.
 *
 * Handles creation, switching, resize, PTY IPC data routing, and cleanup.
 * Each terminal is a TerminalView backed by a PTY process on the main side.
 */

import { TerminalView } from './terminal-view.js';
import { fitAndSyncPty } from './fit-and-sync-pty.js';
import { PtyOutputBuffer } from './pty-output-buffer.js';
import { resolveSuccessorSessionId } from './successor-pick.js';
import { BUILTIN_SHELL_CLI_TYPE, type SessionInfo } from '../../src/types/session.js';
import { loadStoredSessions } from '../session-store.js';
import { eventsClient, terminalClient } from '../ipc/clients.js';
import { cliTypeWantsMouseTracking } from '../utils.js';
import { useHandover } from '../composables/useHandover.js';
import { isItemEditorVisible } from '../stores/item-editor-registry.js';
import { HiddenOutputQueue, needsImmediateReply } from './hidden-output-queue.js';

/** The replay tail fed to the list preview on adoption: enough for its last lines, never the whole scrollback. */
const PREVIEW_SEED_CHARS = 32_768;

export interface TerminalSession {
  sessionId: string;
  cliType: string;
  name: string;
  title?: string;
  view: TerminalView;
  element: HTMLElement;
  cwd?: string;
}

export type ManagedTerminalSession = SessionInfo & {
  title?: string;
};

/** A place outside the terminal pane that shows one session's terminal: the plan editor. */
interface GuestPlace {
  sessionId: string;
  host: HTMLElement;
  /** Size to go back to, and the pane it belonged to; null while the session has no terminal here. */
  home: { cols: number; rows: number; paneWidth: number; paneHeight: number } | null;
  onPresence?: (present: boolean) => void;
  observer: ResizeObserver;
  cancelFit: (() => void) | null;
}

/** Bound on re-asking main for its list while sessions keep changing under the call. */
const MAX_LIST_ATTEMPTS = 3;

export class TerminalManager {
  private terminals: Map<string, TerminalSession> = new Map();
  private managedSessions: Map<string, ManagedTerminalSession> = new Map();
  /** Spawn calls in flight: main cannot list these sessions yet. */
  private spawning: Set<string> = new Set();
  /** Failed spawns main's list has not ruled on yet; their output is kept until it does. */
  private failedSpawns: Set<string> = new Set();
  /** Bumped when a session joins or leaves here; a list asked for before that is out of date. */
  private membershipVersion = 0;
  private lastListRequest = 0;
  private lastAppliedList = 0;
  /** membershipVersion the last applied list was current for. */
  private appliedVersion = 0;
  private onListOutdated: (() => void) | null = null;
  private activeSessionId: string | null = null;
  private container: HTMLElement;
  private unsubscribers: Array<() => void> = [];
  private resizeObserver: ResizeObserver | null = null;
  private guest: GuestPlace | null = null;
  private hostHidden = false;
  private revealPending = false;
  private onEmpty: (() => void) | null = null;
  private visibleOrderProvider: (() => string[]) | null = null;
  private onSwitch: ((sessionId: string | null) => void) | null = null;
  private onTitleChangeCallback: ((sessionId: string, title: string) => void) | null = null;
  private pendingFitCancel: (() => void) | null = null;
  private fitDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private fitWatchdog: ReturnType<typeof setInterval> | null = null;
  private outputBuffer: PtyOutputBuffer;
  private returnGapBuffer: Map<string, string[]> = new Map();
  private hiddenOutput = new HiddenOutputQueue();
  private sessionsWithOutput: Set<string> = new Set();
  private firstOutputWaiters: Map<string, Set<(error?: Error) => void>> = new Map();

  constructor(container: HTMLElement) {
    this.container = container;
    this.outputBuffer = new PtyOutputBuffer(50);
    this.setupIpcListeners();
    this.setupResizeObserver();
    this.fitWatchdog = setInterval(() => this.fitActive(), 60_000);
  }

  /** Get the shared PTY output buffer for preview display */
  getOutputBuffer(): PtyOutputBuffer {
    return this.outputBuffer;
  }

  /** Register a callback invoked when the last terminal is destroyed */
  setOnEmpty(callback: () => void): void {
    this.onEmpty = callback;
  }

  /** Register a callback invoked when the sessions held here still need a fresh list from main. */
  setOnListOutdated(callback: () => void): void {
    this.onListOutdated = callback;
  }

  /** Whether main's list was applied since a session last joined or left here. */
  isListCurrent(): boolean {
    return this.appliedVersion === this.membershipVersion;
  }

  setOnSwitch(callback: (sessionId: string | null) => void): void {
    this.onSwitch = callback;
  }

  /**
   * Register the source of visible session order (navList display order, with
   * collapsed-group and in-grid sessions already excluded). Used to
   * hand over to the right terminal when the active one is destroyed or detached.
   * Without a provider — child windows, tests — insertion order is used.
   */
  setVisibleOrderProvider(provider: () => string[]): void {
    this.visibleOrderProvider = provider;
  }

  /** Register a callback invoked when a terminal's OSC title changes */
  setOnTitleChange(callback: (sessionId: string, title: string) => void): void {
    this.onTitleChangeCallback = callback;
  }

  /** Create a new terminal and spawn its PTY process */
  async createTerminal(
    sessionId: string,
    cliType: string,
    command: string,
    args: string[] = [],
    cwd?: string,
    contextText?: string,
    resumeSessionName?: string,
  ): Promise<boolean> {
    if (this.terminals.has(sessionId)) return false;

    const element = document.createElement('div');
    element.className = 'terminal-pane';
    element.dataset.sessionId = sessionId;
    element.style.display = 'none';
    this.container.appendChild(element);

    const view = new TerminalView({
      sessionId,
      container: element,
      mouseTracking: cliTypeWantsMouseTracking(cliType),
      onData: (data) => {
        terminalClient.ptyWrite?.(sessionId, data);
      },
      onScrollInput: (data) => {
        terminalClient.ptyScrollInput?.(sessionId, data);
      },
      isFrozen: () => this.isReadOnly(sessionId),
      onResize: (cols, rows) => {
        terminalClient.ptyResize?.(sessionId, cols, rows);
      },
      onTitleChange: (title) => {
        const sess = this.terminals.get(sessionId);
        if (sess) {
          sess.title = title;
          this.onTitleChangeCallback?.(sessionId, title);
        }
      },
    });

    const name = cliType === BUILTIN_SHELL_CLI_TYPE ? 'Shell' : cliType;
    this.terminals.set(sessionId, { sessionId, cliType, name, view, element, cwd });
    this.upsertManagedSession({
      id: sessionId,
      name,
      cliType,
      processId: 0,
      workingDir: cwd,
    });

    // Intercept right-click before xterm.js processes it (prevents CLIs with
    // mouse tracking from interpreting right-click as paste)
    element.addEventListener('mousedown', (e) => {
      if (e.button === 2) {
        e.stopPropagation();
      }
    }, true);

    // Right-click context menu on the terminal pane
    element.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // Capture selection synchronously before the async import clears it
      const sess = this.terminals.get(sessionId);
      const selectedText = sess?.view?.getSelection() ?? '';
      const hasSelection = sess?.view?.hasSelection() ?? false;
      const position = { x: e.clientX, y: e.clientY };
      import('../stores/modal-bridge.js').then(({ showContextMenu }) => {
        showContextMenu(sessionId, selectedText, hasSelection, position);
      });
    });

    // A new attempt: what an earlier, failed one printed is not this session's output.
    if (this.failedSpawns.delete(sessionId)) this.outputBuffer.clear(sessionId);
    this.spawning.add(sessionId);
    let result: Awaited<ReturnType<NonNullable<typeof terminalClient.ptySpawn>>> | undefined;
    try {
      result = await terminalClient.ptySpawn?.(sessionId, command, args, cwd, cliType, contextText, resumeSessionName);
    } catch (error) {
      this.releaseFailedSpawn(sessionId);
      throw error;
    } finally {
      this.spawning.delete(sessionId);
      this.membershipVersion++;
    }
    console.log(`[TerminalManager] ptySpawn result:`, JSON.stringify(result));
    if (!result?.success) {
      console.error(`[TerminalManager] ptySpawn failed:`, result?.error || 'no result');
      this.releaseFailedSpawn(sessionId);
      return false;
    }

    // Always activate the newly created terminal
    this.switchTo(sessionId);
    this.seatGuest();

    return true;
  }

  /**
   * Let go of a session whose spawn failed, without killing its PTY: main cleans
   * up its own failed spawns, and a PTY that is there after all (a lost answer,
   * an id already running) must live. Main's list then says whether the session
   * exists, which also clears a row that a refresh during the spawn showed.
   */
  private releaseFailedSpawn(sessionId: string): void {
    this.failedSpawns.add(sessionId);
    this.managedSessions.delete(sessionId);
    this.detachTerminal(sessionId);
    this.onListOutdated?.();
  }

  /** Wait for real PTY output, which confirms an interactive shell has started. */
  waitForFirstOutput(sessionId: string, timeoutMs = 10_000): Promise<void> {
    if (this.sessionsWithOutput.has(sessionId)) return Promise.resolve();
    if (!this.terminals.has(sessionId)) return Promise.reject(new Error(`Terminal ${sessionId} is not open`));

    return new Promise((resolve, reject) => {
      let waiters = this.firstOutputWaiters.get(sessionId);
      if (!waiters) {
        waiters = new Set();
        this.firstOutputWaiters.set(sessionId, waiters);
      }

      let timer: ReturnType<typeof setTimeout>;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        waiters!.delete(finish);
        if (waiters!.size === 0) this.firstOutputWaiters.delete(sessionId);
        if (error) reject(error);
        else resolve();
      };

      waiters.add(finish);
      timer = setTimeout(() => {
        finish(new Error(`Shell did not become ready within ${timeoutMs}ms because it produced no output`));
      }, timeoutMs);
    });
  }

  /**
   * Adopt an externally-spawned PTY session (for example, from a paired phone).
   * Creates xterm.js view and registers in the terminal map WITHOUT calling pty:spawn.
   * PTY data routing works automatically via setupIpcListeners which matches by sessionId.
   */
  adoptTerminal(
    sessionId: string,
    cliType: string,
    cwd?: string,
    name?: string,
    replay?: string,
  ): void {
    if (this.terminals.has(sessionId)) return;

    const element = document.createElement('div');
    element.className = 'terminal-pane';
    element.dataset.sessionId = sessionId;
    element.style.display = 'none';
    this.container.appendChild(element);

    const view = new TerminalView({
      sessionId,
      container: element,
      mouseTracking: cliTypeWantsMouseTracking(cliType),
      onData: (data) => {
        terminalClient.ptyWrite?.(sessionId, data);
      },
      onScrollInput: (data) => {
        terminalClient.ptyScrollInput?.(sessionId, data);
      },
      isFrozen: () => this.isReadOnly(sessionId),
      onResize: (cols, rows) => {
        terminalClient.ptyResize?.(sessionId, cols, rows);
      },
      onTitleChange: (title) => {
        const sess = this.terminals.get(sessionId);
        if (sess) {
          sess.title = title;
          this.onTitleChangeCallback?.(sessionId, title);
        }
      },
    });

    this.membershipVersion++;
    const resolvedName = name?.trim() || cliType;
    this.terminals.set(sessionId, { sessionId, cliType, name: resolvedName, view, element, cwd });
    this.upsertManagedSession({
      id: sessionId,
      name: resolvedName,
      cliType,
      processId: 0,
      workingDir: cwd,
    });

    // The main process's raw replay is authoritative (scrollback, screen mode)
    // and already contains everything the grid-return gap buffered. Without it,
    // fall back to the gap buffer.
    const buffered = this.returnGapBuffer.get(sessionId);
    if (replay !== undefined) {
      if (replay) view.writeReplay(replay);
    } else if (buffered?.length) {
      for (const chunk of buffered) view.writeReplay(chunk);
    }
    this.returnGapBuffer.delete(sessionId);
    // The list preview reads the output buffer, not the view: seed it with what the
    // view now shows, or a returned session previews "No output yet" until it prints.
    this.outputBuffer.clear(sessionId);
    if (replay) this.outputBuffer.append(sessionId, replay.slice(-PREVIEW_SEED_CHARS));
    else for (const chunk of buffered ?? []) this.outputBuffer.append(sessionId, chunk);

    element.addEventListener('mousedown', (e) => {
      if (e.button === 2) {
        e.stopPropagation();
      }
    }, true);

    element.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // Capture selection synchronously before the async import clears it
      const sess = this.terminals.get(sessionId);
      const selectedText = sess?.view?.getSelection() ?? '';
      const hasSelection = sess?.view?.hasSelection() ?? false;
      const position = { x: e.clientX, y: e.clientY };
      import('../stores/modal-bridge.js').then(({ showContextMenu }) => {
        showContextMenu(sessionId, selectedText, hasSelection, position);
      });
    });

    this.seatGuest();
    // Don't auto-switch — let the user choose when to look at it
  }

  /** Switch the visible terminal */
  switchTo(sessionId: string): void {
    const session = this.terminals.get(sessionId);
    if (!session) return;

    // Mark switching BEFORE fit/resize to suppress false activity promotion
    terminalClient.ptyMarkSwitching?.(sessionId);

    // Hide current
    if (this.activeSessionId) {
      const current = this.terminals.get(this.activeSessionId);
      if (current && !this.isGuest(this.activeSessionId)) {
        current.element.style.display = 'none';
        current.view.blur();
      }
    }

    // Show new
    this.flushHiddenOutput(sessionId);
    session.element.style.display = 'block';
    this.activeSessionId = sessionId;

    // Fit and focus after layout — double-RAF so the display:block reflow is
    // measured by FitAddon. Cancel pending rAF to avoid stacking on rapid switches.
    this.pendingFitCancel?.();
    this.pendingFitCancel = fitAndSyncPty(
      sessionId,
      session.view,
      (id, cols, rows) => terminalClient.ptyResize?.(id, cols, rows),
    );
    session.view.reveal({ focus: this.mayFocus(sessionId) });

    this.onSwitch?.(sessionId);
  }

  /**
   * Show a session's terminal in another place of this window. Its one xterm moves
   * there and back; a second one would mean a second size and a second set of
   * answers to the CLI's queries. The place is held for the session: a terminal
   * that appears later (back from a grid) is seated too. Only one place at a time.
   * Returns the release, which is safe to call late.
   */
  showElsewhere(sessionId: string, host: HTMLElement, onPresence?: (present: boolean) => void): () => void {
    this.releaseGuest();
    const guest: GuestPlace = {
      sessionId, host, home: null, onPresence, cancelFit: null,
      observer: new ResizeObserver(() => this.scheduleFit()),
    };
    this.guest = guest;
    guest.observer.observe(host);
    this.ensureTerminal(sessionId);
    this.seatGuest();
    if (!guest.home) onPresence?.(false);
    return () => { if (this.guest === guest) this.releaseGuest(); };
  }

  private isGuest(sessionId: string): boolean {
    return this.guest?.sessionId === sessionId;
  }

  /** Behind the plan editor no terminal takes the keyboard, or typing meant for the editor would reach a CLI. */
  private mayFocus(sessionId: string): boolean {
    return this.guest ? this.isGuest(sessionId) : !isItemEditorVisible();
  }

  private seatGuest(): void {
    const guest = this.guest;
    const session = guest && this.terminals.get(guest.sessionId);
    if (!guest || !session || guest.home) return;
    guest.home = {
      ...session.view.getDimensions(),
      paneWidth: this.container.clientWidth,
      paneHeight: this.container.clientHeight,
    };
    this.flushHiddenOutput(guest.sessionId);
    guest.host.appendChild(session.element);
    session.element.style.display = 'block';
    guest.cancelFit = fitAndSyncPty(
      guest.sessionId,
      session.view,
      (id, cols, rows) => terminalClient.ptyResize?.(id, cols, rows),
    );
    session.view.reveal();
    guest.onPresence?.(true);
  }

  private releaseGuest(): void {
    const guest = this.guest;
    if (!guest) return;
    this.guest = null;
    guest.observer.disconnect();
    guest.cancelFit?.();
    const session = this.terminals.get(guest.sessionId);
    if (!session || !guest.home) return;

    const { cols, rows, paneWidth, paneHeight } = guest.home;
    const { clientWidth, clientHeight } = this.container;
    session.view.blur();
    this.container.appendChild(session.element);
    // A hidden pane cannot be measured; one that changed size meanwhile makes the old size wrong.
    if (clientWidth > 0 && clientHeight > 0 && (clientWidth !== paneWidth || clientHeight !== paneHeight)) session.view.fit();
    else session.view.resize(cols, rows);

    if (this.activeSessionId === guest.sessionId) {
      session.view.reveal({ focus: false });
      this.fitActive();
    } else {
      session.element.style.display = 'none';
    }
  }

  /** The guest's terminal is gone; its place stays held until released. */
  private unseatGuest(sessionId: string): void {
    if (!this.guest?.home || !this.isGuest(sessionId)) return;
    this.guest.cancelFit?.();
    this.guest.cancelFit = null;
    this.guest.home = null;
    this.guest.onPresence?.(false);
  }

  /** Get the active session ID */
  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  /** Get the active terminal view (convenience for context menu, etc.) */
  getActiveView(): TerminalView | null {
    if (!this.activeSessionId) return null;
    return this.terminals.get(this.activeSessionId)?.view ?? null;
  }

  /** Move all existing terminal elements to a new host without remounting xterm. */
  adoptHost(nextHost: HTMLElement | null): boolean {
    if (!nextHost || nextHost === this.container) return false;
    for (const session of this.terminals.values()) {
      if (!this.isGuest(session.sessionId)) nextHost.appendChild(session.element);
    }
    this.container = nextHost;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.setupResizeObserver();
    this.fitActive();
    this.revealActive();
    return true;
  }

  /** Focus the currently active terminal */
  focusActive(): void {
    if (this.activeSessionId && this.mayFocus(this.activeSessionId)) {
      const session = this.terminals.get(this.activeSessionId);
      session?.view.focus();
    }
  }

  /** Refit the active terminal after layout changes (e.g. panel resize).
   *  Double-RAF ensures the DOM has fully reflowed before FitAddon measures.
   *  Snapshots the sessionId so a rapid switch between call and execution
   *  doesn't fit the wrong (hidden) terminal. */
  fitActive(): void {
    const sessionId = this.activeSessionId;
    if (!sessionId) return;
    this.pendingFitCancel?.();
    const session = this.terminals.get(sessionId);
    if (!session) return;
    this.pendingFitCancel = fitAndSyncPty(
      sessionId,
      session.view,
      (id, cols, rows) => terminalClient.ptyResize?.(id, cols, rows),
    );
  }

  /** Get all terminal session IDs */
  getSessionIds(): string[] {
    return Array.from(this.terminals.keys());
  }

  /**
   * Make main's list the set of sessions held here. A session main does not list
   * is gone, open terminal or not: pushes can arrive late or out of order, so an
   * open terminal proves nothing. Only a spawn still in flight is exempt.
   */
  hydrateSessions(records: ManagedTerminalSession[]): void {
    const seen = new Set<string>();
    for (const record of records) {
      seen.add(record.id);
      this.upsertManagedSession(record);
    }

    for (const id of new Set([...this.managedSessions.keys(), ...this.terminals.keys(), ...this.failedSpawns])) {
      if (this.spawning.has(id)) continue;
      this.failedSpawns.delete(id);
      if (seen.has(id)) continue;
      this.managedSessions.delete(id);
      this.detachTerminal(id);
      this.outputBuffer.clear(id);
    }
  }

  /**
   * Load main's session list and apply it, unless it is out of date: a later
   * request was already answered, or a session joined or left here after the
   * request (then ask again). Answers can arrive in any order. If no current
   * answer was applied in the end, onListOutdated asks for a later read.
   */
  async hydrateFromStore(): Promise<ManagedTerminalSession[]> {
    try {
      for (let attempt = 0; attempt < MAX_LIST_ATTEMPTS; attempt++) {
        const request = ++this.lastListRequest;
        const version = this.membershipVersion;
        const records = await loadStoredSessions();
        if (request < this.lastAppliedList) break;
        if (version !== this.membershipVersion) continue;
        this.lastAppliedList = request;
        this.appliedVersion = version;
        this.hydrateSessions(records as ManagedTerminalSession[]);
        break;
      }
    } finally {
      if (!this.isListCurrent()) this.onListOutdated?.();
    }
    return this.getManagedSessions();
  }

  /** Get all sessions TerminalManager currently owns, including stored dormant records. */
  getManagedSessions(): ManagedTerminalSession[] {
    const merged = new Map<string, ManagedTerminalSession>();
    for (const [id, record] of this.managedSessions) {
      merged.set(id, { ...record });
    }

    for (const [id, terminal] of this.terminals) {
      const existing = merged.get(id);
      merged.set(id, {
        ...(existing ?? {
          id,
          processId: 0,
          workingDir: terminal.cwd,
        }),
        id,
        name: terminal.name || existing?.name || terminal.cliType,
        cliType: terminal.cliType || existing?.cliType || 'unknown',
        workingDir: terminal.cwd || existing?.workingDir,
        title: terminal.title || existing?.title,
      });
    }

    return Array.from(merged.values());
  }

  /** Remove a session from TerminalManager's durable runtime registry. */
  removeManagedSession(sessionId: string): void {
    this.membershipVersion++;
    this.managedSessions.delete(sessionId);
  }

  /** Get terminal session info */
  getSession(sessionId: string): TerminalSession | undefined {
    return this.terminals.get(sessionId);
  }

  /** Update the display name for a terminal session */
  renameSession(sessionId: string, newName: string): void {
    const session = this.terminals.get(sessionId);
    if (session) {
      session.name = newName;
    }
    const managed = this.managedSessions.get(sessionId);
    if (managed) {
      this.managedSessions.set(sessionId, { ...managed, name: newName });
    }
  }

  /** Get the OSC title for a terminal session */
  getTitle(sessionId: string): string | undefined {
    return this.terminals.get(sessionId)?.title;
  }

  /** Destroy a terminal and kill its PTY */
  destroyTerminal(sessionId: string): void {
    const session = this.terminals.get(sessionId);
    if (!session) return;

    this.membershipVersion++;
    this.finishFirstOutputWaiters(sessionId, new Error(`Terminal ${sessionId} closed before producing output`));
    this.sessionsWithOutput.delete(sessionId);

    session.view.dispose();
    session.element.remove();
    this.terminals.delete(sessionId);
    this.hiddenOutput.delete(sessionId);
    this.managedSessions.delete(sessionId);
    this.unseatGuest(sessionId);

    terminalClient.ptyKill?.(sessionId);
    this.outputBuffer.clear(sessionId);

    this.handOverActive(sessionId);
  }

  /**
   * Hand the active slot over after `sessionId` stopped being managed here.
   * Picks the next session in visible order; when terminals remain but none are
   * visible (all in collapsed groups) we deselect rather than activate a session
   * the user cannot see. onEmpty stays reserved for "no terminals at all".
   */
  /** Frozen, or compacting behind a pending handover: readable, never typed into. */
  private isReadOnly(sessionId: string): boolean {
    return this.managedSessions.get(sessionId)?.frozen === true || useHandover().isPending(sessionId);
  }

  private handOverActive(sessionId: string): void {
    if (this.activeSessionId !== sessionId) return;
    this.activeSessionId = null;

    const remaining = Array.from(this.terminals.keys());
    if (remaining.length === 0) {
      this.onEmpty?.();
      return;
    }

    const visibleOrder = this.visibleOrderProvider?.();
    const next = visibleOrder
      ? resolveSuccessorSessionId(visibleOrder, remaining, sessionId)
      : remaining[0];

    if (next) {
      this.switchTo(next);
    } else {
      this.onSwitch?.(null);
    }
  }

  /** Detach a terminal from this manager without killing the PTY.
   *  Used when a session's terminal moves to a grid window.
   *  When buffer=true, PTY data arriving during the gap is buffered for flush on adoptTerminal. */
  detachTerminal(sessionId: string, buffer = false): void {
    const session = this.terminals.get(sessionId);
    if (!session) return;

    this.finishFirstOutputWaiters(sessionId, new Error(`Terminal ${sessionId} was detached before producing output`));
    session.view.dispose();
    session.element.remove();
    this.terminals.delete(sessionId);
    this.hiddenOutput.delete(sessionId);
    this.unseatGuest(sessionId);
    // A failed spawn may still turn out to be alive: its view is then rebuilt from this.
    if (!this.failedSpawns.has(sessionId)) this.outputBuffer.clear(sessionId);
    if (buffer) this.returnGapBuffer.set(sessionId, []);

    this.handOverActive(sessionId);
  }

  /** Write data to a terminal's display (from PTY output) */
  writeToTerminal(sessionId: string, data: string): void {
    const session = this.terminals.get(sessionId);
    if (session) {
      if (sessionId === this.activeSessionId || this.isGuest(sessionId)) {
        session.view.write(data);
      } else if (needsImmediateReply(data)) {
        this.flushHiddenOutput(sessionId);
        session.view.write(data);
      } else {
        this.hiddenOutput.push(sessionId, data);
      }
    } else if (this.returnGapBuffer.has(sessionId)) {
      // Buffer PTY data during the grid-return gap (detach → adopt)
      const chunks = this.returnGapBuffer.get(sessionId)!;
      chunks.push(data);
      if (chunks.length > 200) chunks.shift(); // cap buffer to prevent unbounded growth
    }
  }

  /** Write output queued while the terminal was hidden. */
  private flushHiddenOutput(sessionId: string): void {
    const pending = this.hiddenOutput.drain(sessionId);
    if (pending) this.terminals.get(sessionId)?.view.write(pending);
  }

  /** Fit all visible terminals to their containers */
  fitAll(): void {
    for (const [, session] of this.terminals) {
      if (session.element.style.display !== 'none') {
        fitAndSyncPty(
          session.sessionId,
          session.view,
          (id, cols, rows) => terminalClient.ptyResize?.(id, cols, rows),
        );
      }
    }
  }

  /** Get the number of terminals */
  getCount(): number {
    return this.terminals.size;
  }

  /** Check if a terminal exists */
  has(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }

  /** Check if a session is an embedded terminal (alias for has) */
  hasTerminal(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }

  /**
   * Materialise a terminal view on-demand for a session that exists in
   * managedSessions (hydrated from store) but has no xterm.js view yet.
   * Replays PtyOutputBuffer scrollback so the user sees history immediately.
   * Idempotent — no-op if the view already exists or session is unknown.
   */
  ensureTerminal(sessionId: string): void {
    if (this.terminals.has(sessionId)) return;

    const managed = this.managedSessions.get(sessionId);
    if (!managed) return;

    const element = document.createElement('div');
    element.className = 'terminal-pane';
    element.dataset.sessionId = sessionId;
    element.style.display = 'none';
    this.container.appendChild(element);

    const view = new TerminalView({
      sessionId,
      container: element,
      mouseTracking: cliTypeWantsMouseTracking(managed.cliType),
      onData: (data) => { terminalClient.ptyWrite?.(sessionId, data); },
      onScrollInput: (data) => { terminalClient.ptyScrollInput?.(sessionId, data); },
      isFrozen: () => this.isReadOnly(sessionId),
      onResize: (cols, rows) => { terminalClient.ptyResize?.(sessionId, cols, rows); },
      onTitleChange: (title) => {
        const sess = this.terminals.get(sessionId);
        if (sess) {
          sess.title = title;
          this.onTitleChangeCallback?.(sessionId, title);
        }
      },
    });

    this.terminals.set(sessionId, {
      sessionId,
      cliType: managed.cliType ?? 'unknown',
      name: managed.name || managed.cliType || 'unknown',
      view,
      element,
      cwd: managed.workingDir,
    });

    // Replay buffered scrollback so user sees history, not a blank screen
    const lines = this.outputBuffer.getLastLines(sessionId, 50);
    if (lines.length > 0) {
      view.writeReplay(lines.join('\n'));
    }

    // Drain the grid-return buffer if a detach→adopt gap was in progress
    const buffered = this.returnGapBuffer.get(sessionId);
    if (buffered?.length) {
      for (const chunk of buffered) view.writeReplay(chunk);
    }
    this.returnGapBuffer.delete(sessionId);

    element.addEventListener('mousedown', (e) => {
      if (e.button === 2) e.stopPropagation();
    }, true);

    element.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const sess = this.terminals.get(sessionId);
      const selectedText = sess?.view?.getSelection() ?? '';
      const hasSelection = sess?.view?.hasSelection() ?? false;
      const position = { x: e.clientX, y: e.clientY };
      import('../stores/modal-bridge.js').then(({ showContextMenu }) => {
        showContextMenu(sessionId, selectedText, hasSelection, position);
      });
    });
    this.seatGuest();
  }

  /** Read last N lines from a terminal's xterm.js buffer */
  getTerminalLines(sessionId: string, count: number): string[] {
    const session = this.terminals.get(sessionId);
    if (!session) return [];
    this.flushHiddenOutput(sessionId);
    return session.view.getBufferLines(count);
  }

  /** Clean up all terminals and listeners */
  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
    this.onListOutdated = null;
    this.releaseGuest();

    for (const id of Array.from(this.terminals.keys())) {
      this.destroyTerminal(id);
    }

    this.pendingFitCancel?.();
    this.pendingFitCancel = null;
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.fitDebounceTimer !== null) {
      clearTimeout(this.fitDebounceTimer);
      this.fitDebounceTimer = null;
    }
    if (this.fitWatchdog !== null) {
      clearInterval(this.fitWatchdog);
      this.fitWatchdog = null;
    }
  }

  /** Set up IPC event listeners for PTY data routing */
  private setupIpcListeners(): void {
    if (eventsClient.onPtyData) {
      this.unsubscribers.push(eventsClient.onPtyData((sessionId: string, data: string) => {
        this.sessionsWithOutput.add(sessionId);
        this.finishFirstOutputWaiters(sessionId);
        this.writeToTerminal(sessionId, data);
        this.outputBuffer.append(sessionId, data);
      }));
    }
    if (eventsClient.onPtyExit) {
      this.unsubscribers.push(eventsClient.onPtyExit((sessionId: string, _exitCode: number) => {
        this.finishFirstOutputWaiters(sessionId, new Error(`Shell exited before producing output`));
        const session = this.terminals.get(sessionId);
        if (session) this.writeToTerminal(sessionId, '\r\n\x1b[33m[Process exited]\x1b[0m\r\n');
      }));
    }
    if (eventsClient.onSessionUpdated) {
      this.unsubscribers.push(eventsClient.onSessionUpdated((session) => {
        const existing = this.managedSessions.get(session.id);
        const terminal = this.terminals.get(session.id);
        if (terminal && session.name?.trim()) terminal.name = session.name;
        if (existing) this.upsertManagedSession({ ...existing, ...session });
      }));
    }
  }

  private upsertManagedSession(record: ManagedTerminalSession): void {
    const existing = this.managedSessions.get(record.id);
    this.managedSessions.set(record.id, {
      ...existing,
      ...record,
      name: record.name || existing?.name || record.cliType,
      processId: record.processId ?? existing?.processId ?? 0,
    });
  }

  private finishFirstOutputWaiters(sessionId: string, error?: Error): void {
    const waiters = this.firstOutputWaiters.get(sessionId);
    if (!waiters) return;
    for (const finish of [...waiters]) finish(error);
  }

  /** Observe container resize to re-fit terminals.
   *  Debounced at 50ms so CSS transitions settle before FitAddon measures. */
  private setupResizeObserver(): void {
    this.resizeObserver = new ResizeObserver((entries) => {
      // A zero-size host means a hidden dock tab (v-show). Coming back from
      // that needs a reveal, not just a fit — see TerminalView.reveal().
      const rect = entries[entries.length - 1]?.contentRect;
      const hidden = !!rect && (rect.width === 0 || rect.height === 0);
      if (this.hostHidden && !hidden) this.revealPending = true;
      this.hostHidden = hidden;
      this.scheduleFit();
    });
    this.resizeObserver.observe(this.container);
  }

  private scheduleFit(): void {
    if (this.fitDebounceTimer !== null) clearTimeout(this.fitDebounceTimer);
    this.fitDebounceTimer = setTimeout(() => {
      this.fitDebounceTimer = null;
      this.fitAll();
      if (this.revealPending && !this.hostHidden) {
        this.revealPending = false;
        this.revealActive();
      }
    }, 50);
  }

  private revealActive(): void {
    const id = this.activeSessionId;
    if (id) this.getActiveView()?.reveal({ focus: this.mayFocus(id) });
  }
}
