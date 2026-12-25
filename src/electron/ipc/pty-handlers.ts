import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { PtyManager } from '../../session/pty-manager.js';
import type { StateDetector } from '../../session/state-detector.js';
import type { PatternMatcher } from '../../session/pattern-matcher.js';
import type { SessionManager } from '../../session/manager.js';
import type { PipelineQueue } from '../../session/pipeline-queue.js';
import type { RecycleBinManager } from '../../session/recycle-bin-manager.js';
import type { ConfigLoader } from '../../config/loader.js';
import { type SessionState, type SessionInfo, VALID_SESSION_STATES } from '../../types/session.js';
import type { NotificationManager } from '../../session/notification-manager.js';
import { spawnConfiguredSession } from '../../session/configured-session-spawn.js';
import { isTerminalReport, unsentInput } from '../../session/unsent-input.js';
import { logger } from '../../utils/logger.js';
import type { WindowManager } from '../window-manager.js';
import type { PtyWriteOptions } from '../../session/delivery-context.js';
import { normalizeProjectPath } from '../../session/project-identity.js';
import { promptTimerStamp } from '../../session/prompt-staleness.js';
import { lastTerminalTitle } from '../../utils/terminal-title.js';
import { waitWhileStartupPrompt } from '../../session/startup-prompt-gate.js';
import { isChoicePromptOpen } from '../../session/choice-prompt-hold.js';
import type { ProfileRuntimeRegistry } from '../../session/profile-runtime-registry.js';

// Track cancel functions for initial prompt pre-loading per session
const promptCancellers: Map<string, () => void> = new Map();

/** Cancel all pending initial prompts (used during shutdown). */
/** Record the CLI's terminal title on the session, so every window's row shows it. */
function trackTerminalTitle(manager: SessionManager | undefined, sessionId: string, data: string): void {
  const title = lastTerminalTitle(data);
  if (title === undefined || !manager?.hasSession(sessionId)) return;
  if (manager.getSession(sessionId)?.title === title) return;
  try {
    manager.updateSession(sessionId, { title });
  } catch (error) {
    logger.error(`[PTY IPC] title update failed for session=${sessionId}: ${error}`);
  }
}

export function cancelAllPrompts(): void {
  for (const cancel of promptCancellers.values()) cancel();
  promptCancellers.clear();
}

export function registerPromptCanceller(sessionId: string, cancel: () => void): void {
  promptCancellers.set(sessionId, cancel);
}

