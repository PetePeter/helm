/**
 * Session IPC Handlers
 *
 * Manages CLI session lifecycle and active session switching.
 */

import { ipcMain } from 'electron';
import type { SessionManager } from '../../session/manager.js';
import type { PtyManager } from '../../session/pty-manager.js';
import type { WindowManager } from '../window-manager.js';
import type { ConfigLoader } from '../../config/loader.js';
import { CONTEXT_MENU_ACTION_IDS, type ContextMenuAction } from '../../types/context-menu.js';
import { logger } from '../../utils/logger.js';
import { keepWarmFor } from '../../session/keep-warmer.js';
import { isSessionView } from '../../types/session.js';

/** Helm's strip-and-reload actions, owned by the MCP control service (one implementation for MCP and UI). */
export interface SessionActions {
  /** The user's close: may first let the session save its memories (`closing: true`). */
  close(sessionId: string): Promise<{ closing: boolean }>;
  quickCompact(sessionId: string): Promise<unknown>;
  switchCli(sessionId: string, cliType: string): unknown;
  clone(sessionId: string, cliType?: string): unknown;
}

// ============================================================================
// Setup
// ============================================================================

export function setupSessionHandlers(
  sessionManager: SessionManager,
  ptyManager: PtyManager,
  windowManager: WindowManager,
  configLoader?: ConfigLoader,
  sessionActions?: SessionActions,
): () => void {
  // --- CRUD & navigation ---------------------------------------------------

  ipcMain.handle('session:getAll', () => {
    return sessionManager.getAllSessions();
  });

  ipcMain.handle('session:setActive', (_event, id: string) => {
    sessionManager.setActiveSession(id);
    windowManager.focusWindowForSession(id);
    return sessionManager.getActiveSession();
  });

  ipcMain.handle('session:getActive', () => {
    return sessionManager.getActiveSession();
  });

  ipcMain.handle('session:dispatchContextMenuAction', (_event, value: unknown) => {
    const action = value as Partial<ContextMenuAction> | null;
    if (!action || !CONTEXT_MENU_ACTION_IDS.includes(action.id as ContextMenuAction['id'])
      || typeof action.selectedText !== 'string'
      || (action.targetSessionId !== null && typeof action.targetSessionId !== 'string')) {
      return { success: false, error: 'Invalid context-menu action' };
    }
    if (action.id !== 'new-session' && !action.targetSessionId) {
      return { success: false, error: 'Context-menu action requires a target session' };
    }
    if (action.targetSessionId && !sessionManager.getSession(action.targetSessionId)) {
      return { success: false, error: 'Session not found' };
    }

    const mainWindow = windowManager.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { success: false, error: 'Main window is unavailable' };
    }
    mainWindow.focus();
    mainWindow.webContents.send('session:contextMenuAction', action);
    return { success: true };
  });

  // Raise the window that owns a session (main or a grid) without changing
  // which terminal tab is locally active.
  ipcMain.handle('session:focusWindow', (_event, sessionId: string) => {
    return windowManager.focusWindowForSession(sessionId);
  });

  ipcMain.handle('session:remove', (_event, id: string) => {
    try {
      sessionManager.removeSession(id);
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('session:rename', (_event, id: string, newName: string) => {
    try {
      const updatedSession = sessionManager.renameSession(id, newName);
      return { success: true, session: updatedSession };
    } catch (error) {
      logger.error(`[Session] Rename failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /**
   * Set or clear the closure lock from the UI. The same durable flag the MCP
   * `session_set_locked` tool writes — this is the user-facing way in, which
   * until now did not exist.
   */
  /** Freeze or thaw from the UI; MCP session_set_frozen is the other way in. */
  ipcMain.handle('session:setFrozen', (_event, id: string, frozen: boolean) => {
    try {
      const session = sessionManager.setSessionFrozen(id, frozen);
      return { success: true, frozen: Boolean(session.frozen) };
    } catch (error) {
      logger.error(`[Session] Set frozen failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /** Remember which pane (chat or terminal) the user last viewed this session in. */
  ipcMain.handle('session:setPreferredView', (_event, id: string, view: unknown) => {
    try {
      if (!isSessionView(view)) throw new Error(`Invalid view: ${String(view)}`);
      const session = sessionManager.getSession(id);
      if (!session) throw new Error(`Session not found: ${id}`);
      if (session.preferredView !== view) sessionManager.updateSession(id, { preferredView: view });
      return { success: true };
    } catch (error) {
      logger.error(`[Session] Set preferred view failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /** Keep the prompt cache warm until switched off, or switch it off. */
  ipcMain.handle('session:setKeepWarm', (_event, id: string, on: boolean) => {
    try {
      const session = sessionManager.getSession(id);
      if (!session) throw new Error(`Session not found: ${id}`);
      sessionManager.updateSession(id, { keepWarm: keepWarmFor(session, on) });
      logger.info(`[Session] Keep-warm ${on ? 'on' : 'off'} for ${id} (UI)`);
      return { success: true };
    } catch (error) {
      logger.error(`[Session] Set keep-warm failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('session:setLocked', (_event, id: string, locked: boolean) => {
    try {
      const session = sessionManager.setSessionLocked(id, locked);
      return { success: true, locked: Boolean(session.locked) };
    } catch (error) {
      logger.error(`[Session] Set locked failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('session:setHidden', (_event, id: string, hidden: boolean) => {
    try {
      const session = sessionManager.setSessionHidden(id, hidden);
      return { success: true, hidden: Boolean(session.hidden) };
    } catch (error) {
      logger.error(`[Session] Set hidden failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /**
   * The user's side of the mission TL;DR. Same SessionManager validator as the
   * MCP session_mission_set path; an over-limit text returns an error and the
   * existing mission is left as it was.
   */
  ipcMain.handle('session:setMission', (_event, id: string, text: string) => {
    try {
      const session = sessionManager.setMission(id, text, 'user');
      return { success: true, mission: session.mission ?? null };
    } catch (error) {
      logger.error(`[Session] Set mission failed: ${error}`);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('session:setMissionBarHeight', (_event, id: string, px: number) => {
    try {
      const session = sessionManager.setMissionBarHeight(id, px);
      return { success: true, height: session.missionBarHeight };
    } catch (error) {
      logger.error(`[Session] Set mission bar height failed: ${error}`);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('session:close', async (_event, id: string) => {
    try {
      const session = sessionManager.getSession(id);
      if (!session) {
        return { success: false, error: 'Session not found' };
      }
      if (session.locked) {
        return { success: false, error: `Session "${session.name}" is locked and cannot be closed` };
      }

      if (!sessionActions) return { success: false, error: 'Session close is not available' };
      // The one close path (HelmSessionService): it may first let the session save its memories.
      const { closing } = await sessionActions.close(id);
      if (closing) return { success: true, closing: true };

      // A grid tile leaves with its session (GridController listens for the removal).
      if (sessionManager.hasSession(id)) sessionManager.removeSession(id);

      return { success: true, closing: false };
    } catch (error) {
      logger.error(`[Session] Close failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /** Context menu "Quick Compact": strip transcript → clear → read it back. */
  ipcMain.handle('session:quickCompact', async (_event, id: string) => {
    try {
      if (!sessionActions) throw new Error('Quick compact is not available');
      await sessionActions.quickCompact(id);
      return { success: true };
    } catch (error) {
      logger.error(`[Session] Quick compact failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /** Context menu "Clone": fork the session from its stripped transcript; the source keeps running. */
  ipcMain.handle('session:clone', (_event, id: string, cliType?: string) => {
    try {
      if (!sessionActions) throw new Error('Clone is not available');
      sessionActions.clone(id, cliType);
      return { success: true };
    } catch (error) {
      logger.error(`[Session] Clone failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  /** Context menu "Switch CLI": continue the session under the picked CLI type. */
  ipcMain.handle('session:switchCli', (_event, id: string, cliType: string) => {
    try {
      if (!sessionActions) throw new Error('Switch CLI is not available');
      sessionActions.switchCli(id, cliType);
      return { success: true };
    } catch (error) {
      logger.error(`[Session] Switch CLI failed: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  return () => {
    // no-op — health check removed, PTY exit events handle cleanup
  };
}
