import { EventEmitter } from 'events';
import { createRequire } from 'node:module';
import { logger } from '../utils/logger.js';
import { validateProjectDirectory } from './validation.js';
import { getActiveSandbox } from '../utils/sandbox-state.js';
import { mergeEnv } from '../utils/env-merge.js';
import {
  buildPastePayload,
  BRACKETED_PASTE_POLL_MS,
  BRACKETED_PASTE_READY_BUDGET_MS,
  RENAME_QUIET_BUDGET_MS,
  RENAME_QUIET_POLL_MS,
  RENAME_QUIET_WINDOW_MS,
  SUBMIT_SETTLE_DELAY_MS,
  type TextDeliveryOptions,
} from './delivery-context.js';
import { BracketedPasteTracker } from './bracketed-paste-tracker.js';
import { TerminalReplayBuffer } from './terminal-replay-buffer.js';
import { TerminalOutputBuffer, type TerminalOutputMode, type TerminalTail } from './terminal-output-buffer.js';
import { TerminalScreenBuffer, type TerminalScreenTail } from './terminal-screen-buffer.js';
import { FreshPtyTrees } from './pty-tree-end.js';
import { endOrphansOnClose } from './pty-orphans.js';
import { guardPidKill } from './pty-safe-kill.js';
import { ParentProbe } from './process-parents.js';
import { launchesPlainShell } from './startup-prompt-gate.js';

/** All the waiting a quit does for terminals. Below 5 s: app-quit.ts caps the whole cleanup there. */
const CLOSE_LIMIT_MS = 3_000;
/** Until then terminals close in turn. The rest close together and have what is left of the limit. */
const CLOSE_IN_TURN_MS = 2_000;
/** How long one slow terminal holds up the next. */
const CLOSE_STEP_MS = 250;
const EXIT_POLL_MS = 10;

const esmRequire = createRequire(import.meta.url);

/**
 * How a PTY write registers on the activity dots.
 *
 * 'input'  — real stdin. Marks the session active, whoever the caller is.
 * 'scroll' — scrollback keys. The redraw they provoke is not new work, and
 *            promoting it would turn every scroll green (invariant 8).
 * 'system' — an app-owned reminder. It must not fabricate user activity or
 *            restart the idle timer (invariant 8).
 */
export type WriteIntent = 'input' | 'scroll' | 'system';

export interface PtyProcess {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData: (callback: (data: string) => void) => void;
  onExit: (callback: (exitCode: { exitCode: number; signal?: number }) => void) => void;
}

