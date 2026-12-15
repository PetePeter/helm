/**
 * GridTerminalHost — every xterm a grid window owns, independent of which tiles
 * are on screen.
 *
 * A grid keeps one xterm per session it holds the PTY for. Tiles on another
 * page, or hidden, keep their xterm alive off-screen (so scrollback and the
 * CLI's screen mode survive a page flip) and just stop being drawn: their
 * output is queued, as the main window does for background tabs, and written in
 * one go when the tile comes back.
 *
 * Ownership of the PTY is the main process's (`terminal:attach` succeeds only
 * for the window it routed the session to), so there is never a second writer:
 * `release()` throws the xterm away without a detach call because by then main
 * has already moved the session.
 */

import { HiddenOutputQueue, needsImmediateReply } from '../terminal/hidden-output-queue.js';

/** The slice of TerminalView the host drives; the real class and test fakes both fit. */
export interface GridTerminalViewLike {
  write(data: string): void;
  /** History from a replay: terminal queries in it must not be answered into the PTY. */
  writeReplay(data: string): void;
  fit(): void;
  focus(): void;
  dispose(): void;
  getDimensions(): { cols: number; rows: number };
  setFontSize(px: number): void;
  setInteractive(enabled: boolean): void;
  reveal(options?: { focus?: boolean }): void;
  getSelection(): string;
  hasSelection(): boolean;
  scroll(direction: 'up' | 'down', lines: number): void;
}

export interface GridViewOptions {
  sessionId: string;
  container: HTMLElement;
  fontSize: number;
  mouseTracking: boolean;
  onData: (data: string) => void;
  onScrollInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onTitleChange: (title: string) => void;
}

export interface GridTerminalHostDeps {
  attach(sessionId: string): Promise<{ success: boolean; replay?: string; error?: string } | undefined>;
  createView(options: GridViewOptions): GridTerminalViewLike;
  mouseTrackingFor(sessionId: string): boolean;
  ptyWrite(sessionId: string, data: string): unknown;
  ptyScrollInput(sessionId: string, data: string): unknown;
  ptyResize(sessionId: string, cols: number, rows: number): unknown;
  onTitleChange(sessionId: string, title: string): void;
  /** Sync fit that also tells the PTY the size even when xterm's did not change. */
  fitAndSync(sessionId: string, view: GridTerminalViewLike): () => void;
  fontSize(): number;
  /** Where unmounted xterms live. */
  parking: HTMLElement;
}

interface Entry {
  view: GridTerminalViewLike;
  element: HTMLElement;
  mountedIn: HTMLElement | null;
  cancelFit: (() => void) | null;
}

