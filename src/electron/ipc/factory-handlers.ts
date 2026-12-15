/**
 * Software Factory IPC: the renderer's view of factories (docs/software-factory.md).
 * One read, `factory:status`, returns the whole tree; `factory:changed` pushes the same
 * shape whenever a factory or a member of one changes. Live session state is not part of
 * it: the UI joins on sessionId with the session store.
 */
import { ipcMain, BrowserWindow } from 'electron';
import type { FactoryManager, CreateFactoryParams, UpdateFactoryParams } from '../../session/factory-manager.js';
import type { RoleManager } from '../../session/role-manager.js';
import type { SessionManager } from '../../session/manager.js';
import type { WindowManager } from '../window-manager.js';
import type { Factory, FactoryStatus, RoleDefinition, RoleEnforcementTable } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';

/** The slice of the control service the handlers call; the active profile's, resolved per call. */
export interface FactoryHandlerService {
  factoryStatus(): FactoryStatus;
  roleEnforcementTable(): Promise<RoleEnforcementTable>;
  factoryAttach(callerSessionId: string | undefined, sessionRef: string, factoryId: string): { ok: true; sessionId: string; factoryId: string };
}

const CHANGE_DEBOUNCE_MS = 250;

export function setupFactoryHandlers(deps: {
  factoryManager: FactoryManager;
  roleManager: RoleManager;
  sessionManager: SessionManager;
  getService: () => FactoryHandlerService;
  windowManager?: WindowManager;
  /**
   * Called when the desktop's active profile changes. The managers above are views that follow the
   * active profile, so what they push is always the active profile's; this one re-pushes on the
   * switch itself, so a pane that is open shows the new profile's factories, not the last one's.
   */
  onActiveProfileChanged?: (listener: () => void) => void;
}): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const broadcast = () => {
    timer = null;
    const status = deps.getService().factoryStatus();
    for (const win of deps.windowManager?.getAllWindows() ?? BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('factory:changed', status);
    }
  };
  // Session rows change constantly (activity); only a factory member's change matters, and bursts coalesce.
  const schedule = () => { if (!timer) timer = setTimeout(broadcast, CHANGE_DEBOUNCE_MS); };
  const onSession = (event: { session?: SessionInfo }) => { if (event.session?.factoryId) schedule(); };
  deps.factoryManager.on('changed', schedule);
  deps.sessionManager.on('session:added', onSession);
  deps.sessionManager.on('session:updated', onSession);
  deps.sessionManager.on('session:removed', onSession);
  deps.onActiveProfileChanged?.(schedule);

  ipcMain.handle('factory:status', (): FactoryStatus => deps.getService().factoryStatus());
  ipcMain.handle('factory:roles', (): RoleDefinition[] => deps.roleManager.list());
  // Per CLI type and restricted role: { level: full | partial | none, reason }. A report for the UI to warn on, never a gate.
  ipcMain.handle('factory:enforcement', (): Promise<RoleEnforcementTable> => deps.getService().roleEnforcementTable());
  ipcMain.handle('factory:create', (_event, params: CreateFactoryParams): Factory => deps.factoryManager.create(params));
  ipcMain.handle('factory:update', (_event, id: string, update: UpdateFactoryParams): Factory => deps.factoryManager.update(id, update));
  ipcMain.handle('factory:delete', (_event, id: string): { ok: true } => { deps.factoryManager.delete(id); return { ok: true }; });
  // The user attaches: no caller session, so the manager-only rule for LLM callers does not apply.
  ipcMain.handle('factory:attach', (_event, sessionId: string, factoryId: string) => deps.getService().factoryAttach(undefined, sessionId, factoryId));
}
