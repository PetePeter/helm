/**
 * Software Factory IPC: the renderer's view of factories (docs/software-factory.md).
 * One read, `factory:status`, returns the whole tree; `factory:changed` pushes the same
 * shape whenever a factory or a member of one changes. Live session state is not part of
 * it: the UI joins on sessionId with the session store.
 */
import { ipcMain, BrowserWindow } from 'electron';
import { logger } from '../../utils/logger.js';
import type { FactoryManager, CreateFactoryParams, UpdateFactoryParams } from '../../session/factory-manager.js';
import type { RoleManager } from '../../session/role-manager.js';
import type { SessionManager } from '../../session/manager.js';
import type { WindowManager } from '../window-manager.js';
import type { Factory, FactoryStatus, QuotaAccountView, RoleDefinition, RoleEnforcementTable, RoleSessionParams, RoleUsage } from '../../types/factory.js';
import { createFeatureBranch, currentBranch, hasRemote, localBranches } from '../../session/factory-git.js';
import { projectRepos } from '../../session/factory-repos.js';
import type { CloseReadiness, SequenceRemovalQuestion, SequenceRemovalResult, SequenceRemovalTold } from '../../session/factory-close.js';
import type { SessionAddedEvent, SessionInfo, SessionRemovedEvent, SessionUpdatedEvent } from '../../types/session.js';

/** The slice of the control service the handlers call; the active profile's, resolved per call. */
export interface FactoryHandlerService {
  factoryStatus(): FactoryStatus;
  roleEnforcementTable(): Promise<RoleEnforcementTable>;
  createSession(callerSessionId: undefined, params: RoleSessionParams): Promise<{ id: string; roleWarning?: string }>;
  quotaAccounts(): QuotaAccountView[];
  roleUsage(): RoleUsage;
  setRole(callerSessionId: string | undefined, input: Partial<RoleDefinition> & { id: string }): RoleDefinition;
  factoryAttach(callerSessionId: string | undefined, sessionRef: string, factoryId: string): { ok: true; sessionId: string; factoryId: string };
  setFactoryPaused(callerSessionId: string | undefined, id: string, paused: boolean): Factory;
  deleteFactory(callerSessionId: undefined, id: string): Promise<{ ok: true; closedSessionIds: string[] }>;
  forceCloseFactory(id: string, discardWork: boolean): Promise<{ ok: true; closedSessionIds: string[]; resetPlans: string[]; leftBehind: string[] }>;
  factoryCloseCheck(id: string, sequenceId?: string): Promise<CloseReadiness>;
  factoryAddSequence(callerSessionId: string | undefined, id: string, sequenceId: string): Promise<{ ok: true; factoryId: string; sequenceId: string; added: boolean }>;
  factorySequenceRemovalQuestion(id: string, sequenceId: string): Promise<SequenceRemovalQuestion>;
  factoryRemoveSequenceConfirmed(id: string, sequenceId: string, told: SequenceRemovalTold): Promise<SequenceRemovalResult>;
}

const CHANGE_DEBOUNCE_MS = 250;

