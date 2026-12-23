import type { BrowserWindow } from 'electron';
import type { SessionManager } from '../../session/manager.js';
import type { SessionInfo, SessionUpdatedEvent } from '../../types/session.js';
import type { WindowManager } from '../window-manager.js';

type SessionGridRouting = { windowForSession: (sessionId: string) => BrowserWindow | undefined };

/**
 * Route session events to the main renderer, planner pop-outs, and only the
 * grid that displays an updated session. The supplied session manager may be
 * an ActiveProfileRuntimeView proxy, so listeners follow the active profile.
 */
export function registerSessionWindowRouting(
  sessionManager: Pick<SessionManager, 'on' | 'off'>,
  windowManager: Pick<WindowManager, 'getMainWindow' | 'getPlannerWindows'>,
  grid: SessionGridRouting,
): () => void {
  const sendOnce = (windows: Array<ReturnType<WindowManager['getMainWindow']>>, channel: string, payload: unknown) => {
    const sent = new Set<number>();
    for (const window of windows) {
      if (!window || window.isDestroyed() || sent.has(window.id)) continue;
      sent.add(window.id);
      window.webContents.send(channel, payload);
    }
  };
  const mainAndPlanners = () => [windowManager.getMainWindow(), ...windowManager.getPlannerWindows()];

  const onAdded = (session: SessionInfo) => {
    sendOnce(mainAndPlanners(), 'session:spawned-externally', session);
  };
  const onRemoved = ({ session }: { session: SessionInfo }) => {
    sendOnce(mainAndPlanners(), 'session:removed', session.id);
  };
  const onUpdated = (session: SessionUpdatedEvent) => {
    sendOnce([...mainAndPlanners(), grid.windowForSession(session.id)], 'session:updated', session);
  };

  sessionManager.on('session:added', onAdded);
  sessionManager.on('session:removed', onRemoved);
  sessionManager.on('session:updated', onUpdated);
  return () => {
    sessionManager.off('session:added', onAdded);
    sessionManager.off('session:removed', onRemoved);
    sessionManager.off('session:updated', onUpdated);
  };
}