export interface PtySpawnOptions {
  sessionId: string;
  /** CLI command to spawn (escaped with args via escapeShellArg). Ignored when rawCommand is set. */
  command?: string;
  args?: string[];
  /** Raw command string written to shell stdin as-is (no escaping). Use for resume commands like `copilot --continue`. */
  rawCommand?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

export interface PtyFactory {
  spawn(
    file: string,
    args: string[],
    options: { name?: string; cols?: number; rows?: number; cwd?: string; env?: Record<string, string> },
  ): PtyProcess;
}

/**
 * Escape a shell argument to prevent metacharacter injection.
 * On Windows (PowerShell): wraps in single quotes, escapes internal single quotes.
 * On Unix (bash): wraps in single quotes, escapes internal single quotes.
 * Simple alphanumeric/hyphen/dot values are passed through unchanged.
 */
function escapeShellArg(arg: string): string {
  if (/^[a-zA-Z0-9._\-/\\:]+$/.test(arg)) return arg;
  if (process.platform === 'win32') {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Resolve the shell (and args) that backs a PTY.
 *
 * Windows: cmd.exe with no args — the historical default shell.
 *
 * macOS/Linux: the user's own login shell ($SHELL, e.g. /bin/zsh) started as an
 * interactive login shell (-il) so it sources the user's profile
 * (.zprofile/.zshrc, .bash_profile/.profile) — exactly like a real terminal tab.
 * This is critical for GUI-launched .app bundles: launchd hands the app only a
 * stripped PATH (/usr/bin:/bin:/usr/sbin:/sbin), so without sourcing the profile
 * the PTY can't find user-installed CLIs like `claude` (~/.local/bin) or Homebrew
 * tools (/opt/homebrew/bin). $SHELL is preferred over bash because PATH additions
 * typically live in the user's actual shell's rc files, not bash's. `npm start`
 * from a terminal didn't show the bug because it already inherited the full PATH.
 */
export function resolvePtyShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] } {
  if (platform === 'win32') return { file: 'cmd.exe', args: [] };
  return { file: env.SHELL || 'bash', args: ['-il'] };
}

/** Resolves once a session may take automatic input, or at once when the delivery was called off. */
export type DeliveryGate = (sessionId: string, isCancelled?: () => boolean) => Promise<void>;

/**
 * Manages PTY processes for embedded terminals.
 *
 * Accepts an optional PtyFactory for dependency injection so tests can
 * provide a mock without requiring the native node-pty module.
 *
 * Events:
 * - 'data' (sessionId: string, data: string) — PTY output
 * - 'exit' (sessionId: string, exitCode: number) — PTY exited
 * - 'exit-recovered' (sessionId: string, exitCode: number) — PTY exited, but its
 *   exit interceptor replaced it with a new process, so no 'exit' follows
 */
export class PtyManager extends EventEmitter {
  private ptys: Map<string, PtyProcess> = new Map();
  /** Every terminal started here whose shell is not known to have ended, also after kill(). Quitting waits for these. */
  private readonly living = new Set<PtyProcess>();
  /** The living ones whose exit event came too early; see noteExit(). */
  private readonly reportedEarly = new Set<PtyProcess>();
  /** Terminals whose session was already closed: they are not closed a second time. */
  private readonly closing = new WeakSet<PtyProcess>();
  /** Set once the app is quitting — see beginShutdown(). */
  private shuttingDown = false;
  private factory: PtyFactory;
  /** Real terminals only: an injected factory's pids are not processes of ours. */
  private freshTrees?: FreshPtyTrees;
  /** Real terminals only, for the same reason, unless a test brings its own. */
  private parentProbe?: Pick<ParentProbe, 'read'>;
  /** Marks a session active on stdin. Injected so PtyManager stays free of StateDetector. */
  private activityMarker?: (sessionId: string) => void;
  /** False for a session that may not receive stdin (frozen). Injected so PtyManager stays free of SessionManager. */
  private writeGate?: (sessionId: string) => boolean;
  private deliveryGate?: DeliveryGate;
  private terminalOutputBuffer = new TerminalOutputBuffer();
  /** The raw stream, deep enough to rebuild a terminal elsewhere with its scrollback. */
  private terminalReplayBuffer = new TerminalReplayBuffer();
  private terminalScreenBuffer = new TerminalScreenBuffer();
  /** Main-process view of each CLI's DEC 2004 state, for sessions with no renderer. */
  private bracketedPaste = new BracketedPasteTracker();
  private writeCounts: Map<string, number> = new Map();
  /** Last-known PTY dimensions per session (node-pty's PtyProcess does not expose cols/rows). */
  private sizes: Map<string, { cols: number; rows: number }> = new Map();
  /** Sessions whose size came from a real renderer fit rather than the spawn default. */
  private fitted = new Set<string>();
  /** Timestamp of each session's most recent PTY output, for quiet-window waits. */
  private lastOutputAt: Map<string, number> = new Map();
  /** The command line each CLI was started with. */
  private launchCommands: Map<string, string> = new Map();
  /** One-shot exit handlers, bound to the process they were set for. */
  private exitInterceptors = new Map<string, { pty: PtyProcess; handler: (exitCode: number) => boolean }>();