export class GridTerminalHost {
  private entries = new Map<string, Entry>();
  /** Sessions whose attach is in flight, so a snapshot burst cannot attach twice. */
  private pending = new Set<string>();
  private queue = new HiddenOutputQueue();
  private ownerId: string | null = null;
  private fitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly fitQueue = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: GridTerminalHostDeps) {}

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Take over a session's PTY: attach, then build its xterm from the replay.
   * Resolves false when main refuses (the session is not ours any more).
   */
  async adopt(sessionId: string): Promise<boolean> {
    if (this.entries.has(sessionId)) return true;
    if (this.pending.has(sessionId)) return false;
    this.pending.add(sessionId);
    try {
      const result = await this.deps.attach(sessionId);
      if (this.disposed) return false;
      if (result && !result.success) return false;

      // Built in the same turn as the attach reply: any later `pty:data` is
      // written by write() below, and everything earlier is in the replay.
      const element = document.createElement('div');
      element.className = 'grid-term';
      this.deps.parking.appendChild(element);
      const view = this.deps.createView({
        sessionId,
        container: element,
        fontSize: this.deps.fontSize(),
        mouseTracking: this.deps.mouseTrackingFor(sessionId),
        onData: (data) => { void this.deps.ptyWrite(sessionId, data); },
        onScrollInput: (data) => { void this.deps.ptyScrollInput(sessionId, data); },
        onResize: (cols, rows) => { void this.deps.ptyResize(sessionId, cols, rows); },
        onTitleChange: (title) => this.deps.onTitleChange(sessionId, title),
      });
      if (result?.replay) view.writeReplay(result.replay);
      view.setInteractive(sessionId === this.ownerId);
      this.entries.set(sessionId, { view, element, mountedIn: null, cancelFit: null });
      return true;
    } finally {
      this.pending.delete(sessionId);
    }
  }

  /** Drop a session's xterm without a detach round trip: main already moved the PTY. */
  release(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.cancelFit?.();
    entry.view.dispose();
    entry.element.remove();
    this.entries.delete(sessionId);
    this.queue.delete(sessionId);
    this.fitQueue.delete(sessionId);
    if (this.ownerId === sessionId) this.ownerId = null;
  }

  /** Route `pty:data`. Visible tiles render now; the rest queue until shown. */
  write(sessionId: string, data: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    if (entry.mountedIn || needsImmediateReply(data)) {
      this.flush(sessionId, entry);
      entry.view.write(data);
    } else {
      this.queue.push(sessionId, data);
    }
  }

  /** Show a session's xterm in a tile body and size the PTY to it. */
  mount(sessionId: string, host: HTMLElement): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    if (entry.mountedIn !== host) {
      host.appendChild(entry.element);
      entry.mountedIn = host;
    }
    this.flush(sessionId, entry);
    entry.view.reveal({ focus: false });
    entry.cancelFit?.();
    entry.cancelFit = this.deps.fitAndSync(sessionId, entry.view);
    if (sessionId === this.ownerId) entry.view.focus();
  }

  /** The tile left the screen (page flip, hidden): keep the xterm, stop drawing it. */
  unmount(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || !entry.mountedIn) return;
    entry.cancelFit?.();
    entry.cancelFit = null;
    this.deps.parking.appendChild(entry.element);
    entry.mountedIn = null;
  }

  /** Only the keyboard owner may take input; everyone else is read-only. */
  setOwner(sessionId: string | null): void {
    this.ownerId = sessionId;
    for (const [id, entry] of this.entries) entry.view.setInteractive(id === sessionId);
    if (sessionId) this.entries.get(sessionId)?.view.focus();
  }

  focus(sessionId: string): void {
    this.entries.get(sessionId)?.view.focus();
  }

  /** A scroll binding on the focused tile: its own buffer, or page keys for a full-screen TUI. */
  scroll(sessionId: string, direction: 'up' | 'down', lines: number): void {
    this.entries.get(sessionId)?.view.scroll(direction, lines);
  }

  /** Grid zoom: every xterm changes size, then the mounted ones re-fit. */
  setFontSize(px: number): void {
    for (const entry of this.entries.values()) entry.view.setFontSize(px);
    this.scheduleFitMounted();
  }

  /** Tile or window resized. Debounced: a drag or a zoom burst sends one SIGWINCH, not dozens. */
  scheduleFit(sessionId: string, delayMs = 250): void {
    if (!this.entries.get(sessionId)?.mountedIn) return;
    this.fitQueue.add(sessionId);
    this.armFitTimer(delayMs);
  }

  scheduleFitMounted(delayMs = 250): void {
    for (const [id, entry] of this.entries) if (entry.mountedIn) this.fitQueue.add(id);
    this.armFitTimer(delayMs);
  }

  selectionOf(sessionId: string): { text: string; has: boolean } {
    const view = this.entries.get(sessionId)?.view;
    return { text: view?.getSelection() ?? '', has: view?.hasSelection() ?? false };
  }

  dimensions(sessionId: string): { cols: number; rows: number } | null {
    return this.entries.get(sessionId)?.view.getDimensions() ?? null;
  }

  dispose(): void {
    this.disposed = true;
    if (this.fitTimer !== null) clearTimeout(this.fitTimer);
    this.fitTimer = null;
    for (const id of [...this.entries.keys()]) this.release(id);
    this.queue.clear();
  }

  private flush(sessionId: string, entry: Entry): void {
    const pending = this.queue.drain(sessionId);
    if (pending) entry.view.write(pending);
  }

  private armFitTimer(delayMs: number): void {
    if (this.fitTimer !== null) clearTimeout(this.fitTimer);
    this.fitTimer = setTimeout(() => {
      this.fitTimer = null;
      const ids = [...this.fitQueue];
      this.fitQueue.clear();
      for (const id of ids) {
        const entry = this.entries.get(id);
        if (!entry?.mountedIn) continue;
        entry.cancelFit?.();
        entry.cancelFit = this.deps.fitAndSync(id, entry.view);
      }
    }, delayMs);
  }
}