export function setupPtyHandlers(
  ptyManager: PtyManager,
  stateDetector: StateDetector,
  sessionManager: SessionManager,
  pipelineQueue: PipelineQueue,
  windowManager: WindowManager,
  configLoader?: ConfigLoader,
  notificationManager?: NotificationManager,
  onPtyInput?: (sessionId: string, data: string) => void,
  patternMatcher?: PatternMatcher,
  /** A restored bin entry keeps its session id; its record carries the CLI thread id. */
  recycleBin?: Pick<RecycleBinManager, 'list'>,
  /** A session compacting behind a handover takes no user input, unless a prompt needs an answer; see docs/handover.md. */
  isHandoverLocked: (sessionId: string) => boolean = () => false,
  runtimeRegistry?: ProfileRuntimeRegistry,
): void {
  const ownerFor = (sessionId: string) => runtimeRegistry?.findSessionOwner(sessionId);
  const managerFor = (sessionId: string) => ownerFor(sessionId)?.sessionManager ?? (runtimeRegistry ? undefined : sessionManager);
  const belongsToActiveProfile = (sessionId: string): boolean =>
    !runtimeRegistry || runtimeRegistry.isSessionInActiveProfile(sessionId);
  const isRendererOwner = (event: Electron.IpcMainInvokeEvent, sessionId: string): boolean => {
    if (!belongsToActiveProfile(sessionId)) {
      logger.warn(`[PTY IPC] Rejected inactive-profile session access for session=${sessionId}`);
      return false;
    }
    // Electron always supplies sender for a real invoke. The missing-sender
    // fallback keeps direct unit calls useful without weakening the runtime
    // boundary.
    const senderId = event?.sender?.id;
    if (typeof senderId !== 'number') return true;
    if (windowManager.isSessionOwnedByWebContents(sessionId, senderId)) return true;
    logger.warn(`[PTY IPC] Rejected renderer access for session=${sessionId} sender=${senderId}`);
    return false;
  };

  // terminal:attach is the grid-window ownership handshake. The main
  // process owns the replay buffer, so output produced before the child
  // listener is ready is still available to the new renderer.
  ipcMain.handle('terminal:attach', (event, sessionId: string) => {
    if (!isRendererOwner(event, sessionId)) {
      return { success: false, error: 'Renderer does not own session' };
    }
    return { success: true, replay: ptyManager.getReplay(sessionId) };
  });

  // pty:spawn - Spawn a new PTY process and register as session
  ipcMain.handle('pty:spawn', (_event, sessionId: string, command: string, args: string[], cwd?: string, cliType?: string, contextText?: string, resumeSessionName?: string) => {
    if (ownerFor(sessionId) && !belongsToActiveProfile(sessionId)) {
      return { success: false, error: 'Session does not belong to the active profile' };
    }
    logger.info(`[PTY IPC] pty:spawn called: sessionId=${sessionId}, command=${command}, args=${JSON.stringify(args)}, cwd=${cwd}, cliType=${cliType}, hasContext=${!!contextText}, resume=${resumeSessionName || 'none'}`);
    // Reload profile from disk if the file changed — ensures profile edits take
    // effect for new sessions without restarting the app.
    configLoader?.reloadActiveProfileIfChanged();
    // Main can spawn a session before the renderer's auto-resume sees it (the
    // operator on first enable, a scheduled run at launch). Resuming a PTY that
    // is already running is then a no-op success, never a second process.
    if (resumeSessionName && ptyManager.has(sessionId) && sessionManager.hasSession(sessionId)) {
      logger.info(`[PTY IPC] Resume of live PTY ${sessionId} — attaching instead of respawning`);
      return { success: true, pid: ptyManager.getPid(sessionId) };
    }
    try {
      const normalizedCwd = cwd ? normalizeProjectPath(cwd) : undefined;
      const { pty } = spawnConfiguredSession({
        ptyManager,
        sessionManager,
        configLoader,
        sessionId,
        command,
        args,
        cwd: normalizedCwd,
        cliType,
        // No sessionName: spawnConfiguredSession names it after the resolved CLI
        // type's displayName. Passing cliType here would surface a raw UUID.
        contextText,
        resumeSessionName,
        // Only a bin restore needs this: a restart-restored session still holds its own.
        resumeThreadId: resumeSessionName
          ? recycleBin?.list().find(e => e.sessionId === sessionId)?.cliThreadId
          : undefined,
        markRestored: sid => stateDetector.markRestored(sid),
        onPromptCancel: cancel => registerPromptCanceller(sessionId, cancel),
      });

      logger.info(`[PTY IPC] Spawn success: pid=${pty.pid}`);
      return { success: true, pid: pty.pid };
    } catch (error) {
      logger.error(`[PTY IPC] Failed to spawn: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  // Activity marking belongs to the write itself, not to this IPC hop: bytes
  // delivered from the main process (MCP, chat, pattern-matcher) must move
  // the dots too. See PtyManager.write.
  ptyManager.setActivityMarker(sessionId => stateDetector.markActive(sessionId));
  // Freeze is enforced at the write itself: no write path (desktop keys, hooks,
  // handover pastes or system prompts) can wake a frozen session.
  ptyManager.setWriteGate(sessionId => {
    const ownerManager = managerFor(sessionId);
    return !!ownerManager && !ownerManager.getSession(sessionId)?.frozen;
  });
  // Held, not dropped: a queued first prompt waits out the CLI's startup prompt (or, for a hooked CLI, its readiness), then lands.
  ptyManager.setDeliveryGate((sessionId, isCancelled) => waitWhileStartupPrompt(sessionId, {
    getSession: sid => managerFor(sid)?.getSession(sid),
    isAlive: sid => ptyManager.has(sid),
    isHeld: sid => ownerFor(sid)?.startupPromptWatcher.isHoldingDelivery(sid) ?? Promise.resolve(false),
    hasCliExited: sid => ptyManager.hasCliLeftShell(sid),
    wasPrompted: sid => ownerFor(sid)?.startupPromptWatcher.wasPrompted(sid) ?? false,
    onCliExited: sid => ownerFor(sid)?.startupPromptWatcher.reportCliExited(sid),
  }, isCancelled));

  // pty:write - Write data to a session's PTY stdin
  ipcMain.handle('pty:write', (event, sessionId: string, data: string, options?: PtyWriteOptions) => {
    // Only a checked write waits for the screen; typing goes out at once, in order.
    return options?.refuseAtPrompt === true
      ? writeUnlessPrompt(event, sessionId, data, options)
      : writeFromRenderer(event, sessionId, data, options);
  });

  // An API tool asks nothing on its screen, and a list in its answer could look like a prompt.
  const isAtPrompt = async (sessionId: string): Promise<boolean> =>
    !managerFor(sessionId)?.getSession(sessionId)?.apiTool
    && isChoicePromptOpen(sessionId, () => ptyManager.getTerminalViewport(sessionId));

  // pty:isPromptOpen - Whether an Enter Helm adds by itself would answer a prompt now
  ipcMain.handle('pty:isPromptOpen', async (event, sessionId: string): Promise<boolean> =>
    isRendererOwner(event, sessionId) && isAtPrompt(sessionId));

  const writeUnlessPrompt = async (event: IpcMainInvokeEvent, sessionId: string, data: string, options: PtyWriteOptions) => {
    if (!isRendererOwner(event, sessionId)) return { success: false, error: 'Renderer does not own session' };
    if (await isAtPrompt(sessionId)) {
      return { success: false, error: `${managerFor(sessionId)?.getSession(sessionId)?.name ?? 'The session'} is waiting for a choice. Answer it in the terminal first` };
    }
    return writeFromRenderer(event, sessionId, data, options);
  };

  const writeFromRenderer = (event: IpcMainInvokeEvent, sessionId: string, data: string, options?: PtyWriteOptions) => {
    if (!isRendererOwner(event, sessionId)) return { success: false, error: 'Renderer does not own session' };
    try {
      const inputOrigin = options?.inputOrigin === 'programmatic' ? 'programmatic' : 'user';
      // Enforced here, not only at the xterm keydown gate: pastes and IME input
      // bypass keydown, and typing resets the silence the handover waits on.
      if (inputOrigin === 'user' && isHandoverLocked(sessionId)) {
        return { success: false, error: 'Session is compacting behind a handover' };
      }
      if (ptyManager.write(sessionId, data, inputOrigin === 'user' ? 'input' : 'system') === false) {
        return { success: false, error: 'PTY could not accept the input' };
      }
      if (inputOrigin === 'user') {
        unsentInput.typed(sessionId, data);
        const session = sessionManager.getSession(sessionId);
        // A terminal that got the focus or answered a query is not the user typing.
        const typedByUser = !isTerminalReport(data);
        // Return to the desktop channel when the user types in terminal.
        if (session?.interactionChannel === 'remote' && typedByUser) {
          sessionManager.updateSession(sessionId, { interactionChannel: 'desktop' });
        }
        // The user typing into an operator-started session takes it over.
        if (session?.reportsTo && typedByUser) sessionManager.updateSession(sessionId, { reportsTo: undefined });
        // Enter submits a prompt: a hookless session's timer restarts here.
        // A frozen session dropped the keys, so no prompt was submitted.
        if (session && !session.frozen && data.includes('\r')) {
          const submittedAt = Date.now();
          sessionManager.updateSession(sessionId, {
            ...promptTimerStamp(session, submittedAt),
            lastUserPromptAt: submittedAt,
            lastUserPromptSource: 'terminal',
          });
        }
        onPtyInput?.(sessionId, data);
      }
      return { success: true };
    } catch (error) {
      logger.error(`[PTY IPC] pty:write failed for session=${sessionId}: ${error}`);
      return { success: false, error: String(error) };
    }
  };

  // pty:scrollInput - Write scroll keys to PTY tagged as scroll, not user input.
  ipcMain.handle('pty:scrollInput', (event, sessionId: string, data: string) => {
    if (!isRendererOwner(event, sessionId)) return;
    try {
      ptyManager.write(sessionId, data, 'scroll');
    } catch (error) {
      logger.error(`[PTY IPC] pty:scrollInput failed for session=${sessionId}: ${error}`);
    }
  });

  // pty:resize - Resize a session's PTY
  ipcMain.handle('pty:resize', (event, sessionId: string, cols: number, rows: number) => {
    if (!isRendererOwner(event, sessionId)) return;
    try {
      ptyManager.resize(sessionId, cols, rows);
      stateDetector.markResizing(sessionId);
    } catch (error) {
      logger.error(`[PTY IPC] pty:resize failed for session=${sessionId}: ${error}`);
    }
  });

  // pty:markSwitching - Suppress activity promotion before terminal switch
  ipcMain.handle('pty:markSwitching', (_event, sessionId: string) => {
    if (!belongsToActiveProfile(sessionId)) return;
    stateDetector.markSwitching(sessionId);
  });

  // pty:kill - Kill a session's PTY
  ipcMain.handle('pty:kill', (_event, sessionId: string) => {
    if (!belongsToActiveProfile(sessionId)) return;
    // A factory session with a live worktree is not closed by killing its terminal either.
    const blocked = (ownerFor(sessionId)?.sessionManager ?? sessionManager).closeBlock?.(sessionId);
    if (blocked) {
      logger.warn(`[PTY IPC] pty:kill refused for session=${sessionId}: ${blocked}`);
      return { success: false, error: blocked };
    }
    // Cancel any pending initial prompt
    const cancelPrompt = promptCancellers.get(sessionId);
    if (cancelPrompt) {
      cancelPrompt();
      promptCancellers.delete(sessionId);
    }
    try {
      ptyManager.kill(sessionId);
    } catch (error) {
      logger.error(`[PTY IPC] pty:kill failed for session=${sessionId}: ${error}`);
    }
  });

  // Forward PTY data events to renderer
  ptyManager.on('data', (sessionId: string, data: string) => {
    const owner = ownerFor(sessionId);
    const ownerManager = owner?.sessionManager ?? (runtimeRegistry ? undefined : sessionManager);
    // Feed to state detector for activity tracking.
    stateDetector.processOutput(sessionId, data);
    // Hookless sessions have no other work signal; hooked ones ignore TUI repaint.
    if (!stateDetector.isHooked(sessionId)) owner?.timeTracker.noteAiActivity(sessionId);

    // Feed to pattern matcher for regex-triggered actions
    const sessionPatternMatcher = owner
      ? owner.patternMatcher
      : runtimeRegistry ? undefined : patternMatcher;
    if (sessionPatternMatcher) {
      const cliType = ownerManager?.getSession(sessionId)?.cliType;
      if (cliType) sessionPatternMatcher.processOutput(sessionId, cliType, data);
    }
    owner?.startupPromptWatcher.processOutput(sessionId, data);
    owner?.choicePromptWatcher.processOutput(sessionId);
    trackTerminalTitle(ownerManager, sessionId, data);

    // Forward to renderer for xterm.js rendering
    if (!belongsToActiveProfile(sessionId)) return;
    const win = windowManager.getWindowForSession(sessionId);
    if (win && !win.isDestroyed()) {
      win.webContents.send('pty:data', sessionId, data);
    }

  });

  // Forward PTY exit events to renderer
  ptyManager.on('exit', (sessionId: string, exitCode: number) => {
    const ownerManager = managerFor(sessionId);

    // Cancel any pending initial prompt
    const cancelPrompt = promptCancellers.get(sessionId);
    if (cancelPrompt) {
      cancelPrompt();
      promptCancellers.delete(sessionId);
    }

    const win = belongsToActiveProfile(sessionId) ? windowManager.getWindowForSession(sessionId) : undefined;
    if (win && !win.isDestroyed()) {
      win.webContents.send('pty:exit', sessionId, exitCode);
    }
    // Clean up: remove from queue, state tracking, notification tracking, and session manager
    pipelineQueue.dequeue(sessionId);
    stateDetector.removeSession(sessionId);
    const owner = ownerFor(sessionId);
    owner?.startupPromptWatcher.removeSession(sessionId);
    (owner ? owner.patternMatcher : runtimeRegistry ? undefined : patternMatcher)?.removeSession(sessionId);
    notificationManager?.removeSession(sessionId);
    if (ownerManager?.hasSession(sessionId)) {
      ownerManager.removeSession(sessionId, { force: true });
    }

    // A grid tile leaves with its session: GridController reacts to the removal
    // above. This only guarantees no stale ownership survives a missing session.
    windowManager.unassignSession(sessionId);
  });


  // A failed resume was replaced by a fresh conversation (see spawnConfiguredSession).
  ptyManager.on('exit-recovered', (sessionId: string) => {
    notificationManager?.notifyLlmDirected(
      sessionId,
      'Resume failed',
      'The CLI could not resume this session, so Helm started a fresh conversation in its place.',
    );
  });

  // Forward activity change events to renderer
  stateDetector.on('activity-change', (event) => {
    const ownerManager = managerFor(event.sessionId);
    if (ownerManager?.hasSession(event.sessionId)) {
      const updates: Partial<SessionInfo> = { activityLevel: event.level };
      if (event.lastOutputAt !== undefined && event.lastOutputAt > 0) {
        updates.lastOutputAt = event.lastOutputAt;
        // When leaving the active (green) state, freeze lastActiveAt at the last output moment.
        // While active, lastActiveAt is reported live as "now" by the MCP layer.
        if (event.level !== 'active') {
          updates.lastActiveAt = event.lastOutputAt;
        }
      }
      ownerManager.updateSession(event.sessionId, updates);
    }

    const win = belongsToActiveProfile(event.sessionId) ? windowManager.getWindowForSession(event.sessionId) : undefined;
    if (win && !win.isDestroyed()) {
      win.webContents.send('pty:activity-change', event);
    }

  });

  // Pipeline queue management
  ipcMain.handle('pipeline:enqueue', (_event, sessionId: string) => {
    if (!belongsToActiveProfile(sessionId)) return { success: false, error: 'Session does not belong to the active profile' };
    pipelineQueue.enqueue(sessionId);
    const session = sessionManager.getSession(sessionId);
    if (session) sessionManager.updateSession(sessionId, { state: 'waiting' });
    return { success: true, position: pipelineQueue.getPosition(sessionId) };
  });

  ipcMain.handle('pipeline:dequeue', (_event, sessionId: string) => {
    if (!belongsToActiveProfile(sessionId)) return { success: false, error: 'Session does not belong to the active profile' };
    pipelineQueue.dequeue(sessionId);
    return { success: true };
  });

  ipcMain.handle('pipeline:getQueue', () => {
    return runtimeRegistry
      ? pipelineQueue.getAll().filter(sessionId => belongsToActiveProfile(sessionId))
      : pipelineQueue.getAll();
  });

  ipcMain.handle('pipeline:getPosition', (_event, sessionId: string) => {
    if (!belongsToActiveProfile(sessionId)) return 0;
    return pipelineQueue.getPosition(sessionId);
  });

  // Manual state override
  ipcMain.handle('session:setState', (_event, sessionId: string, state: string) => {
    if (!belongsToActiveProfile(sessionId)) return { success: false, error: 'Session does not belong to the active profile' };
    if (!VALID_SESSION_STATES.includes(state as SessionState)) {
      return { success: false, error: `Invalid state: ${state}` };
    }
    const session = sessionManager.getSession(sessionId);
    if (!session) return { success: false, error: 'Session not found' };

    if (state === 'waiting') {
      pipelineQueue.enqueue(sessionId);
    } else {
      pipelineQueue.dequeue(sessionId);
    }

    sessionManager.updateSession(sessionId, { state: state as SessionState });

    return { success: true };
  });

  // Pattern matcher — cancel schedule
  ipcMain.handle('pattern:cancelSchedule', (_event, sessionId: string) => {
    if (!belongsToActiveProfile(sessionId)) return { success: false, error: 'Session does not belong to the active profile' };
    patternMatcher?.cancelSchedule(sessionId);
    return { success: true };
  });

  // Pattern matcher — forward events to renderer
  const patternMatchers = runtimeRegistry
    ? runtimeRegistry.all().map(runtime => runtime.patternMatcher)
    : patternMatcher ? [patternMatcher] : [];
  for (const matcher of patternMatchers) {
    matcher.on('schedule-created', (event) => {
      if (!belongsToActiveProfile(event.sessionId)) return;
      for (const win of windowManager.getWindowsForSession(event.sessionId)) {
        win.webContents.send('pattern:schedule-created', event);
      }
    });
    matcher.on('schedule-fired', (event) => {
      if (!belongsToActiveProfile(event.sessionId)) return;
      for (const win of windowManager.getWindowsForSession(event.sessionId)) {
        win.webContents.send('pattern:schedule-fired', event);
      }
    });
    matcher.on('schedule-cancelled', (event) => {
      if (!belongsToActiveProfile(event.sessionId)) return;
      for (const win of windowManager.getWindowsForSession(event.sessionId)) {
        win.webContents.send('pattern:schedule-cancelled', event);
      }
    });
  }

  logger.info('[PTY IPC] Handlers registered');
}