  constructor(factory?: PtyFactory, parentProbe?: Pick<ParentProbe, 'read'>) {
    super();
    this.parentProbe = parentProbe ?? (factory ? undefined : new ParentProbe());
    if (factory) {
      this.factory = factory;
    } else {
      this.freshTrees = new FreshPtyTrees();
      // Lazy-load node-pty at runtime to avoid import errors in test environments.
      this.factory = {
        spawn: (file, args, opts) => {
          const pty = esmRequire('node-pty');
          const from = Date.now();
          const terminal = pty.spawn(file, args, opts);
          guardPidKill(terminal);
          endOrphansOnClose(terminal, { from, to: Date.now() }, () => this.shuttingDown);
          return terminal;
        },
      };
    }
  }

  /** Spawn a new PTY process. */
  spawn(options: PtySpawnOptions): PtyProcess {
    const { sessionId, command, args = [], rawCommand, cwd, cols = 120, rows = 30, env } = options;

    if (this.ptys.has(sessionId)) {
      throw new Error(`PTY already exists for session: ${sessionId}`);
    }

    const { file: shell, args: shellArgs } = resolvePtyShell();

    // A requested cwd is part of the caller's intent: silently starting the CLI
    // somewhere else produces a session recorded against a project it never
    // opened. Only the "no directory asked for" case falls back to home.
    // A sandbox never falls back to the real home dir: its scratch workspace is the default.
    let resolvedCwd = getActiveSandbox()?.workspaceDir
      || process.env.USERPROFILE || process.env.HOME || process.cwd();
    if (cwd) {
      try {
        validateProjectDirectory(cwd);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error(`[PTY] Refusing to spawn session ${sessionId}: ${reason}`);
        throw new Error(`Cannot start session in "${cwd}": ${reason}`);
      }
      resolvedCwd = cwd;
    }

    const bornFrom = Date.now();
    const ptyProcess = this.factory.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: resolvedCwd,
      env: mergeEnv([process.env, env]),
    });

    this.dropEnded();
    this.living.add(ptyProcess);
    if (rawCommand || command) this.freshTrees?.watch(ptyProcess, { from: bornFrom, to: Date.now() });

    this.register(sessionId, ptyProcess, { cols, rows });

    // Write initial command to shell stdin.
    // rawCommand: written as-is (for resume commands like `copilot --continue`)
    // command+args: escaped to prevent metacharacter injection (for fresh spawns)
    try {
      if (rawCommand) {
        this.launchCommands.set(sessionId, rawCommand);
        ptyProcess.write(rawCommand + '\r');
      } else if (command) {
        const escapedArgs = args.map(arg => escapeShellArg(arg));
        const escapedCommand = escapeShellArg(command);
        const fullCommand = escapedArgs.length > 0
          ? escapedCommand + ' ' + escapedArgs.join(' ')
          : escapedCommand;
        this.launchCommands.set(sessionId, fullCommand);
        ptyProcess.write(fullCommand + '\r');
      }
    } catch (error) {
      logger.error(`[PTY] Initial command write failed for ${sessionId}: ${error}`);
    }