export function setupFactoryHandlers(deps: {
  factoryManager: FactoryManager;
  roleManager: RoleManager;
  sessionManager: SessionManager;
  /** Its plans: who is on one, and its title, are part of the status (huddles). */
  planManager?: { on(event: 'plan:changed', listener: () => void): unknown };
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
      try {
        if (!win.isDestroyed()) win.webContents.send('factory:changed', status);
      } catch (error) {
        logger.warn(`[Factory] could not send a factory change to one window: ${error}`);
      }
    }
  };
  // Session rows change constantly (activity); only a factory member's change matters, and bursts coalesce.
  const schedule = () => { if (!timer) timer = setTimeout(broadcast, CHANGE_DEBOUNCE_MS); };
  // added/updated carry the SessionInfo itself; removed carries it as `session`.
  const onSession = (session: SessionInfo | undefined) => { if (session?.factoryId) schedule(); };
  deps.factoryManager.on('changed', schedule);
  deps.sessionManager.on('session:added', (event: SessionAddedEvent) => onSession(event));
  deps.sessionManager.on('session:updated', (event: SessionUpdatedEvent) => onSession(event));
  deps.sessionManager.on('session:removed', (event: SessionRemovedEvent) => onSession(event.session));
  deps.planManager?.on('plan:changed', () => { if (deps.factoryManager.list().length) schedule(); });
  deps.onActiveProfileChanged?.(schedule);

  ipcMain.handle('factory:status', (): FactoryStatus => deps.getService().factoryStatus());
  ipcMain.handle('factory:roles', (): RoleDefinition[] => deps.roleManager.list());
  // Per CLI type and restricted role: { level: full | partial | none, reason }. A report for the UI to warn on, never a gate.
  // The desktop Roles page edits in place: the user is the caller, so no session-role gate applies.
  ipcMain.handle('factory:role-set', (_event, input: Partial<RoleDefinition> & { id: string }): RoleDefinition => deps.getService().setRole(undefined, input));
  ipcMain.handle('factory:role-delete', (_event, id: string): { ok: true } => { deps.roleManager.delete(id); return { ok: true }; });
  ipcMain.handle('factory:role-usage', (): RoleUsage => deps.getService().roleUsage());
  ipcMain.handle('factory:accounts', (): QuotaAccountView[] => deps.getService().quotaAccounts());
  ipcMain.handle('factory:enforcement', (): Promise<RoleEnforcementTable> => deps.getService().roleEnforcementTable());
  // New session with a role, and the factory manager a new factory starts with: the user is the caller,
  // so this is session_create's path with no caller session. Only the known fields cross.
  ipcMain.handle('session:create-with-role', (_event, params: RoleSessionParams) =>
    deps.getService().createSession(undefined, {
      cliType: params.cliType, dirPath: params.dirPath, roleId: params.roleId,
      ...(typeof params.initialPrompt === 'string' ? { initialPrompt: params.initialPrompt } : {}),
      ...(typeof params.factoryId === 'string' ? { factoryId: params.factoryId } : {}),
    }));
  // The New factory form's target branch default: the checkout's branch, null when it is not a repo or detached.
  ipcMain.handle('factory:current-branch', (_event, dirPath: string): Promise<string | null> =>
    currentBranch(dirPath).catch(() => null));
  // The New factory form's push default: on only when the checkout has a remote to push to.
  // The New factory form's target branch choices: the checkout's local branches, [] outside a repo.
  ipcMain.handle('factory:branches', (_event, dirPath: string): Promise<string[]> =>
    localBranches(dirPath).catch(() => []));
  // The New factory form's repository choices: the project's folders and their direct subfolders that are git repos.
  ipcMain.handle('factory:repos', (_event, folders: string[]): string[] =>
    Array.isArray(folders) && folders.length && folders.every(f => typeof f === 'string')
      ? projectRepos({ canonicalPath: folders[0], alternatePaths: folders.slice(1) }) : []);
  // The New factory form's "New branch": feature/<name> at HEAD, local only (no checkout, no push).
  ipcMain.handle('factory:create-branch', (_event, dirPath: string, name: string): Promise<string> => createFeatureBranch(dirPath, name));
  ipcMain.handle('factory:has-remote', (_event, dirPath: string): Promise<boolean> => hasRemote(dirPath));
  ipcMain.handle('factory:create', (_event, params: CreateFactoryParams): Factory => deps.factoryManager.create(params));
  ipcMain.handle('factory:update', (_event, id: string, update: UpdateFactoryParams): Factory => deps.factoryManager.update(id, update));
  // The user closes: the same close rule as factory_delete (session/factory-close.ts), no caller session.
  ipcMain.handle('factory:delete', (_event, id: string) => deps.getService().deleteFactory(undefined, id));
  // The user force closes from the desktop: no checks. Never exposed over MCP.
  ipcMain.handle('factory:force-close', (_event, id: string, discardWork: boolean) => deps.getService().forceCloseFactory(id, discardWork === true));
  ipcMain.handle('factory:close-check', (_event, id: string, sequenceId?: string) =>
    deps.getService().factoryCloseCheck(id, typeof sequenceId === 'string' ? sequenceId : undefined));
  // The pane's sequence picker: the user hands a project sequence to the factory (factory_add_sequence's path, no caller session).
  ipcMain.handle('factory:add-sequence', (_event, id: string, sequenceId: string) => deps.getService().factoryAddSequence(undefined, id, sequenceId));
  // The X on a sequence's band: the question, then the removal of exactly what it named. Never exposed over MCP.
  ipcMain.handle('factory:remove-sequence-question', (_event, id: string, sequenceId: string) => deps.getService().factorySequenceRemovalQuestion(id, sequenceId));
  ipcMain.handle('factory:remove-sequence', (_event, id: string, sequenceId: string, told: SequenceRemovalTold) => deps.getService().factoryRemoveSequenceConfirmed(id, sequenceId, told));
  // The user pauses or resumes: no caller session.
  ipcMain.handle('factory:set-paused', (_event, id: string, paused: boolean): Factory => deps.getService().setFactoryPaused(undefined, id, paused === true));
  // The user attaches: no caller session, so the manager-only rule for LLM callers does not apply.
  ipcMain.handle('factory:attach', (_event, sessionId: string, factoryId: string) => deps.getService().factoryAttach(undefined, sessionId, factoryId));
}