    logger.info(`[PTY] Spawned session ${sessionId}: ${rawCommand || command} (PID ${ptyProcess.pid})`);
    return ptyProcess;
  }

  /**
   * Take ownership of a process that was created elsewhere — a remote PTY
   * streamed from a fleet peer. From here on it is indistinguishable from a
   * spawned one: output buffer, activity, write, resize and exit all apply.
   */
  adopt(sessionId: string, ptyProcess: PtyProcess, size: { cols: number; rows: number }): void {
    if (this.ptys.has(sessionId)) {
      throw new Error(`PTY already exists for session: ${sessionId}`);
    }
    this.register(sessionId, ptyProcess, size);
  }

  /**
   * All or nothing: when tracking fails halfway (a throwing 'spawn' listener),
   * the caller never gets the process, so nobody else could stop it.
   */
  private register(sessionId: string, ptyProcess: PtyProcess, size: { cols: number; rows: number }): void {
    try {
      this.track(sessionId, ptyProcess, size);
    } catch (error) {
      // Tracking stops before its own exit handler is attached.
      ptyProcess.onExit(({ exitCode }) => this.noteExit(ptyProcess, exitCode));
      // A listener may already have replaced the process; that one is not ours.
      if (this.ptys.get(sessionId) === ptyProcess) this.kill(sessionId);
      throw error;
    }
  }

  private track(sessionId: string, ptyProcess: PtyProcess, size: { cols: number; rows: number }): void {
    this.ptys.set(sessionId, ptyProcess);
    this.sizes.set(sessionId, { ...size });
    this.terminalScreenBuffer.attach(sessionId, size);
    this.emit('spawn', sessionId);
    // Seed the quiet-window clock at spawn: a session that has never spoken
    // counts as busy from birth, not from the epoch — its first paint is
    // still ahead of it and a write landed now would be split by it.
    this.lastOutputAt.set(sessionId, Date.now());

    // Attach error handlers to internal pipe Sockets to prevent unhandled errors from crashing the process.
    // node-pty internals may change — guard with existence checks.
    const agent = (ptyProcess as any)._agent;
    if (agent) {
      const inSocket = agent._inSocket || agent.inSocket;
      const outSocket = agent._outSocket || agent.outSocket;
      if (inSocket?.on) inSocket.on('error', (err: Error) => logger.error(`[PTY] Socket error (in) for ${sessionId}: ${err.message}`));
      if (outSocket?.on) outSocket.on('error', (err: Error) => logger.error(`[PTY] Socket error (out) for ${sessionId}: ${err.message}`));
    }

    ptyProcess.onData((data: string) => {
      // Killed, but still ending: its output belongs to no session, least of all a new one under this id.
      if (this.ptys.get(sessionId) !== ptyProcess) return;
      this.terminalOutputBuffer.append(sessionId, data);
      this.terminalReplayBuffer.append(sessionId, data);
      this.terminalScreenBuffer.append(sessionId, data);
      this.bracketedPaste.observe(sessionId, data);
      this.lastOutputAt.set(sessionId, Date.now());
      this.emit('data', sessionId, data);
    });

    ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
      this.noteExit(ptyProcess, exitCode);
      const current = this.ptys.get(sessionId);
      // The id already runs a new process; this late exit is not its exit.
      if (current && current !== ptyProcess) return;
      const interceptor = this.exitInterceptors.get(sessionId);
      const intercept = interceptor?.pty === ptyProcess ? interceptor.handler : undefined;
      if (intercept) this.exitInterceptors.delete(sessionId);
      this.ptys.delete(sessionId);
      this.terminalOutputBuffer.clear(sessionId);
      this.terminalReplayBuffer.clear(sessionId);
      this.terminalScreenBuffer.clear(sessionId);
      this.bracketedPaste.clear(sessionId);
      this.writeCounts.delete(sessionId);
      this.sizes.delete(sessionId);
      this.fitted.delete(sessionId);
      this.lastOutputAt.delete(sessionId);
      this.launchCommands.delete(sessionId);
      // During app shutdown every PTY dies at once; those exits are not
      // session closures, so no listener may act on them.
      if (this.shuttingDown) return;
      if (intercept && this.runExitInterceptor(sessionId, exitCode, intercept)) {
        this.emit('exit-recovered', sessionId, exitCode);
        return;
      }
      this.emit('exit', sessionId, exitCode);
    });
  }

  /**
   * Give the session's current process one chance to handle its own exit.
   * The handler returns true when it replaced the process (it may spawn the
   * same sessionId again), which suppresses the 'exit' event. A kill() or a
   * later process for the session drops it.
   */
  interceptExit(sessionId: string, handler: (exitCode: number) => boolean): void {
    const pty = this.ptys.get(sessionId);
    if (pty) this.exitInterceptors.set(sessionId, { pty, handler });
  }

  private runExitInterceptor(sessionId: string, exitCode: number, handler: (exitCode: number) => boolean): boolean {
    try {
      return handler(exitCode);
    } catch (error) {
      logger.error(`[PTY] Exit interceptor failed for session=${sessionId}: ${error}`);
      return false;
    }
  }

  /**
   * Write data to a session's PTY stdin.
   *
   * Marking lives here rather than in the pty:write IPC handler so every path
   * shares the same intent rule. Only user input moves the dot; system prompts
   * (including MCP and pattern-matcher sends) stay inert.
   * User-origin concerns such as channel affinity remain in the IPC handler.
   */
  write(sessionId: string, data: string, intent: WriteIntent = 'input'): boolean {
    const pty = this.ptys.get(sessionId);
    if (!pty) {
      logger.warn(`[PTY] No PTY found for session: ${sessionId} (available: ${[...this.ptys.keys()].join(', ')})`);
      return false;
    }
    // Scroll is the user reading, not input — a frozen session still scrolls.
    if (intent !== 'scroll' && this.writeGate && !this.writeGate(sessionId)) {
      logger.info(`[PTY] Dropped write to frozen session ${sessionId}`);
      return false;
    }
    try {
      pty.write(data);
      this.writeCounts.set(sessionId, (this.writeCounts.get(sessionId) ?? 0) + 1);
    } catch (error) {
      logger.error(`[PTY] Write failed for session=${sessionId}: ${error}`);
      return false;
    }
    if (intent === 'input') this.activityMarker?.(sessionId);
    return true;
  }

  /** Register the gate consulted before every non-scroll stdin write. */
  setWriteGate(gate: ((sessionId: string) => boolean) | undefined): void {
    this.writeGate = gate;
  }

  /**
   * Register the wait every text delivery passes before writing its payload and
   * again before its submit: a CLI on a blocking startup prompt would take that
   * Enter as the prompt's answer (see startup-prompt-gate.ts).
   */
  setDeliveryGate(gate: DeliveryGate | undefined): void {
    this.deliveryGate = gate;
  }

  /** The same wait for a key written on its own: in an open menu an arrow is an answer too. */
  async waitForDeliveryGate(sessionId: string, isCancelled?: () => boolean): Promise<void> {
    await this.deliveryGate?.(sessionId, isCancelled);
  }

  /** Register the activity sink invoked on every stdin write. */
  setActivityMarker(marker: ((sessionId: string) => void) | undefined): void {
    this.activityMarker = marker;
  }

  /** Get the number of PTY writes made to a session. Returns 0 if not tracked. */
  getWriteCount(sessionId: string): number {
    return this.writeCounts.get(sessionId) ?? 0;
  }

  /**
   * Deliver bulk text to a session's PTY, framing it per the tracked DEC 2004
   * state and sending the submit suffix as a separate later write.
   *
   * There is one delivery path. Text used to make a round trip through the
   * renderer to be written by this same class, purely to borrow xterm's DEC 2004
   * bit and to honour four paste modes nothing ever configured. The tracker
   * supplies the bit and the modes are gone, so the trip — along with its
   * request timeout, its raw fallback and its duplicate-write ambiguity — went
   * with them.
   */
  async deliverText(sessionId: string, text: string, options?: TextDeliveryOptions): Promise<void> {
    if (!text && !options?.submitSuffix) return;
    const suffix = options?.submitSuffix ?? (options?.withReturn ? '\r' : '');

    if (text) {
      // Framing keeps a multi-line payload as one paste; without it a TUI line
      // editor submits line-by-line and only the last fragment survives. A CLI
      // that never announced the mode (cmd.exe) still gets raw bytes — there
      // line-by-line execution is the point.
      let enabled = this.bracketedPaste.isEnabled(sessionId);
      if (!enabled && text.includes('\n')) {
        enabled = await this.waitForBracketedPaste(sessionId);
      }
      // After the paste-mode wait: a CLI announcing the mode is painting its
      // first screen, which is when a startup prompt shows up.
      if (!options?.directTerminal) await this.waitForDeliveryGate(sessionId, options?.isCancelled);
      await this.guardedWrite(sessionId, buildPastePayload(text, enabled), options);
      options?.guard?.onTextWritten();
      // The suffix stays a SEPARATE write after a settle beat: a CR concatenated
      // onto a paste block does not submit, it leaves the text sitting on the
      // prompt (the bug 5a981b3 fixed).
      if (suffix) await new Promise<void>(resolve => setTimeout(resolve, SUBMIT_SETTLE_DELAY_MS));
    }
    if (!suffix) return;
    if (!options?.directTerminal) await this.waitForDeliveryGate(sessionId, options?.isCancelled);
    await this.guardedWrite(sessionId, suffix, options);
  }

  /** One delivery write. Only a guarded one is checked first and fails loudly when the PTY refuses it. */
  private async guardedWrite(sessionId: string, data: string, options: TextDeliveryOptions | undefined): Promise<void> {
    if (options?.guard) await options.guard.check();
    if (options?.isCancelled?.()) return;
    const written = this.write(sessionId, data, options?.writeIntent ?? 'system');
    if (!written && options?.guard) throw new Error('The session could not be written to');
  }

  /**
   * Whether a CLI is provably up: it holds bracketed paste on AND the shell has a process under it
   * (`parents`, see process-parents.ts). Paste mode alone survives a CLI that was killed.
   * Null when only the process list could tell and it failed.
   */
  isCliLive(sessionId: string, parents: ReadonlySet<number> | null): boolean | null {
    const pty = this.ptys.get(sessionId);
    if (!pty || !this.bracketedPaste.isEnabled(sessionId)) return false;
    return parents && parents.has(pty.pid);
  }

  /** Whether the session's CLI announced bracketed paste and has since dropped it (see BracketedPasteTracker.hasExited). */
  hasCliLeftShell(sessionId: string): boolean {
    return this.ptys.has(sessionId) && this.bracketedPaste.hasExited(sessionId);
  }

  /**
   * Whether the operating system says that the CLI Helm started is gone and only its shell is left: how a killed
   * CLI looks, which could not turn paste mode off. Slow (a process snapshot, over a second). False when that is
   * not known: two snapshots failed, or the session has no CLI of its own (a plain shell, an adopted process).
   */
  async isShellBare(sessionId: string): Promise<boolean> {
    const pty = this.ptys.get(sessionId);
    if (!pty || !this.parentProbe || launchesPlainShell(this.launchCommands.get(sessionId))) return false;
    const parents = await this.parentProbe.read();
    return parents !== null && this.ptys.get(sessionId) === pty && !parents.has(pty.pid);
  }

  /** Give a CLI that is still starting a short while to turn bracketed paste on; returns the mode after it. */
  waitForBracketedPaste(sessionId: string): Promise<boolean> {
    return this.bracketedPaste.waitUntilEnabled(sessionId, {
      budgetMs: BRACKETED_PASTE_READY_BUDGET_MS,
      pollMs: BRACKETED_PASTE_POLL_MS,
      isAlive: () => this.ptys.has(sessionId),
    });
  }

  /** Whether the session's CLI has announced bracketed paste on its output stream. */
  isBracketedPasteEnabled(sessionId: string): boolean {
    return this.bracketedPaste.isEnabled(sessionId);
  }

  /**
   * Wait until a session's output has been silent for `quietMs`.
   *
   * A full-screen TUI re-render mid-write splits a paste in flight (the
   * rename-delivery bug P-0792): landing writes on a settled screen means
   * waiting out re-renders provoked by hook replies and startup banners.
   * Resolves true when the window went quiet; false when the budget ran out,
   * the session is gone, or it never stops talking — callers treat false as
   * "proceed anyway", a dropped rename is worse than a raced one.
   */
  async waitForQuiet(
    sessionId: string,
    options?: { quietMs?: number; budgetMs?: number; pollMs?: number },
  ): Promise<boolean> {
    const quietMs = options?.quietMs ?? RENAME_QUIET_WINDOW_MS;
    const budgetMs = options?.budgetMs ?? RENAME_QUIET_BUDGET_MS;
    const pollMs = options?.pollMs ?? RENAME_QUIET_POLL_MS;
    const deadline = Date.now() + budgetMs;
    for (;;) {
      if (!this.ptys.has(sessionId)) return false;
      if (Date.now() - (this.lastOutputAt.get(sessionId) ?? 0) >= quietMs) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    }
  }

  /** Resize a session's PTY. */
  resize(sessionId: string, cols: number, rows: number): void {
    const pty = this.ptys.get(sessionId);
    if (!pty) return;
    try {
      pty.resize(cols, rows);
      this.sizes.set(sessionId, { cols, rows });
      this.fitted.add(sessionId);
      this.terminalScreenBuffer.resize(sessionId, { cols, rows });
    } catch (error) {
      logger.error(`[PTY] Resize failed for session=${sessionId}: ${error}`);
    }
  }

  /**
   * Nudge a session's PTY with a transient resize (rows-1 then back), forcing the
   * shell to emit SIGWINCH. Full-screen TUIs (e.g. Copilot CLI) redraw their input
   * region on SIGWINCH; a hidden session that never received a fit/resize keeps a
   * stale size, so text delivered to it lands in a mis-sized buffer. Sent before
   * inter-session and remote chat delivery so the recipient redraws first.
   * No-op once the PTY has been fitted: its size is already right, and a
   * transient shrink mid-input crashed Copilot CLI's own xterm reflow.
   * Also a no-op when size is unknown or too small to shrink.
   */
  async nudgeResize(sessionId: string): Promise<void> {
    const pty = this.ptys.get(sessionId);
    const size = this.sizes.get(sessionId);
    if (!pty || !size || size.rows <= 1 || this.fitted.has(sessionId)) return;
    try {
      pty.resize(size.cols, size.rows - 1);
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      pty.resize(size.cols, size.rows);
    } catch (error) {
      logger.error(`[PTY] Resize nudge failed for session=${sessionId}: ${error}`);
    }
  }

  /** Last known size of a session's PTY, or undefined when not running. */
  getSize(sessionId: string): { cols: number; rows: number } | undefined {
    const size = this.sizes.get(sessionId);
    return size ? { ...size } : undefined;
  }

  /** Kill a session's PTY process. */
  kill(sessionId: string): void {
    const pty = this.ptys.get(sessionId);
    if (!pty) return;
    this.closing.add(pty);
    try {
      if (this.freshTrees) this.freshTrees.kill(pty);
      else pty.kill();
    } catch (error) {
      logger.error(`[PTY] Kill failed for session=${sessionId}: ${error}`);
    }
    this.ptys.delete(sessionId);
    this.exitInterceptors.delete(sessionId);
    this.terminalOutputBuffer.clear(sessionId);
    this.terminalReplayBuffer.clear(sessionId);
    this.terminalScreenBuffer.clear(sessionId);
    this.bracketedPaste.clear(sessionId);
    this.writeCounts.delete(sessionId);
    this.sizes.delete(sessionId);
    this.fitted.delete(sessionId);
    this.lastOutputAt.delete(sessionId);
    this.launchCommands.delete(sessionId);
  }

  /** Latch app shutdown. From here on, PTY exits are consequences of the app
   *  quitting rather than deliberate session closures, so the 'exit' event is
   *  no longer emitted — session records, recycle bin and scheduled tasks all
   *  hang off that event and must not react to a shutdown. One-way: the
   *  process is on its way out. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Close every terminal and wait for their exits, 3 s at most. Never rejects.
   *
   * node-pty 1.1.0 crashes the process when a terminal's exit is reported while Node shuts down, and when
   * two exit threads change its list of terminals at once. So Helm quits only after the exits, and closes
   * the terminals in turn. Terminals of sessions closed just before the quit are waited for too.
   */
  async killAll(): Promise<void> {
    const start = Date.now();
    const left = (limit: number) => start + limit - Date.now();
    // Adopted processes (API, remote) have no terminal here; a delay would only let them work on.
    for (const pty of this.ptys.values()) if (!this.living.has(pty)) this.closeForQuit(pty);
    this.forgetAll();

    const closed = new Set<PtyProcess>();
    const next = () => [...this.living].find(pty => !closed.has(pty));
    for (let pty = next(); pty; pty = next()) {
      const current = pty;
      closed.add(current);
      this.closeForQuit(current);
      if (left(CLOSE_IN_TURN_MS) > 0) {
        await this.waitUntil(() => !this.living.has(current), Math.min(CLOSE_STEP_MS, left(CLOSE_IN_TURN_MS)));
      }
    }
    await this.waitUntil(() => this.living.size === 0, left(CLOSE_LIMIT_MS));
    if (this.living.size > 0) {
      // Not ended by pid: nothing here proves that the pid is still this shell's.
      logger.warn(`[PTY] Quitting without the exit of ${this.living.size} terminal(s), shell pid ${[...this.living].map(pty => pty.pid).join(', ')}`);
    }
  }

  private closeForQuit(pty: PtyProcess): void {
    try {
      if (this.closing.has(pty)) this.freshTrees?.closeNow(pty);
      else {
        this.closing.add(pty);
        pty.kill();
      }
    } catch (error) {
      logger.error(`[PTY] Kill failed during killAll for shell ${pty.pid}: ${error}`);
    }
  }

  /**
   * node-pty reports an exit when the terminal's pipe closes. After kill() that is about 1 s, also when the
   * CLI ignores the close and the shell lives on (5 s, measured): the exit code is then missing. Such a
   * shell still counts as living; its real exit comes without an event, only as the agent's exitCode.
   */
  private noteExit(pty: PtyProcess, exitCode: number | undefined): void {
    if (exitCode === undefined && (pty as any)._agent) this.reportedEarly.add(pty);
    else this.living.delete(pty);
  }

  private dropEnded(): void {
    for (const pty of this.reportedEarly) {
      if ((pty as any)._agent.exitCode === undefined) continue;
      this.reportedEarly.delete(pty);
      this.living.delete(pty);
    }
  }

  /** Resolves once `done` holds, or after `ms`. */
  private async waitUntil(done: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    for (this.dropEnded(); !done() && Date.now() < end; this.dropEnded()) {
      await new Promise(resolve => setTimeout(resolve, Math.min(EXIT_POLL_MS, end - Date.now())));
    }
  }

  private forgetAll(): void {
    this.ptys.clear();
    this.terminalOutputBuffer.clearAll();
    this.terminalReplayBuffer.clearAll();
    this.terminalScreenBuffer.clearAll();
    this.bracketedPaste.clearAll();
    this.writeCounts.clear();
    this.sizes.clear();
    this.fitted.clear();
    this.lastOutputAt.clear();
    this.launchCommands.clear();
  }

  /** Check if a PTY exists for a session. */
  has(sessionId: string): boolean {
    return this.ptys.has(sessionId);
  }

  /** Get the PID of a session's PTY. */
  getPid(sessionId: string): number | undefined {
    return this.ptys.get(sessionId)?.pid;
  }

  /** The command line typed into the session's shell at spawn; undefined for a bare shell or an adopted process. */
  getLaunchCommand(sessionId: string): string | undefined {
    return this.launchCommands.get(sessionId);
  }

  /** Get all active session IDs. */
  getSessionIds(): string[] {
    return Array.from(this.ptys.keys());
  }

  /**
   * The raw PTY stream to rebuild a terminal in another window with its scrollback
   * (bounded; see TerminalReplayBuffer). Not for reading text: use getTerminalTail.
   */
  getReplay(sessionId: string): string {
    return this.terminalReplayBuffer.replay(sessionId);
  }

  /** Read recent terminal output captured from PTY stdout. */
  getTerminalTail(sessionId: string, lines: number, mode: TerminalOutputMode, stripBlankLines = false): TerminalTail {
    return this.terminalOutputBuffer.tail(sessionId, lines, mode, stripBlankLines);
  }

  /** Read the emulator's current screen and scrollback, after its PTY writes settle. */
  getTerminalScreenTail(sessionId: string, lines: number): Promise<TerminalScreenTail> {
    return this.terminalScreenBuffer.tail(sessionId, lines);
  }

  /** What the session's terminal shows right now: its visible rows, controls applied. */
  getTerminalViewport(sessionId: string): Promise<string[]> {
    return this.terminalScreenBuffer.viewport(sessionId);
  }

}
