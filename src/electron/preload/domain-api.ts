import type { CaseMode, InkStroke, InterjectionKind, Walkthrough, WalkthroughLayout, WalkthroughStatus } from '../../types/walkthrough.js';
import { ipcRenderer } from 'electron';
import type { PtyWriteOptions } from '../../session/delivery-context.js';
import type { SessionMessageFlight } from '../../session/message-flight.js';
import type { SessionMission, SessionUpdatedEvent } from '../../types/session.js';
import type { PlanItem } from '../../types/plan.js';
import type { ArchiveRow } from '../../session/archive-list.js';
import type { GridSnapshot, GridWindowInfo } from '../../types/grid.js';
import type { PushStatus } from '../../types/push-heartbeat.js';
import type { PcStats } from '../../types/pc-stats.js';
import type { ScheduledTaskHistoryEntry } from '../../types/scheduled-task.js';
import type { CreateFactoryParams, UpdateFactoryParams } from '../../session/factory-manager.js';
import type { CloseReadiness, SequenceRemovalQuestion, SequenceRemovalResult, SequenceRemovalTold } from '../../session/factory-close.js';
import type { Factory, FactoryStatus, QuotaAccountView, RoleDefinition, RoleEnforcementTable, RoleSessionParams, RoleUsage } from '../../types/factory.js';
import type { CreateMqttRuleParams, MqttBrokerConfig, MqttRule, MqttSnapshot, MqttTopicInfo, UpdateMqttRuleParams } from '../../types/mqtt-trigger.js';
import type { SessionTempFolderResult, SessionTempFolderStatus } from '../../types/session-temp-folder.js';
import type { RecycleBinActionResult, RecycleBinEntry, RecycleBinRestoreResult, SessionTempUsage } from '../../types/recycle-bin.js';
import type { RuntimeGroup } from '../../types/runtime-group.js';
import type { ContextMenuAction } from '../../types/context-menu.js';
import type { Artifact, ArtifactIntent } from '../../types/artifact.js';
import type { ArtifactAttachment } from '../../types/artifact-attachment.js';
import type { Draft, DraftSend, DraftWriteResult } from '../../types/draft.js';
import type { SessionTodo, SessionTodosChanged } from '../../types/todo.js';
import type { UserTask, UserTaskAttachment, UserTaskPatch, UserTasksChanged } from '../../types/user-task.js';
import type { KeyQueryResult, Timesheet, TimesheetPeriod, TimesheetQueryResult, TokenQueryResult } from '../../session/time-tracker.js';
import type { EstimateView } from '../../session/eta-stats.js';
import type { FactoryStatsView } from '../../session/factory-stats.js';
import type { ApiToolConfig as ApiToolOptions } from '../../config/loader.js';
import type { VoiceConfig } from '../../config/loader.js';
import type { ChatJournalEntry } from '../../mobile/mobile-chat-journal.js';
import type { ChatUploadedAttachment } from '../../session/chat/chat-bridge.js';
import type { BroadcastPreviewReply, BroadcastSendReply } from '../ipc/broadcast-handlers.js';
import type { PlanChatReadReply, PlanChatSendReply, PlanNotebookReply } from '../ipc/plan-chat-handlers.js';
import type { PlanChatReadInput, PlanChatSendInput } from '../../types/plan-chat.js';
import type { ReleaseListResult } from '../../session/release-list.js';
import type { SandboxPublicInfo } from '../../utils/sandbox.js';
import {
  createPreloadDomains,
  type HelmPreloadApi,
} from './domain-builders.js';

export const PRELOAD_METHOD_IMPLEMENTATIONS = {
  walkthroughWindow: (action: 'open' | 'focus' | 'state', sessionId?: string): Promise<string | null> =>
    ipcRenderer.invoke('walkthrough:window', action, sessionId),
  onWalkthroughWindowChanged: (callback: (owner: string | null) => void) => {
    const listener = (_event: unknown, owner: string | null) => callback(owner);
    ipcRenderer.on('walkthrough:windowChanged', listener);
    return () => ipcRenderer.removeListener('walkthrough:windowChanged', listener);
  },
  walkthroughGet: (sessionId: string, id: string): Promise<Walkthrough> =>
    ipcRenderer.invoke('walkthrough:get', sessionId, id),
  walkthroughFrame: (sessionId: string, id: string, frameId: string): Promise<string> =>
    ipcRenderer.invoke('walkthrough:frame', sessionId, id, frameId),
  walkthroughList: (sessionId: string): Promise<Walkthrough[]> =>
    ipcRenderer.invoke('walkthrough:list', sessionId),
  walkthroughAnswer: (sessionId: string, id: string, questionId: string, option: string): Promise<void> =>
    ipcRenderer.invoke('walkthrough:answer', sessionId, id, questionId, option),
  walkthroughCapture: (sessionId: string, id: string, stepId: string, rect: Electron.Rectangle):
    Promise<{ frameId: string; width: number; height: number }> =>
    ipcRenderer.invoke('walkthrough:capture', sessionId, id, stepId, rect),
  walkthroughSelectFrame: (sessionId: string, id: string, stepId: string, frameId: string): Promise<void> =>
    ipcRenderer.invoke('walkthrough:selectFrame', sessionId, id, stepId, frameId),
  walkthroughFreeze: (sessionId: string, id: string, stepId: string, frameId: string): Promise<void> =>
    ipcRenderer.invoke('walkthrough:freeze', sessionId, id, stepId, frameId),
  walkthroughInk: (sessionId: string, id: string, stepId: string, frameId: string,
                   action: InkStroke | 'undo' | 'clear', color?: string): Promise<void> =>
    ipcRenderer.invoke('walkthrough:ink', sessionId, id, stepId, frameId, action, color),
  walkthroughFileIssue: (sessionId: string, id: string, stepId: string, frameId: string, title: string, comment: string, mode?: CaseMode): Promise<boolean> =>
    ipcRenderer.invoke('walkthrough:fileIssue', sessionId, id, stepId, frameId, title, comment, mode),
  walkthroughInterject: (sessionId: string, id: string, stepId: string | null, kind: InterjectionKind, text: string, mode?: CaseMode): Promise<void> =>
    ipcRenderer.invoke('walkthrough:interject', sessionId, id, stepId, kind, text, mode),
  walkthroughSetViewedStep: (sessionId: string, id: string, stepId: string | null): Promise<void> =>
    ipcRenderer.invoke('walkthrough:setViewedStep', sessionId, id, stepId),
  walkthroughSkipRecap: (sessionId: string, id: string, stepId: string): Promise<Walkthrough> =>
    ipcRenderer.invoke('walkthrough:skipRecap', sessionId, id, stepId),
  walkthroughSetLayout: (sessionId: string, id: string, layout: WalkthroughLayout): Promise<Walkthrough> =>
    ipcRenderer.invoke('walkthrough:setLayout', sessionId, id, layout),
  walkthroughSetStatus: (sessionId: string, id: string, status: WalkthroughStatus): Promise<Walkthrough> =>
    ipcRenderer.invoke('walkthrough:setStatus', sessionId, id, status),
  onWalkthroughChanged: (callback: (record: Walkthrough) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, record: Walkthrough) => callback(record);
    ipcRenderer.on('walkthrough:changed', listener);
    return () => { ipcRenderer.removeListener('walkthrough:changed', listener); };
  },

  // ========================================================================
  // Session Management
  // ========================================================================

  /**
   * Set the active session
   */
  sessionSetActive: (id: string) => ipcRenderer.invoke('session:setActive', id),

  /**
   * Get the active session
   */
  sessionGetActive: () => ipcRenderer.invoke('session:getActive'),

  /**
   * Remove a session
   */
  sessionRemove: (id: string) => ipcRenderer.invoke('session:remove', id),

  /**
   * Close a session (kill process and remove)
   */
  sessionClose: (id: string) => ipcRenderer.invoke('session:close', id),

  // ========================================================================
  // Grid window (multi-session tiles). See docs/grid-window.md.
  // ========================================================================

  /** Open a NEW grid window with these sessions; any already in a grid move out of it. */
  gridOpen: (sessionIds: string[]): Promise<{ success: boolean; gridId?: number; error?: string }> =>
    ipcRenderer.invoke('grid:open', sessionIds),

  /** Where every grid session lives right now. */
  gridGetSnapshot: (): Promise<GridSnapshot> => ipcRenderer.invoke('grid:getSnapshot'),

  /** Which grid window has OS focus (null when none does): the one window the gamepad drives. */
  gridGetPadOwner: (): Promise<number | null> => ipcRenderer.invoke('grid:getPadOwner'),

  /** From a grid window: its own id, name and remembered font for this monitor. */
  gridGetWindowInfo: (): Promise<GridWindowInfo | null> => ipcRenderer.invoke('grid:getWindowInfo'),

  /** Bring a session's terminal back to the main window; its grid tile becomes a placeholder. */
  gridPullToMain: (sessionId: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('grid:pullToMain', sessionId),

  /** Take a placeholder tile's session back from the main window into its grid. */
  gridTakeBack: (sessionId: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('grid:takeBack', sessionId),

  /** Drop a tile from its grid (a session still shown there returns to main). */
  gridRemoveTile: (sessionId: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('grid:removeTile', sessionId),

  /** Raise a session's grid window and focus its tile. */
  gridFocusSession: (sessionId: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('grid:focusSession', sessionId),

  /** Remember the grid terminal font for this window's monitor. */
  gridSetFont: (font: number): Promise<{ success: boolean }> => ipcRenderer.invoke('grid:setFont', font),

  /** Subscribe to placement changes (every window gets them). */
  onGridChanged: (callback: (snapshot: GridSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: GridSnapshot) => { callback(snapshot); };
    ipcRenderer.on('grid:changed', listener);
    return () => ipcRenderer.removeListener('grid:changed', listener);
  },

  /** Subscribe to the focused grid window changing (every window gets it). */
  onGridPadOwner: (callback: (gridId: number | null) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, gridId: number | null) => { callback(gridId); };
    ipcRenderer.on('grid:pad-owner', listener);
    return () => ipcRenderer.removeListener('grid:pad-owner', listener);
  },

  /** In a grid window: the main window asked to focus this session's tile. */
  onGridFocusTile: (callback: (sessionId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: string) => { callback(sessionId); };
    ipcRenderer.on('grid:focus-tile', listener);
    return () => ipcRenderer.removeListener('grid:focus-tile', listener);
  },

  /**
   * Rename a session
   */
  sessionRename: (id: string, newName: string) => ipcRenderer.invoke('session:rename', id, newName),

  /** Quick compact: strip the transcript, clear the session, have it read the file back. */
  sessionQuickCompact: (id: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('session:quickCompact', id),

  /** Fork the session from its stripped transcript; the source keeps running. */
  sessionClone: (id: string, cliType?: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('session:clone', id, cliType),

  /** Continue the session under another CLI type; the source closes to the recycle bin. */
  sessionSwitchCli: (id: string, cliType: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('session:switchCli', id, cliType),

  /** Freeze (refuse all input) or thaw a session. Returns the resulting state. */

  /** Keep the session's prompt cache warm (KeepWarmer pings), or switch it off. */
  sessionSetKeepWarm: (id: string, on: boolean): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('session:setKeepWarm', id, on),

  sessionSetFrozen: (id: string, frozen: boolean): Promise<{ success: boolean; frozen?: boolean; error?: string }> =>
    ipcRenderer.invoke('session:setFrozen', id, frozen),

  /** Set or clear the closure lock. Returns the resulting lock state. */
  sessionSetLocked: (id: string, locked: boolean): Promise<{ success: boolean; locked?: boolean; error?: string }> =>
    ipcRenderer.invoke('session:setLocked', id, locked),

  /** Hide or show the session in the Session List. */
  sessionSetHidden: (id: string, hidden: boolean): Promise<{ success: boolean; hidden?: boolean; error?: string }> =>
    ipcRenderer.invoke('session:setHidden', id, hidden),

  /** Set (or clear, with '') the session's mission TL;DR as the user. Max 500 chars. */
  sessionSetMission: (
    id: string,
    text: string,
  ): Promise<{ success: boolean; mission?: SessionMission | null; error?: string }> =>
    ipcRenderer.invoke('session:setMission', id, text),

  /** Persist the per-session mission bar height (px, clamped in main). */
  sessionSetMissionBarHeight: (id: string, px: number): Promise<{ success: boolean; height?: number; error?: string }> =>
    ipcRenderer.invoke('session:setMissionBarHeight', id, px),

  /** Read a session's draft (empty at revision 0 when never written). */
  draftGet: (sessionId: string): Promise<Draft> =>
    ipcRenderer.invoke('draft:get', sessionId),

  /** Replace the draft text as the user; refused when `baseRevision` is no longer current. */
  draftSet: (sessionId: string, text: string, baseRevision: number): Promise<DraftWriteResult> =>
    ipcRenderer.invoke('draft:set', sessionId, text, baseRevision),

  draftHistory: (sessionId: string): Promise<DraftSend[]> =>
    ipcRenderer.invoke('draft:history', sessionId),

  draftRecordSend: (sessionId: string, text: string, via: DraftSend['via']): Promise<DraftSend[]> =>
    ipcRenderer.invoke('draft:recordSend', sessionId, text, via),

  /** Read the LLM-managed checklist for a session. */
  todoList: (sessionId: string): Promise<SessionTodo[]> => ipcRenderer.invoke('todo:list', sessionId),

  // ========================================================================
  // User Tasks — the user's own board; the desktop always acts as the user
  // ========================================================================

  userTaskList: (): Promise<UserTask[]> => ipcRenderer.invoke('userTask:list'),
  userTaskAdd: (input: { title: string; body?: string; urgent?: boolean; projectId?: string }): Promise<UserTask> =>
    ipcRenderer.invoke('userTask:add', input),
  userTaskUpdate: (id: string, patch: UserTaskPatch): Promise<UserTask> =>
    ipcRenderer.invoke('userTask:update', id, patch),
  userTaskCheck: (id: string, itemId: string, done: boolean): Promise<UserTask> =>
    ipcRenderer.invoke('userTask:check', id, itemId, done),
  userTaskDelete: (id: string): Promise<boolean> => ipcRenderer.invoke('userTask:delete', id),
  userTaskDeleteDone: (): Promise<number> => ipcRenderer.invoke('userTask:deleteDone'),
  userTaskReadAttachment: (taskId: string, attachmentId: string): Promise<{
    attachment: UserTaskAttachment; encoding: 'utf8' | 'base64'; content: string;
  }> => ipcRenderer.invoke('userTask:readAttachment', taskId, attachmentId),
  userTaskOpenAttachment: (taskId: string, attachmentId: string): Promise<boolean> =>
    ipcRenderer.invoke('userTask:openAttachment', taskId, attachmentId),
  userTaskSaveAttachment: (taskId: string, attachmentId: string): Promise<string | null> =>
    ipcRenderer.invoke('userTask:saveAttachment', taskId, attachmentId),

  /** Forward an action from a grid tile's terminal to the main window's shared UI. */
  sessionDispatchContextMenuAction: (action: ContextMenuAction): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('session:dispatchContextMenuAction', action),

  /**
   * Raise the window that owns a session (main or a grid).
   */
  sessionFocusWindow: (id: string) => ipcRenderer.invoke('session:focusWindow', id),

  // ========================================================================
  // Configuration
  // ========================================================================

  /**
   * Get all configuration data
   */
  configGetAll: () => ipcRenderer.invoke('config:getAll'),

  /**
   * Get bindings for a specific CLI type
   */
  configGetBindings: (cliType: string) => ipcRenderer.invoke('config:getBindings', cliType),

  /**
   * Get available CLI types
   */
  configGetCliTypes: () => ipcRenderer.invoke('config:getCliTypes'),

/**
   * Get chipbar quick-action buttons for the current profile
   */
  configGetChipbarActions: () => ipcRenderer.invoke('config:getChipbarActions') as Promise<{
    actions: Array<{ label: string; sequence: string }>;
    inboxDir: string;
  }>,

  /**
   * Update chipbar quick-action buttons for the current profile
   */
  configSetChipbarActions: (actions: Array<{ label: string; sequence: string }>) =>
    ipcRenderer.invoke('config:setChipbarActions', actions),

  /**
   * Create or update a named sequence group for a CLI type
   */
  configSetSequenceGroup: (cliType: string, groupId: string, items: Array<{ label: string; sequence: string }>) =>
    ipcRenderer.invoke('config:setSequenceGroup', cliType, groupId, items),

  /**
   * Remove a named sequence group for a CLI type
   */
  configRemoveSequenceGroup: (cliType: string, groupId: string) =>
    ipcRenderer.invoke('config:removeSequenceGroup', cliType, groupId),

  /**
   * Binding profiles — shared button maps a CLI type points at via bindingProfileId
   */
  configGetBindingProfiles: () => ipcRenderer.invoke('config:getBindingProfiles') as Promise<
    Array<{ id: string; name: string; bindings: Record<string, any> }>
  >,

  configSetBinding: (profileId: string, button: string, binding: any) =>
    ipcRenderer.invoke('config:setBinding', profileId, button, binding),

  configRemoveBinding: (profileId: string, button: string) =>
    ipcRenderer.invoke('config:removeBinding', profileId, button),

  configCreateBindingProfile: (name: string, copyFromId?: string) =>
    ipcRenderer.invoke('config:createBindingProfile', name, copyFromId),

  configRenameBindingProfile: (id: string, name: string) =>
    ipcRenderer.invoke('config:renameBindingProfile', id, name),

  configDeleteBindingProfile: (id: string) =>
    ipcRenderer.invoke('config:deleteBindingProfile', id),

  /**
   * Get haptic feedback setting
   */
  configGetHapticFeedback: () => ipcRenderer.invoke('config:getHapticFeedback'),

  /**
   * Set haptic feedback setting
   */
  configSetHapticFeedback: (enabled: boolean) => ipcRenderer.invoke('config:setHapticFeedback', enabled),

  /**
   * Get notifications setting
   */
  configGetNotifications: () => ipcRenderer.invoke('config:getNotifications'),

  /**
   * Set notifications setting
   */
  configSetNotifications: (enabled: boolean) => ipcRenderer.invoke('config:setNotifications', enabled),

  /** Whether the one-time first-run guide has been completed or skipped. */
  configGetOnboardingCompleted: (): Promise<boolean> => ipcRenderer.invoke('config:getOnboardingCompleted'),

  /** Persist first-run guide completion. */
  configSetOnboardingCompleted: (completed: boolean): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('config:setOnboardingCompleted', completed),

  /**
   * Get localhost MCP server settings
   */
  configGetMcpConfig: () => ipcRenderer.invoke('config:getMcpConfig'),

  /**
   * Update localhost MCP server settings
   */
  configSetMcpConfig: (updates: { enabled?: boolean; port?: number; authToken?: string }) =>
    ipcRenderer.invoke('config:setMcpConfig', updates),

  /** Voice operator singleton settings (docs/voice-operator.md). */
  configGetOperatorConfig: (): Promise<{ enabled: boolean; cliType: string; compactEveryMinutes: number; rules: string }> =>
    ipcRenderer.invoke('config:getOperatorConfig'),

  /** Persist operator settings; main re-ensures the operator session at once. */
  configSetOperatorConfig: (updates: { enabled?: boolean; cliType?: string; compactEveryMinutes?: number; rules?: string }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('config:setOperatorConfig', updates),

  /**
   * Get cross-machine fleet transport settings (enabled/host/port).
   */
  configGetFleetConfig: () => ipcRenderer.invoke('config:getFleetConfig'),

  /**
   * Live fleet status: whether the stack is actually running, why not if it
   * failed, and the addresses another machine can pair against.
   */
  configGetFleetStatus: () => ipcRenderer.invoke('config:getFleetStatus'),

  /**
   * Update fleet transport settings; the main process persists then hot-applies
   * the live fleet stack (start/stop/restart) without an app restart.
   */
  configSetFleetConfig: (updates: { enabled?: boolean; host?: string; port?: number }) =>
    ipcRenderer.invoke('config:setFleetConfig', updates),

  /**
   * Generate and persist a new localhost MCP auth token
   */
  configGenerateMcpToken: () => ipcRenderer.invoke('config:generateMcpToken'),

  /**
   * Get ESC protection setting
   */
  configGetEscProtectionEnabled: () => ipcRenderer.invoke('config:getEscProtectionEnabled'),

  /**
   * Set ESC protection setting
   */
  configSetEscProtectionEnabled: (enabled: boolean) => ipcRenderer.invoke('config:setEscProtectionEnabled', enabled),

  /**
   * Get sort preferences for an area (sessions or bindings)
   */
  configGetSortPrefs: (area: string) => ipcRenderer.invoke('config:getSortPrefs', area),

  /**
   * Set sort preferences for an area (sessions or bindings)
   */
  configSetSortPrefs: (area: string, prefs: { field?: string; direction?: string }) =>
    ipcRenderer.invoke('config:setSortPrefs', area, prefs),

  /**
   * Get plan filter preferences
   */
  configGetPlanFilters: () =>
    ipcRenderer.invoke('config:getPlanFilters'),

  /**
   * Set plan filter preferences
   */
  configSetPlanFilters: (filters: {
    types?: { bug?: 'either' | 'yes' | 'no'; feature?: 'either' | 'yes' | 'no'; research?: 'either' | 'yes' | 'no'; untyped?: 'either' | 'yes' | 'no' };
    statuses?: { planning?: 'either' | 'yes' | 'no'; ready?: 'either' | 'yes' | 'no'; coding?: 'either' | 'yes' | 'no'; review?: 'either' | 'yes' | 'no'; blocked?: 'either' | 'yes' | 'no'; done?: 'either' | 'yes' | 'no'; suggested?: 'either' | 'yes' | 'no' };
    hasAttachment?: { yes?: 'either' | 'yes' | 'no'; no?: 'either' | 'yes' | 'no' };
    auto?: 'either' | 'yes' | 'no';
  }) =>
    ipcRenderer.invoke('config:setPlanFilters', filters),

  configGetFilterPreference: (id: string): Promise<unknown> =>
    ipcRenderer.invoke('config:getFilterPreference', id),
  configSetFilterPreference: (id: string, value: unknown) =>
    ipcRenderer.invoke('config:setFilterPreference', id, value),
  onFilterPreferenceChanged: (callback: (change: { id: string; value: unknown }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: { id: string; value: unknown }) => { callback(change); };
    ipcRenderer.on('config:filterPreferenceChanged', listener);
    return () => ipcRenderer.removeListener('config:filterPreferenceChanged', listener);
  },

  configGetSessionGroupPrefs: () =>
    ipcRenderer.invoke('config:getSessionGroupPrefs') as Promise<{
      order: string[];
      collapsed: string[];
      bookmarked?: string[];
      collapsedMembers?: string[];
      sessionPreviewLines?: number;
      sessionPreviewMinWidth?: number;
      sessionPreviewMode?: 'on' | 'off' | 'selected-only';
    }>,

  configSetSessionGroupPrefs: (prefs: {
    order: string[];
    collapsed: string[];
    bookmarked?: string[];
    collapsedMembers?: string[];
    sessionPreviewLines?: number;
    sessionPreviewMinWidth?: number;
    sessionPreviewMode?: 'on' | 'off' | 'selected-only';
  }) =>
    ipcRenderer.invoke('config:setSessionGroupPrefs', prefs),


  configRemoveBookmarkedDir: (dirPath: string) =>
    ipcRenderer.invoke('config:removeBookmarkedDir', dirPath),

  /**
   * Get the raw spawn command for a CLI type (for embedded PTY — no terminal wrapper)
   */
  configGetSpawnCommand: (cliType: string) => ipcRenderer.invoke('config:getSpawnCommand', cliType),


  configGetDpadConfig: () => ipcRenderer.invoke('config:getDpadConfig'),

  configGetStickConfig: (stick: string) => ipcRenderer.invoke('config:getStickConfig', stick),



  /** Get the renderer-owned versioned dock workspace. */
  configGetWorkspaceLayout: () =>
    ipcRenderer.invoke('config:getWorkspaceLayout') as Promise<unknown>,

  /** Persist the renderer-owned versioned dock workspace. */
  configSetWorkspaceLayout: (layout: unknown) =>
    ipcRenderer.invoke('config:setWorkspaceLayout', layout),

  /** The folder for what cannot be deleted; null when off (docs/trash-folder.md). */
  configGetTrashFolder: (): Promise<string | null> => ipcRenderer.invoke('config:getTrashFolder'),
  /** Main shows the picker, checks the choice and saves it. `path` is what is set afterwards. Admin only. */
  configChooseTrashFolder: (): Promise<{ success: boolean; path: string | null; error?: string }> =>
    ipcRenderer.invoke('config:chooseTrashFolder'),
  configClearTrashFolder: (): Promise<{ success: boolean; path: string | null; error?: string }> =>
    ipcRenderer.invoke('config:clearTrashFolder'),
  configOpenTrashFolder: (): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('config:openTrashFolder'),

  /** Where the session temp folders are (docs/session-temp-folder.md). The changes are admin only and apply at the next start. */
  configGetSessionTempFolder: (): Promise<SessionTempFolderStatus> => ipcRenderer.invoke('config:getSessionTempFolder'),
  configChooseSessionTempFolder: (): Promise<SessionTempFolderResult> => ipcRenderer.invoke('config:chooseSessionTempFolder'),
  configUseDefaultSessionTempFolder: (): Promise<SessionTempFolderResult> => ipcRenderer.invoke('config:useDefaultSessionTempFolder'),
  configCancelSessionTempFolder: (): Promise<SessionTempFolderResult> => ipcRenderer.invoke('config:cancelSessionTempFolder'),
  configContinueWithoutOldSessionTemp: (): Promise<SessionTempFolderResult> => ipcRenderer.invoke('config:continueWithoutOldSessionTemp'),
  /** Opens the folder in use, or an old one that still holds files. */
  configOpenSessionTempFolder: (oldRoot?: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('config:openSessionTempFolder', oldRoot),
  configGetEditorPrefs: () => ipcRenderer.invoke('config:getEditorPrefs') as Promise<{
    contextEditorHeight?: number;
    planEditorHeight?: number;
    sequenceModalWidth?: number;
    sequenceModalHeight?: number;
    sequenceModalBounds?: { left: number; top: number; right: number; bottom: number };
  }>,

  configSetEditorPrefs: (prefs: { contextEditorHeight?: number; planEditorHeight?: number; sequenceModalWidth?: number; sequenceModalHeight?: number; sequenceModalBounds?: { left: number; top: number; right: number; bottom: number } }) =>
    ipcRenderer.invoke('config:setEditorPrefs', prefs),

  // ========================================================================
  // PTY Terminal Management
  // ========================================================================

  /** Claim the current renderer as the terminal owner and return PTY replay. */
  terminalAttach: (sessionId: string) =>
    ipcRenderer.invoke('terminal:attach', sessionId) as Promise<{ success: boolean; replay?: string; error?: string }>,

  /** Spawn a new embedded PTY terminal */
  ptySpawn: (sessionId: string, command: string, args: string[], cwd?: string, cliType?: string, contextText?: string, resumeSessionName?: string) =>
    ipcRenderer.invoke('pty:spawn', sessionId, command, args, cwd, cliType, contextText, resumeSessionName),

  /** Write data to a PTY terminal's stdin */
  ptyWrite: (sessionId: string, data: string, options?: PtyWriteOptions) =>
    ipcRenderer.invoke('pty:write', sessionId, data, options),

  /** Whether a permission or choice prompt is open in a terminal */
  ptyIsPromptOpen: (sessionId: string) =>
    ipcRenderer.invoke('pty:isPromptOpen', sessionId) as Promise<boolean>,

  /** Write scroll keys to a PTY without triggering output-activity detection */
  ptyScrollInput: (sessionId: string, data: string) =>
    ipcRenderer.invoke('pty:scrollInput', sessionId, data),

  /** Resize a PTY terminal */
  ptyResize: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.invoke('pty:resize', sessionId, cols, rows),

  /** Suppress activity promotion before terminal switch */
  ptyMarkSwitching: (sessionId: string) =>
    ipcRenderer.invoke('pty:markSwitching', sessionId),

  /** Kill a PTY terminal */
  ptyKill: (sessionId: string) =>
    ipcRenderer.invoke('pty:kill', sessionId),

  /** Subscribe to PTY output data */
  onPtyData: (callback: (sessionId: string, data: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: string, data: string) => { callback(sessionId, data); };
    ipcRenderer.on('pty:data', listener);
    return () => ipcRenderer.removeListener('pty:data', listener);
  },

  /** Subscribe to PTY exit events */
  onPtyExit: (callback: (sessionId: string, exitCode: number) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: string, exitCode: number) => { callback(sessionId, exitCode); };
    ipcRenderer.on('pty:exit', listener);
    return () => ipcRenderer.removeListener('pty:exit', listener);
  },


  /** Subscribe to activity change events */
  onPtyActivityChange: (callback: (event: { sessionId: string; level: string; lastOutputAt?: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('pty:activity-change', listener);
    return () => ipcRenderer.removeListener('pty:activity-change', listener);
  },

  /** Main's test push: confirm each beat with the value it carries (docs/push-heartbeat.md) */
  onPushHeartbeat: (callback: (sentAt: number) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sentAt: number) => { callback(sentAt); };
    ipcRenderer.on('push-heartbeat:beat', listener);
    return () => ipcRenderer.removeListener('push-heartbeat:beat', listener);
  },

  pushHeartbeatConfirm: (sentAt: number): Promise<void> =>
    ipcRenderer.invoke('push-heartbeat:confirm', sentAt),

  /** Whether main's pushes to this window are late or lost. The first call tells main the window listens. */
  pushHeartbeatStatus: (): Promise<PushStatus> =>
    ipcRenderer.invoke('push-heartbeat:status'),

  /** CPU, RAM and local disks of this PC (docs/pc-stats.md) */
  pcStatsGet: (): Promise<PcStats> => ipcRenderer.invoke('pc-stats:get'),

  /** Subscribe to PC stats; each update carries everything */
  onPcStatsChanged: (callback: (stats: PcStats) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, stats: PcStats) => { callback(stats); };
    ipcRenderer.on('pc-stats:changed', listener);
    return () => ipcRenderer.removeListener('pc-stats:changed', listener);
  },

  // ========================================================================
  // Compaction Handover
  // ========================================================================

  /** Drop a pending handover instead of waiting for it to be pasted back */
  handoverCancel: (sessionId: string) => ipcRenderer.invoke('handover:cancel', sessionId),

  /** Paste a pending handover now instead of waiting for the lull */
  handoverSendNow: (sessionId: string) => ipcRenderer.invoke('handover:send-now', sessionId),

  /** Session ids with a handover waiting */
  handoverList: (): Promise<string[]> => ipcRenderer.invoke('handover:list'),

  /** Whether a session has a handover waiting, and its text */
  handoverPending: (sessionId: string) => ipcRenderer.invoke('handover:pending', sessionId),

  /** Subscribe to a handover becoming pending (terminal should lock) */
  onHandoverArmed: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('handover:armed', listener);
    return () => ipcRenderer.removeListener('handover:armed', listener);
  },

  /** Subscribe to a handover being pasted back (terminal released) */
  onHandoverDelivered: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('handover:delivered', listener);
    return () => ipcRenderer.removeListener('handover:delivered', listener);
  },

  /** Subscribe to a handover being dropped undelivered */
  onHandoverLost: (callback: (event: { sessionId: string; reason: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('handover:lost', listener);
    return () => ipcRenderer.removeListener('handover:lost', listener);
  },

  // ========================================================================
  // Pipeline Queue
  // ========================================================================

  /** Enqueue a session in the pipeline */
  pipelineEnqueue: (sessionId: string) => ipcRenderer.invoke('pipeline:enqueue', sessionId),

  /** Remove a session from the waiting queue */
  pipelineDequeue: (sessionId: string) => ipcRenderer.invoke('pipeline:dequeue', sessionId),

  /** Get all sessions in the waiting queue */
  pipelineGetQueue: () => ipcRenderer.invoke('pipeline:getQueue'),

  /** Get a session's position in the queue (1-based, 0 if not queued) */
  pipelineGetPosition: (sessionId: string) => ipcRenderer.invoke('pipeline:getPosition', sessionId),

  /** Manually set a session's pipeline state */
  sessionSetState: (sessionId: string, state: string) => ipcRenderer.invoke('session:setState', sessionId, state),

  /** Subscribe to auto-handoff events */
  onPtyHandoff: (callback: (event: { fromSessionId: string; toSessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('pty:handoff', listener);
    return () => ipcRenderer.removeListener('pty:handoff', listener);
  },

  /** Subscribe to notification click events (focus + switch to session) */
  onNotificationClick: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('notification:click', listener);
    return () => ipcRenderer.removeListener('notification:click', listener);
  },

  /** Subscribe to LLM-directed notification bubbles */
  onLlmNotify: (callback: (data: { sessionId: string; title: string; content: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { sessionId: string; title: string; content: string }) => { callback(data); };
    ipcRenderer.on('notification:llmNotify', listener);
    return () => ipcRenderer.removeListener('notification:llmNotify', listener);
  },

  /** Subscribe to flash-attention requests (flash a session/group in the sidebar) */
  onFlashAttention: (callback: (data: { sessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { sessionId: string }) => { callback(data); };
    ipcRenderer.on('session:flashAttention', listener);
    return () => ipcRenderer.removeListener('session:flashAttention', listener);
  },

  /** Subscribe to externally-spawned session events (for example, from a paired phone). */
  onSessionSpawned: (callback: (session: { id: string; name: string; cliType: string; processId: number; workingDir?: string; cliSessionName?: string; lastOutputAt?: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('session:spawned-externally', listener);
    return () => ipcRenderer.removeListener('session:spawned-externally', listener);
  },

  /** Main removed a session (MCP close, operator cleanup…) — drop its row even when no pty:exit follows. */
  onSessionRemoved: (callback: (sessionId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: string) => { callback(sessionId); };
    ipcRenderer.on('session:removed', listener);
    return () => ipcRenderer.removeListener('session:removed', listener);
  },

  /** Subscribe to session metadata updates such as renames. */
  onSessionUpdated: (callback: (session: SessionUpdatedEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: SessionUpdatedEvent) => { callback(data); };
    ipcRenderer.on('session:updated', listener);
    return () => ipcRenderer.removeListener('session:updated', listener);
  },

  /** Subscribe to inter-session message flights (Session List envelope animation). */
  onSessionMessageFlight: (callback: (flight: SessionMessageFlight) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: SessionMessageFlight) => { callback(data); };
    ipcRenderer.on('session:message-flight', listener);
    return () => ipcRenderer.removeListener('session:message-flight', listener);
  },

  /** Acknowledge a message flight landing — releases the held PTY paste. */
  ackSessionMessageFlight: (flightId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('session:message-flight-ack', flightId),

  /** Subscribe to context-menu actions forwarded from grid windows. */
  onContextMenuAction: (callback: (action: ContextMenuAction) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: ContextMenuAction) => { callback(action); };
    ipcRenderer.on('session:contextMenuAction', listener);
    return () => ipcRenderer.removeListener('session:contextMenuAction', listener);
  },

  /**
   * Get working directory presets from config
   */
  configGetWorkingDirs: () => ipcRenderer.invoke('config:getWorkingDirs'),

  /**
   * CLI hook integrations (G1): per-CLI install state, read off the CLI's own
   * config file on disk. installed / outdated / not-installed / interpreter-missing.
   */
  hooksGetStatus: () => ipcRenderer.invoke('hooks:getStatus'),

  /**
   * Hook install state per LOGIN FOLDER — a second Claude/Codex account runs the
   * same CLI under another CLAUDE_CONFIG_DIR / CODEX_HOME. One entry per folder,
   * with the CLI types that share it; default folders are always listed.
   */
  hooksGetLoginFolders: () => ipcRenderer.invoke('hooks:getLoginFolders'),

  /**
   * Install (or bring current) Helm's hook block in a CLI's user-level config.
   * `loginDir` selects a non-default login folder and must be one hooksGetLoginFolders listed.
   */
  hooksInstall: (provider: string, loginDir?: string) => ipcRenderer.invoke('hooks:install', provider, loginDir),

  /** Remove Helm's hook block from a CLI's user-level config (optionally one login folder). Reversible. */
  hooksUninstall: (provider: string, loginDir?: string) => ipcRenderer.invoke('hooks:uninstall', provider, loginDir),


  /**
   * G9 reminder delivery: the user's per-reminder mode overrides
   * ('hook' | 'pty' | 'off'). Absent reminder = its shipped default.
   */
  configGetReminderDelivery: () => ipcRenderer.invoke('config:getReminderDelivery'),

  /** Set per-reminder delivery modes (partial merge; invalid values ignored). */
  configSetReminderDelivery: (modes: Record<string, string>) =>
    ipcRenderer.invoke('config:setReminderDelivery', modes),

  /** How long a session may keep a plan note, in minutes. */
  configGetNotePool: (): Promise<{ warnMinutes: number; releaseMinutes: number }> => ipcRenderer.invoke('config:getNotePool'),
  configSetNotePool: (limits: { warnMinutes: number; releaseMinutes: number }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('config:setNotePool', limits),

  /** User-edited hook injection templates; omitted ids use shipped defaults. */
  configGetHookInjections: () => ipcRenderer.invoke('config:getHookInjections'),
  configSetHookInjections: (updates: Record<string, string | null>) =>
    ipcRenderer.invoke('config:setHookInjections', updates),
  configResetHookInjections: () => ipcRenderer.invoke('config:resetHookInjections'),

  /**
   * G5 suggester usage feedback: the learned co-occurrence associations
   * (item ids + terms, never prompt text) and the recent learning events.
   */
  hooksGetSuggestionUsage: () => ipcRenderer.invoke('hooks:getSuggestionUsage'),

  /** Forget everything the suggester has learned. The store starts empty. */
  hooksResetSuggestionUsage: () => ipcRenderer.invoke('hooks:resetSuggestionUsage'),

  // ========================================================================
  // Project Management
  // ========================================================================

  /** List all project records */
  projectList: () => ipcRenderer.invoke('project:list'),

  /** Get a single project record by ID */
  projectGet: (id: string) => ipcRenderer.invoke('project:get', id),

  /** Create or resolve a project from a canonical directory path */
  projectCreate: (dirPath: string, name?: string) =>
    ipcRenderer.invoke('project:create', dirPath, name),

  /** Update a project's display name */
  projectUpdate: (id: string, patch: { name: string }) =>
    ipcRenderer.invoke('project:update', id, patch),

  /** Hide or restore a project in the phone's project picker without changing its data. */
  projectSetHiddenFromPicker: (id: string, hidden: boolean) =>
    ipcRenderer.invoke('project:setHiddenFromPicker', id, hidden),

  /** Delete a project record */
  projectDelete: (id: string) => ipcRenderer.invoke('project:delete', id),

  /** No-op: retained for API compatibility; projects are single-path records. */
  projectAddDir: (id: string, dirPath: string) =>
    ipcRenderer.invoke('project:addDir', id, dirPath),

  projectRemoveDir: (id: string, dirPath: string) =>
    ipcRenderer.invoke('project:removeDir', id, dirPath),

  /** Removes every alternate folder of the project that no longer exists on disk. */
  projectPruneMissingDirs: (id: string) =>
    ipcRenderer.invoke('project:pruneMissingDirs', id),

  /** No-op: retained for API compatibility; projects are single-path records. */
  projectSetMainDir: (id: string, dirPath: string) =>
    ipcRenderer.invoke('project:setMainDir', id, dirPath),

  // ========================================================================
  // Time tracking
  // ========================================================================

  /** All project totals, or one project's folder grid for a period, with the chart. */
  timeQuery: (params: { period: TimesheetPeriod; anchor: number; projectKey?: string }): Promise<TimesheetQueryResult> =>
    ipcRenderer.invoke('time:query', params),

  /** Tokens per configured CLI per column for a period, with the chart. */
  timeTokens: (period: TimesheetPeriod, anchor: number): Promise<TokenQueryResult> =>
    ipcRenderer.invoke('time:tokens', period, anchor),

  /** Physical desktop keydowns per project and column. */
  timeKeys: (period: TimesheetPeriod, anchor: number): Promise<KeyQueryResult> =>
    ipcRenderer.invoke('time:keys', period, anchor),

  /** A batch of keydowns for a session or a project view. */
  timeRecordKeys: (target: string | { dirPath: string }, count: number, at: number): Promise<void> =>
    ipcRenderer.invoke('time:record-keys', target, count, at),

  /** ETA accuracy for a period, optionally one folder: tiles, charts, recent rows. */
  timeEstimates: (period: TimesheetPeriod, anchor: number, dir?: string | null): Promise<EstimateView> =>
    ipcRenderer.invoke('time:estimates', period, anchor, dir ?? null),
  timeFactory: (period: TimesheetPeriod, anchor: number, factoryId?: string | null): Promise<FactoryStatsView> =>
    ipcRenderer.invoke('time:factory', period, anchor, factoryId ?? null),

  /** One project's timesheet: minutes per directory per day/week/month column. */
  timeTimesheet: (projectKey: string, period: TimesheetPeriod, anchor: number): Promise<Timesheet> =>
    ipcRenderer.invoke('time:timesheet', projectKey, period, anchor),

  /** Report user keystrokes in a non-terminal pane (planner, artifacts) to time tracking. */
  timeActivity: (target: { sessionId?: string; dirPath?: string; submit?: boolean }, keystrokes: number): Promise<void> =>
    ipcRenderer.invoke('time:activity', target, keystrokes),

  /** The same timesheet as CSV text. */
  timeCsv: (projectKey: string, period: TimesheetPeriod, anchor: number, projectName: string): Promise<string> =>
    ipcRenderer.invoke('time:csv', projectKey, period, anchor, projectName),

  // ========================================================================
  // Skills
  // ========================================================================

  skillList: () => ipcRenderer.invoke('skill:list'),
  skillGet: (id: string) => ipcRenderer.invoke('skill:get', id),
  skillGetStats: (id: string) => ipcRenderer.invoke('skill:getStats', id),
  skillSubmitFeedback: (id: string, stars: number, summary: string, improvement?: string) =>
    ipcRenderer.invoke('skill:submitFeedback', id, stars, summary, improvement),
  skillClearReviews: (id: string) => ipcRenderer.invoke('skill:clearReviews', id),
  skillResetUseCount: (id: string) => ipcRenderer.invoke('skill:resetUseCount', id),
  skillResetAllCounts: () => ipcRenderer.invoke('skill:resetAllCounts'),
  skillCreate: (input: { name: string; description?: string; body?: string; aiAmendable?: boolean; allProjects?: boolean; projectIds?: string[] }) =>
    ipcRenderer.invoke('skill:create', input),
  skillUpdate: (id: string, updates: { name?: string; description?: string; body?: string; aiAmendable?: boolean; allProjects?: boolean; projectIds?: string[] }) =>
    ipcRenderer.invoke('skill:update', id, updates),
  skillDelete: (id: string) => ipcRenderer.invoke('skill:delete', id),
  skillClone: (id: string) => ipcRenderer.invoke('skill:clone', id),

  // ========================================================================
  // Tools CRUD
  // ========================================================================

  toolsGetAll: () => ipcRenderer.invoke('tools:getAll'),
  /** Native + Helm tools an API tool can be ticked for. */
  toolsApiToolCatalog: (): Promise<Array<{ name: string; description: string; source: 'native' | 'helm' }>> =>
    ipcRenderer.invoke('tools:apiToolCatalog'),
  toolsAddCliType: (
    key: string, name: string,
    initialPrompt: Array<{label: string; sequence: string}>, initialPromptDelay: number,
    options?: {
      env?: Array<{ name: string; value: string }>;
      renameCommand?: string;
      spawnCommand?: string;
      resumeCommand?: string;
      continueCommand?: string;
      helmPreambleForInterSession?: boolean;
      largeTextAsTempFile?: boolean;
      disabledHookInjections?: string[];
      overrunStopPercent?: number;
      cacheExpireMinutes?: number | null;
      keepWarmPrompt?: string;
      mouseTracking?: boolean;
      submitSuffix?: string;
      helmActions?: { clear?: string; compact?: string; export?: string; stop?: string };
      api?: ApiToolOptions | null;
    },
  ) => ipcRenderer.invoke('tools:addCliType', key, name, initialPrompt, initialPromptDelay, options),
  toolsUpdateCliType: (
    key: string, name: string,
    initialPrompt: Array<{label: string; sequence: string}>, initialPromptDelay: number,
    options?: {
      env?: Array<{ name: string; value: string }>;
      renameCommand?: string;
      spawnCommand?: string;
      resumeCommand?: string;
      continueCommand?: string;
      helmPreambleForInterSession?: boolean;
      largeTextAsTempFile?: boolean;
      disabledHookInjections?: string[];
      overrunStopPercent?: number;
      cacheExpireMinutes?: number | null;
      keepWarmPrompt?: string;
      mouseTracking?: boolean;
      submitSuffix?: string;
      helmActions?: { clear?: string; compact?: string; export?: string; stop?: string };
      api?: ApiToolOptions | null;
    },
  ) => ipcRenderer.invoke('tools:updateCliType', key, name, initialPrompt, initialPromptDelay, options),
  toolsRemoveCliType: (key: string) => ipcRenderer.invoke('tools:removeCliType', key),
  /** Which CLI family a tool speaks — the CLI Integrations pane's Tool mapping dropdown. null clears. */
  toolsSetCliTypeProvider: (key: string, provider: 'claude' | 'codex' | 'copilot' | null) =>
    ipcRenderer.invoke('tools:setCliTypeProvider', key, provider),
  toolsReorderCliType: (index: number, direction: 'up' | 'down') =>
    ipcRenderer.invoke('tools:reorderCliType', index, direction),
  toolsGetPatterns: (cliType: string) => ipcRenderer.invoke('tools:getPatterns', cliType),
  toolsAddPattern: (cliType: string, rule: object) => ipcRenderer.invoke('tools:addPattern', cliType, rule),
  toolsUpdatePattern: (cliType: string, index: number, rule: object) => ipcRenderer.invoke('tools:updatePattern', cliType, index, rule),
  toolsRemovePattern: (cliType: string, index: number) => ipcRenderer.invoke('tools:removePattern', cliType, index),
  patternCancelSchedule: (sessionId: string) => ipcRenderer.invoke('pattern:cancelSchedule', sessionId),

  // ========================================================================
  // Voice Keyboard (OS-level key events for voice bindings)
  // ========================================================================

  /**
   * Tap a single key (voice binding tap mode)
   */
  keyboardKeyTap: (key: string) => ipcRenderer.invoke('keyboard:keyTap', key),

  /**
   * Tap a key combo (voice binding tap mode with modifiers)
   */
  keyboardSendKeyCombo: (keys: string[]) => ipcRenderer.invoke('keyboard:sendKeyCombo', keys),

  /**
   * Hold keys down (for hold bindings)
   */
  keyboardComboDown: (keys: string[]) => ipcRenderer.invoke('keyboard:comboDown', keys),

  /**
   * Release held keys
   */
  keyboardComboUp: (keys: string[]) => ipcRenderer.invoke('keyboard:comboUp', keys),

  // ========================================================================
  // System
  // ========================================================================

  systemOpenLogsFolder: () => ipcRenderer.invoke('system:openLogsFolder'),
  systemOpenHelp: () => ipcRenderer.invoke('help:open'),
  systemRunInExternalShell: (command: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('system:runInExternalShell', command),
  systemOpenExternalUrl: (url: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('system:openExternalUrl', url),

  // ========================================================================
  // Update
  // ========================================================================

  /**
   * Launch-time release check. Never rejects — a dead network answers
   * `{ update: null }` and the renderer stays silent.
   */
  updateCheck: (): Promise<{
    packaged: boolean;
    current: string;
    update: {
      version: string;
      releaseUrl: string;
      installerUrl: string;
      installerSize?: number;
    } | null;
    /** Why no check ran; absent when GitHub answered. */
    unavailable?: string;
  }> => ipcRenderer.invoke('update:check'),

  /**
   * Every installable GitHub release for the Settings version picker, newest
   * first: stable releases with a Windows installer only, current version flagged.
   * Never rejects — a dead network or rate limit answers with `error` beside
   * whatever cached list is still known. `force` skips the short cache.
   */
  updateListReleases: (options?: { force?: boolean }): Promise<ReleaseListResult> =>
    ipcRenderer.invoke('update:listReleases', options),

  /**
   * Install a published release by VERSION (`'4.14.5'`): main finds it in its
   * own release list, downloads that release's installer, silent-installs, and
   * restarts Helm. Never takes a URL. Admin only; refused in dev builds.
   * Progress arrives via onUpdateProgress; the app quits about a second after
   * this resolves.
   */
  updateInstall: (version: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('update:install', version),

  /** 'auto' checks at launch; 'manual' only via Settings → Updates → Check now. */
  updateGetMode: (): Promise<'auto' | 'manual'> => ipcRenderer.invoke('update:getMode'),

  updateSetMode: (mode: 'auto' | 'manual'): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('update:setMode', mode),

  /** Get app version from package.json via Electron */
  appGetVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion'),
  appGetSandbox: (): Promise<SandboxPublicInfo> => ipcRenderer.invoke('app:getSandbox'),

  /** Notify the main process that the renderer has finished startup. */
  appStartupReady: (): Promise<void> => {
    ipcRenderer.send('app:startupReady');
    return Promise.resolve();
  },

  /** Confirm or cancel a main-process close request. */
  appConfirmClose: (confirmed: boolean): Promise<void> => {
    ipcRenderer.send('app:close-confirm-response', confirmed);
    return Promise.resolve();
  },

  /** Write text to a temp file for draft/plan apply — returns file path on success */
  writeTempContent: (content: string): Promise<{ success: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('temp:writeContent', content),

  /** Delete a temp file (best-effort cleanup after apply) */
  deleteTemp: (filePath: string): Promise<void> =>
    ipcRenderer.invoke('temp:deleteContent', filePath),

  // ========================================================================
  // Dialog
  // ========================================================================

  /** Open a native OS folder picker and return the selected path (or null if cancelled) */
  dialogOpenFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:openFolder'),

  // ─── Directory Plans ────────────────────────────────────

  /** Get all plan items for a directory */
  planList: (dirPath: string): Promise<PlanItem[]> =>
    ipcRenderer.invoke('plan:list', dirPath),

  /** Archived plans and sequences for a directory's project (read-only, newest first) */
  planArchiveList: (dirPath: string): Promise<ArchiveRow[]> =>
    ipcRenderer.invoke('plan:archive-list', dirPath),

  /** Create a new plan item */
  planCreate: (dirPath: string, title: string, description: string, type?: 'bug' | 'feature' | 'research') =>
    ipcRenderer.invoke('plan:create', dirPath, title, description, type),

  /** Update a plan item's title, description, and/or type */
  planUpdate: (id: string, updates: { title?: string; description?: string; type?: 'bug' | 'feature' | 'research'; size?: 'S' | 'M' | 'L' | 'XL' }) =>
    ipcRenderer.invoke('plan:update', id, updates),

  /** Archive a plan item */
  planDelete: (id: string) =>
    ipcRenderer.invoke('plan:delete', id),

  /** Archive all completed (done) plan items for a directory (P-2600) */
  planClearCompleted: (dirPath: string): Promise<number> =>
    ipcRenderer.invoke('plan:clearCompleted', dirPath),
  planCleanupCounts: (dirPath: string): Promise<{ donePlans: number; emptySequences: number }> =>
    ipcRenderer.invoke('plan:cleanup-counts', dirPath),
  planClearEmptySequences: (dirPath: string): Promise<number> =>
    ipcRenderer.invoke('plan:clear-empty-sequences', dirPath),

  /** Add a dependency edge (fromId must finish before toId can start) */
  planAddDep: (fromId: string, toId: string) =>
    ipcRenderer.invoke('plan:addDep', fromId, toId),

  /** Remove a dependency edge */
  planRemoveDep: (fromId: string, toId: string) =>
    ipcRenderer.invoke('plan:removeDep', fromId, toId),

  /** Apply a ready plan to coding state (ready → coding) */
  planApply: (id: string) =>
    ipcRenderer.invoke('plan:apply', id),

  /** Mark a coding or review plan as complete (coding/review → done) */
  planComplete: (id: string, completionNotes?: string) =>
    ipcRenderer.invoke('plan:complete', id, completionNotes),

  /** Reopen a done plan back to ready or planning */
  planReopen: (id: string) =>
    ipcRenderer.invoke('plan:reopen', id),

  /** Manually set a plan state and optional context */
  planSetState: (
    id: string,
    status: 'planning' | 'ready' | 'coding' | 'review' | 'blocked',
    stateInfo?: string,
  ) => ipcRenderer.invoke('plan:setState', id, status, stateInfo),

  /** Accept or reject a suggested plan through the main-process decision service. */
  planAcceptSuggestion: (id: string) => ipcRenderer.invoke('plan:acceptSuggestion', id),
  planRejectSuggestion: (id: string) => ipcRenderer.invoke('plan:rejectSuggestion', id),

  /** Get ready plans for a directory */
  planStartableForDir: (dirPath: string): Promise<PlanItem[]> =>
    ipcRenderer.invoke('plan:startableForDir', dirPath),

  /** Get plans claimed by a specific session */
  planDoingForSession: (sessionId: string): Promise<PlanItem[]> =>
    ipcRenderer.invoke('plan:doingForSession', sessionId),

  /** Get all active plans for a directory across sessions */
  planGetAllDoingForDir: (dirPath: string) =>
    ipcRenderer.invoke('plan:getAllDoingForDir', dirPath),

  /** Get all dependencies for a directory */
  planDeps: (dirPath: string) =>
    ipcRenderer.invoke('plan:deps', dirPath),

  /** Get a single plan item by ID */
  planGetItem: (id: string) =>
    ipcRenderer.invoke('plan:getItem', id),

  /** Get plan sequences for a directory */
  planSequenceList: (dirPath: string) =>
    ipcRenderer.invoke('plan:sequence-list', dirPath),

  /** Create a plan sequence */
  planSequenceCreate: (dirPath: string, title: string, missionStatement = '') =>
    ipcRenderer.invoke('plan:sequence-create', dirPath, title, missionStatement),

  /** Update a plan sequence */
  planSequenceUpdate: (
    id: string,
    updates: { title?: string; missionStatement?: string; order?: number },
  ) => ipcRenderer.invoke('plan:sequence-update', id, updates),

  /** Archive a plan sequence */
  planSequenceDelete: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:sequence-delete', id),

  /** Assign or unassign a plan from a sequence */
  planSequenceAssign: (planId: string, sequenceId: string | null) =>
    ipcRenderer.invoke('plan:sequence-assign', planId, sequenceId),

  /** Bulk-assign multiple plans to a sequence (or unassign with null) */
  planBulkAssignSequence: (planIds: string[], sequenceId: string | null) =>
    ipcRenderer.invoke('plan:bulkAssignSequence', planIds, sequenceId),

  /** Archive a sequence and all its member plan items */
  planSequenceDeleteWithPlans: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:sequence-delete-with-plans', id),

  /** List files attached to a plan */
  planAttachmentList: (planId: string) =>
    ipcRenderer.invoke('plan:attachment-list', planId),

  /** Check which plan IDs have any attachments */
  planAttachmentHasAny: (planIds: string[]): Promise<Record<string, boolean>> =>
    ipcRenderer.invoke('plan:attachment-has-any', planIds),

  /** Copy a local file into plan-owned attachment storage */
  planAttachmentAddFile: (planId: string, filePath: string) =>
    ipcRenderer.invoke('plan:attachment-add-file', planId, filePath),

  /** Delete a stored plan attachment */
  planAttachmentDelete: (planId: string, attachmentId: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:attachment-delete', planId, attachmentId),

  /** Copy an attachment to a temp file and open it with the OS default handler */
  planAttachmentOpen: (planId: string, attachmentId: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:attachment-open', planId, attachmentId),

  /** List files in the incoming plans folder */
  planIncomingList: (): Promise<string[]> =>
    ipcRenderer.invoke('plan:incoming-list'),

  /** Delete a file from the incoming plans folder */
  planIncomingDelete: (filename: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:incoming-delete', filename),

  /** Open an incoming plan file with the OS default handler */
  planIncomingOpen: (filename: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:incoming-open', filename),

  /** Export a single plan item as JSON string */
  planExportItem: (planId: string): Promise<string | null> =>
    ipcRenderer.invoke('plan:export-item', planId),

  /** Export an entire directory's plans as JSON string */
  planExportDirectory: (dirPath: string): Promise<string | null> =>
    ipcRenderer.invoke('plan:export-directory', dirPath),

  /** Open a plan as a read-only Markdown file via the OS default handler */
  planOpenExternal: (planId: string): Promise<{ success: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('plan:open-external', planId),

  // ========================================================================
  // Renderer-safe durable memories
  //
  // The optional trailing sessionId is the session the caller is rendering. Main
  // still enforces ownership; passing the id only pins the request to the
  // session the view actually asked about, so a session switch mid-flight cannot
  // resolve the answer against a different project.
  // ========================================================================

  memoryList: (sessionId?: string) => ipcRenderer.invoke('memory:list', sessionId),
  memoryGet: (memoryId: string, sessionId?: string) => ipcRenderer.invoke('memory:get', memoryId, sessionId),
  memorySearch: (query: string, options?: { regex?: boolean }, sessionId?: string) =>
    ipcRenderer.invoke('memory:search', query, options, sessionId),
  memoryGraph: (rootId: string, graphDepth?: number, sessionId?: string) =>
    ipcRenderer.invoke('memory:graph', rootId, graphDepth, sessionId),
  /** Whole owned forest — every memory and edge, including unlinked memories. */
  memoryGraphAll: (sessionId?: string) => ipcRenderer.invoke('memory:graph-all', sessionId),
  memoryExport: (format: 'markdown' | 'json', rootId?: string, graphDepth?: number, sessionId?: string) =>
    ipcRenderer.invoke('memory:export', format, rootId, graphDepth, sessionId),
  memoryReopen: (memoryId: string, sessionId?: string): Promise<void> => ipcRenderer.invoke('memory:reopen', memoryId, sessionId),
  memoryPutBack: (memoryId: string, sessionId?: string): Promise<void> => ipcRenderer.invoke('memory:put-back', memoryId, sessionId),
  memoryDelete: (memoryId: string, sessionId?: string): Promise<boolean> =>
    ipcRenderer.invoke('memory:delete', memoryId, sessionId),
  memoryAttachmentList: (memoryId: string, sessionId?: string) =>
    ipcRenderer.invoke('memory:attachment-list', memoryId, sessionId),
  memoryAttachmentOpen: (memoryId: string, attachmentId: string, sessionId?: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('memory:attachment-open', memoryId, attachmentId, sessionId),
  memoryAttachmentDelete: (memoryId: string, attachmentId: string, sessionId?: string): Promise<boolean> =>
    ipcRenderer.invoke('memory:attachment-delete', memoryId, attachmentId, sessionId),

  /** Read a local file and return its content as a string */
  planReadFile: (filePath: string): Promise<string | null> =>
    ipcRenderer.invoke('plan:read-file', filePath),

  /** Write content to a local file (creates parent directories) */
  planWriteFile: (filePath: string, content: string): Promise<boolean> =>
    ipcRenderer.invoke('plan:write-file', filePath, content),

  /** Open a detached planner window for a directory. */
  planPopOut: (dirPath: string): Promise<{ success: boolean; windowId?: number; reused?: boolean; error?: string }> =>
    ipcRenderer.invoke('plan:popOut', dirPath),

  // ───────────────────────────────────────────────────────────────────────────

  /** Open a file picker dialog and return the chosen path */
  dialogShowOpenFile: (filters?: { name: string; extensions: string[] }[]): Promise<string | null> =>
    ipcRenderer.invoke('dialog:showOpenFile', filters),

  /** Open a save dialog and return the chosen path */
  dialogShowSaveFile: (defaultFilename?: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null> =>
    ipcRenderer.invoke('dialog:showSaveFile', defaultFilename, filters),

  /** Subscribe to plan change events */
  onPlanChanged: (callback: (dirPath: string) => void) => {
    const listener = (_event: unknown, dirPath: string) => { callback(dirPath); };
    ipcRenderer.on('plan:changed', listener);
    return () => ipcRenderer.removeListener('plan:changed', listener);
  },

  /** Subscribe to brand-new plans (not edits). */
  onPlanCreated: (callback: (dirPath: string) => void) => {
    const listener = (_event: unknown, dirPath: string) => { callback(dirPath); };
    ipcRenderer.on('plan:created', listener);
    return () => ipcRenderer.removeListener('plan:created', listener);
  },

  /** Subscribe to successful incoming plan import notifications */
  onPlanIncomingImported: (callback: (event: { filename: string; title: string; dirPath: string }) => void) => {
    const listener = (_event: unknown, data: { filename: string; title: string; dirPath: string }) => { callback(data); };
    ipcRenderer.on('plan:incoming-imported', listener);
    return () => ipcRenderer.removeListener('plan:incoming-imported', listener);
  },

  /** Subscribe to incoming plan import error notifications */
  onPlanIncomingError: (callback: (event: { filename: string; error: string; filePath: string }) => void) => {
    const listener = (_event: unknown, data: { filename: string; error: string; filePath: string }) => { callback(data); };
    ipcRenderer.on('plan:incoming-error', listener);
    return () => ipcRenderer.removeListener('plan:incoming-error', listener);
  },

  /** Subscribe to incoming plan error cleared notifications (file fixed or removed) */
  onPlanIncomingErrorCleared: (callback: (event: { filename: string }) => void) => {
    const listener = (_event: unknown, data: { filename: string }) => { callback(data); };
    ipcRenderer.on('plan:incoming-error-cleared', listener);
    return () => ipcRenderer.removeListener('plan:incoming-error-cleared', listener);
  },

  /** Subscribe to project registry changes. */
  onProjectChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('project:changed', listener);
    return () => ipcRenderer.removeListener('project:changed', listener);
  },

  onPatternScheduleCreated: (callback: (event: { sessionId: string; scheduledAt: string; ruleIndex: number }) => void) => {
    const listener = (_e: unknown, event: { sessionId: string; scheduledAt: string; ruleIndex: number }) => { callback(event); };
    ipcRenderer.on('pattern:schedule-created', listener);
    return () => ipcRenderer.removeListener('pattern:schedule-created', listener);
  },

  onPatternScheduleFired: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_e: unknown, event: { sessionId: string }) => { callback(event); };
    ipcRenderer.on('pattern:schedule-fired', listener);
    return () => ipcRenderer.removeListener('pattern:schedule-fired', listener);
  },

  onPatternScheduleCancelled: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_e: unknown, event: { sessionId: string }) => { callback(event); };
    ipcRenderer.on('pattern:schedule-cancelled', listener);
    return () => ipcRenderer.removeListener('pattern:schedule-cancelled', listener);
  },

  // ========================================================================
  // Scheduled Tasks
  // ========================================================================

  /** Create a new scheduled task */
  scheduledTaskCreate: (params: {
    title: string;
    description?: string;
    planIds: string[];
    initialPrompt: string;
    cliType: string;
    cliParams?: string;
    scheduledTime: Date;
    scheduleKind?: 'once' | 'interval' | 'cron';
    intervalMs?: number;
    cronExpression?: string;
    endDate?: Date;
    dirPath: string;
    mode?: 'spawn' | 'direct';
    targetSessionId?: string;
  }) => ipcRenderer.invoke('scheduled_task:create', params),

  /** List all scheduled tasks */
  scheduledTaskList: () => ipcRenderer.invoke('scheduled_task:list'),

  /** Get a single scheduled task by ID */
  scheduledTaskGet: (id: string) => ipcRenderer.invoke('scheduled_task:get', id),

  /** Update a pending scheduled task */
  scheduledTaskUpdate: (id: string, updates: {
    title?: string;
    description?: string;
    planIds?: string[];
    initialPrompt?: string;
    cliType?: string;
    cliParams?: string;
    scheduledTime?: Date;
    scheduleKind?: 'none' | 'once' | 'interval' | 'cron';
    intervalMs?: number;
    cronExpression?: string;
    endDate?: Date;
    dirPath?: string;
    mode?: 'spawn' | 'direct';
    targetSessionId?: string;
    enabled?: boolean;
  }) => ipcRenderer.invoke('scheduled_task:update', id, updates),

  /** Cancel a pending scheduled task */
  scheduledTaskCancel: (id: string) => ipcRenderer.invoke('scheduled_task:cancel', id),

  /** Delete a scheduled task */
  scheduledTaskDelete: (id: string) => ipcRenderer.invoke('scheduled_task:delete', id),

  /** List all scheduled task history entries (newest run first) */
  scheduledTaskListHistory: (): Promise<ScheduledTaskHistoryEntry[]> => ipcRenderer.invoke('scheduled_task:listHistory'),

  /** Remove all scheduled task history entries */
  scheduledTaskClearHistory: (): Promise<void> => ipcRenderer.invoke('scheduled_task:clearHistory'),

  /** Subscribe to scheduled task change events */
  onScheduledTaskChanged: (callback: (task: { id: string; title: string; status: string }) => void) => {
    const listener = (_e: unknown, task: { id: string; title: string; status: string }) => { callback(task); };
    ipcRenderer.on('scheduled-task:changed', listener);
    return () => ipcRenderer.removeListener('scheduled-task:changed', listener);
  },

  /** MQTT triggers: broker (password write-only) and rules */
  mqttGet: (): Promise<MqttSnapshot> => ipcRenderer.invoke('mqtt:get'),
  mqttSetBroker: (update: Partial<MqttBrokerConfig>): Promise<MqttSnapshot> => ipcRenderer.invoke('mqtt:setBroker', update),
  mqttCreateRule: (params: CreateMqttRuleParams): Promise<MqttRule> => ipcRenderer.invoke('mqtt:createRule', params),
  mqttUpdateRule: (id: string, update: UpdateMqttRuleParams): Promise<MqttRule> => ipcRenderer.invoke('mqtt:updateRule', id, update),
  mqttDeleteRule: (id: string): Promise<boolean> => ipcRenderer.invoke('mqtt:deleteRule', id),
  mqttDiscover: (options: { filter?: string; durationMs?: number }): Promise<MqttTopicInfo[]> => ipcRenderer.invoke('mqtt:discover', options),
  onMqttChanged: (callback: (snapshot: MqttSnapshot) => void) => {
    const listener = (_e: unknown, snapshot: MqttSnapshot) => { callback(snapshot); };
    ipcRenderer.on('mqtt:changed', listener);
    return () => ipcRenderer.removeListener('mqtt:changed', listener);
  },

  /** Software Factory: the tree (factory -> members), roles, factory CRUD, attaching an ad hoc session */
  factoryStatus: (): Promise<FactoryStatus> => ipcRenderer.invoke('factory:status'),
  factoryRoles: (): Promise<RoleDefinition[]> => ipcRenderer.invoke('factory:roles'),
  /** Per CLI type id and restricted role id: how much of the role that CLI can enforce (full | partial | none) and why. */
  factoryEnforcement: (): Promise<RoleEnforcementTable> => ipcRenderer.invoke('factory:enforcement'),
  /** New session with a role (or a new factory's manager, with factoryId): the same spawn as session_create. roleWarning is set when the tool enforces the role only partly or not at all. */
  createSessionWithRole: (params: RoleSessionParams): Promise<{ id: string; roleWarning?: string }> =>
    ipcRenderer.invoke('session:create-with-role', params),
  /** Create or patch a role (the Roles page); adhoc is refused. */
  factoryRoleSet: (input: Partial<RoleDefinition> & { id: string }): Promise<RoleDefinition> => ipcRenderer.invoke('factory:role-set', input),
  /** Delete a custom role; built-ins are refused. */
  factoryRoleDelete: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('factory:role-delete', id),
  /** Sessions per role id, for the in-use warning before a delete. */
  factoryRoleUsage: (): Promise<RoleUsage> => ipcRenderer.invoke('factory:role-usage'),
  /** Subscription accounts with their latest reading and the factory cap verdict (Tools → Account card). */
  factoryAccounts: (): Promise<QuotaAccountView[]> => ipcRenderer.invoke('factory:accounts'),
  factoryCreate: (params: CreateFactoryParams): Promise<Factory> => ipcRenderer.invoke('factory:create', params),
  /** The checkout's current branch (the New factory target default); null outside a repo or on a detached HEAD. */
  factoryCurrentBranch: (dirPath: string): Promise<string | null> => ipcRenderer.invoke('factory:current-branch', dirPath),
  /** The checkout's local branches (the New factory target dropdown); [] outside a repo. */
  factoryBranches: (dirPath: string): Promise<string[]> => ipcRenderer.invoke('factory:branches', dirPath),
  factoryRepos: (folders: string[]): Promise<string[]> => ipcRenderer.invoke('factory:repos', folders),
  /** Whether the checkout has a git remote (the New factory push default); false outside a repo. */
  factoryHasRemote: (dirPath: string): Promise<boolean> => ipcRenderer.invoke('factory:has-remote', dirPath),
  factoryUpdate: (id: string, update: UpdateFactoryParams): Promise<Factory> => ipcRenderer.invoke('factory:update', id, update),
  /** Close a factory: refused with the failing checks unless factoryCloseCheck passes; closes its manager, deletes the record. */
  factoryDelete: (id: string): Promise<{ ok: true; closedSessionIds: string[] }> => ipcRenderer.invoke('factory:delete', id),
  /** Force close, no checks: closes every member, in-progress plans back to coding; discardWork drops worktrees and branches, else they are reused. */
  factoryForceClose: (id: string, discardWork: boolean): Promise<{ ok: true; closedSessionIds: string[]; resetPlans: string[]; leftBehind: string[] }> =>
    ipcRenderer.invoke('factory:force-close', id, discardWork),
  /** The close checklist (read-only); pass sequenceId to judge one sequence. */
  factoryCloseCheck: (id: string, sequenceId?: string): Promise<CloseReadiness> => ipcRenderer.invoke('factory:close-check', id, sequenceId),
  factoryCreateBranch: (dirPath: string, name: string): Promise<string> => ipcRenderer.invoke('factory:create-branch', dirPath, name),
  factoryAddSequence: (id: string, sequenceId: string): Promise<{ ok: true; factoryId: string; sequenceId: string; added: boolean }> =>
    ipcRenderer.invoke('factory:add-sequence', id, sequenceId),
  /** What removing a sequence stops, for the question on its band's X. */
  factoryRemoveSequenceQuestion: (id: string, sequenceId: string): Promise<SequenceRemovalQuestion> => ipcRenderer.invoke('factory:remove-sequence-question', id, sequenceId),
  /** Remove a sequence, busy or not. `told` is what the question named; anything else found now returns the question again. */
  factoryRemoveSequence: (id: string, sequenceId: string, told: SequenceRemovalTold): Promise<SequenceRemovalResult> =>
    ipcRenderer.invoke('factory:remove-sequence', id, sequenceId, told),
  factorySetPaused: (factoryId: string, paused: boolean): Promise<Factory> => ipcRenderer.invoke('factory:set-paused', factoryId, paused),
  factoryAttach: (sessionId: string, factoryId: string): Promise<{ ok: true; sessionId: string; factoryId: string }> => ipcRenderer.invoke('factory:attach', sessionId, factoryId),
  onFactoryChanged: (callback: (status: FactoryStatus) => void) => {
    const listener = (_e: unknown, status: FactoryStatus) => { callback(status); };
    ipcRenderer.on('factory:changed', listener);
    return () => ipcRenderer.removeListener('factory:changed', listener);
  },

  /** Subscribe to scheduled task history change events */
  onScheduledTaskHistoryChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('scheduled-task-history:changed', listener);
    return () => ipcRenderer.removeListener('scheduled-task-history:changed', listener);
  },

  // ========================================================================
  // Recycle Bin (closed recoverable sessions)
  // ========================================================================

  /** List recoverable closed sessions (newest close first) */
  recycleBinList: (): Promise<RecycleBinEntry[]> => ipcRenderer.invoke('recycleBin:list'),

  /** Restore an entry on its owning profile runtime; failed spawns leave it recoverable. */
  recycleBinRestore: (id: string): Promise<RecycleBinRestoreResult> => ipcRenderer.invoke('recycleBin:restore', id),

  /** Forget (permanently delete) a single entry */
  recycleBinForget: (id: string): Promise<RecycleBinActionResult> => ipcRenderer.invoke('recycleBin:forget', id),

  /** Empty the bin */
  recycleBinEmpty: (): Promise<RecycleBinActionResult> => ipcRenderer.invoke('recycleBin:empty'),

  /** Measure the session temp folders: all of them, and the bin's part. Null when that failed. */
  recycleBinTempUsage: (): Promise<SessionTempUsage | null> => ipcRenderer.invoke('recycleBin:tempUsage'),

  /** Subscribe to recycle-bin change events */
  onRecycleBinChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('recycle-bin:changed', listener);
    return () => ipcRenderer.removeListener('recycle-bin:changed', listener);
  },

  // ========================================================================
  // Artifacts (versioned renderable session outputs; AI-authored via MCP)
  // ========================================================================

  /** List a session's artifacts (newest-updated first) */
  artifactList: (sessionId: string): Promise<Artifact[]> => ipcRenderer.invoke('artifact:list', sessionId),

  /** Version-agnostic artifact count per session (for session-card badges) */
  artifactCounts: (): Promise<Record<string, number>> => ipcRenderer.invoke('artifact:counts'),

  /** Get a single artifact by id (or null if unknown) */
  artifactGet: (artifactId: string): Promise<Artifact | null> => ipcRenderer.invoke('artifact:get', artifactId),

  /** Stage a built HTML artifact document for helm-artifact://; returns its nonce */
  artifactPrepareRender: (html: string): Promise<string> => ipcRenderer.invoke('artifact:prepareRender', html),

  /** Delete a single artifact by id */
  artifactDelete: (artifactId: string): Promise<boolean> => ipcRenderer.invoke('artifact:delete', artifactId),

  /** Delete every artifact owned by a session */
  artifactDeleteAll: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('artifact:deleteAll', sessionId),

  /** Bring an artifact forward in the viewer without mutating it */
  artifactReveal: (artifactId: string): Promise<boolean> => ipcRenderer.invoke('artifact:reveal', artifactId),

  /** Export an artifact's latest version to a user-chosen file; returns the path or null */
  artifactExport: (artifactId: string): Promise<string | null> => ipcRenderer.invoke('artifact:export', artifactId),

  /** Open one artifact version in the OS default app via a read-only temp copy */
  artifactOpenExternal: (artifactId: string, version?: number): Promise<{ success: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('artifact:openExternal', artifactId, version),

  /** Create a manual text/markdown artifact */
  artifactCreateText: (sessionId: string, title: string, content: string, kind?: 'markdown' | 'html', intent?: ArtifactIntent): Promise<Artifact> =>
    ipcRenderer.invoke('artifact:createText', sessionId, title, content, kind, intent),

  /** Create a manual artifact from a base64-encoded file */
  artifactCreateWithFile: (sessionId: string, input: {
    filename: string;
    contentBase64: string;
    contentType?: string;
    intent?: ArtifactIntent;
  }): Promise<{ artifact: Artifact; attachment: { id: string } }> =>
    ipcRenderer.invoke('artifact:createWithFile', sessionId, input),

  /** Open a native file picker and read the selected file; returns base64 content or null */
  artifactPickAndReadFile: (): Promise<{
    filename: string;
    contentBase64: string;
    contentType?: string;
  } | null> => ipcRenderer.invoke('artifact:pickAndReadFile'),

  /** Rename an artifact */
  artifactRename: (artifactId: string, newTitle: string): Promise<boolean> =>
    ipcRenderer.invoke('artifact:rename', artifactId, newTitle),

  /** Save an edited artifact body as a new version. Null when refused/unknown. */
  artifactUpdate: (artifactId: string, content: string): Promise<Artifact | null> =>
    ipcRenderer.invoke('artifact:update', artifactId, content),

  /** Autosave the in-progress edit of an artifact (not a version) */
  artifactSetDraft: (artifactId: string, content: string): Promise<boolean> =>
    ipcRenderer.invoke('artifact:setDraft', artifactId, content),

  /** Discard the in-progress edit of an artifact */
  artifactDiscardDraft: (artifactId: string): Promise<boolean> =>
    ipcRenderer.invoke('artifact:discardDraft', artifactId),

  /** Change an artifact's context intent without adding a content version. */
  artifactSetIntent: (artifactId: string, intent: ArtifactIntent): Promise<boolean> =>
    ipcRenderer.invoke('artifact:setIntent', artifactId, intent),

  /** Open an attachment file in the system's default app */
  artifactOpenAttachment: (artifactId: string, attachmentId: string): Promise<boolean> =>
    ipcRenderer.invoke('artifact:openAttachment', artifactId, attachmentId),

  /** Save an attachment to a location chosen by the user. */
  artifactSaveAttachment: (artifactId: string, attachmentId: string): Promise<string | null> =>
    ipcRenderer.invoke('artifact:saveAttachment', artifactId, attachmentId),

  /** List an artifact's attachments (metadata only, no bytes) */
  artifactAttachmentList: (artifactId: string): Promise<ArtifactAttachment[]> =>
    ipcRenderer.invoke('artifact:attachmentList', artifactId),

  /** Attach a base64-encoded file to an existing artifact */
  artifactAttachmentAdd: (artifactId: string, input: {
    filename: string;
    contentBase64: string;
    contentType?: string;
  }): Promise<ArtifactAttachment> =>
    ipcRenderer.invoke('artifact:attachmentAdd', artifactId, input),

  /** Upload a pasted file under the target session's Chat files artifact. */
  artifactChatAttachmentUpload: (sessionId: string, input: {
    filename: string;
    contentBase64: string;
    contentType?: string;
  }): Promise<ChatUploadedAttachment> =>
    ipcRenderer.invoke('artifact:chatAttachmentUpload', sessionId, input),

  /** Delete one attachment from an artifact */
  artifactAttachmentDelete: (artifactId: string, attachmentId: string): Promise<boolean> =>
    ipcRenderer.invoke('artifact:attachmentDelete', artifactId, attachmentId),

  /** Subscribe to artifact mutation events for a session */
  onArtifactChanged: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { sessionId: string }) => { callback(data); };
    ipcRenderer.on('artifact:changed', listener);
    return () => ipcRenderer.removeListener('artifact:changed', listener);
  },

  /** Subscribe to brand-new artifacts (not new versions). */
  onArtifactCreated: (callback: (event: { sessionId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { sessionId: string }) => { callback(data); };
    ipcRenderer.on('artifact:created', listener);
    return () => ipcRenderer.removeListener('artifact:created', listener);
  },

  /** Subscribe to durable-memory invalidation for the owning session. */
  onMemoryChanged: (callback: (event: { type?: string; sessionId?: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { type?: string; sessionId?: string }) => { callback(data); };
    ipcRenderer.on('memory:changed', listener);
    return () => ipcRenderer.removeListener('memory:changed', listener);
  },

  /** Subscribe to draft changes; the event carries the whole new pad. */
  onDraftChanged: (callback: (draft: Draft) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: Draft) => { callback(data); };
    ipcRenderer.on('draft:changed', listener);
    return () => ipcRenderer.removeListener('draft:changed', listener);
  },

  /** Subscribe to User Tasks board changes (desktop, phone, or any AI). */
  onUserTasksChanged: (callback: (change: UserTasksChanged) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: UserTasksChanged) => { callback(change); };
    ipcRenderer.on('userTasks:changed', listener);
    return () => ipcRenderer.removeListener('userTasks:changed', listener);
  },

  /** Subscribe to live todo list changes from session_todo_* MCP calls. */
  onTodosChanged: (callback: (change: SessionTodosChanged) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: SessionTodosChanged) => { callback(change); };
    ipcRenderer.on('todos:changed', listener);
    return () => ipcRenderer.removeListener('todos:changed', listener);
  },

  /** Subscribe to artifact reveal (bring-forward) events */
  onArtifactReveal: (callback: (event: { sessionId: string; artifactId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { sessionId: string; artifactId: string }) => { callback(data); };
    ipcRenderer.on('artifact:reveal', listener);
    return () => ipcRenderer.removeListener('artifact:reveal', listener);
  },

  // ========================================================================
  // Runtime Session Groups
  // ========================================================================

  /** List all runtime groups in display order */
  runtimeGroupList: (): Promise<RuntimeGroup[]> => ipcRenderer.invoke('runtimeGroup:list'),

  /** Create a new empty runtime group */
  runtimeGroupCreate: (name: string): Promise<RuntimeGroup | null> =>
    ipcRenderer.invoke('runtimeGroup:create', name),

  /** Rename a runtime group */
  runtimeGroupRename: (id: string, name: string): Promise<RuntimeGroup | null> =>
    ipcRenderer.invoke('runtimeGroup:rename', id, name),

  /** Set a runtime group's colour (one of RUNTIME_GROUP_COLORS) */
  runtimeGroupSetColor: (id: string, color: string): Promise<RuntimeGroup | null> =>
    ipcRenderer.invoke('runtimeGroup:setColor', id, color),

  /** Set a runtime group's collapsed state */
  runtimeGroupSetCollapsed: (id: string, collapsed: boolean): Promise<boolean> =>
    ipcRenderer.invoke('runtimeGroup:setCollapsed', id, collapsed),

  /** Add a session to a group (exclusive membership) */
  runtimeGroupAddSession: (groupId: string, sessionId: string): Promise<RuntimeGroup | null> =>
    ipcRenderer.invoke('runtimeGroup:addSession', groupId, sessionId),

  /** Remove a session from every group */
  runtimeGroupRemoveSession: (sessionId: string): Promise<boolean> =>
    ipcRenderer.invoke('runtimeGroup:removeSession', sessionId),

  /** Delete a runtime group entirely */
  runtimeGroupCloseGroup: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('runtimeGroup:closeGroup', id),

  /** Re-attach a restored session to its original runtime group (recreates if needed) */
  runtimeGroupReattach: (
    entry: { runtimeGroupId?: string; runtimeGroupName?: string },
    sessionId: string,
  ): Promise<boolean> => ipcRenderer.invoke('runtimeGroup:reattach', entry, sessionId),

  /** Subscribe to runtime-group change events */
  onRuntimeGroupChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('runtime-group:changed', listener);
    return () => ipcRenderer.removeListener('runtime-group:changed', listener);
  },

  /** Subscribe to main-process requests to confirm closing the app window. */
  onAppCloseRequest: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('app:close-request', listener);
    return () => ipcRenderer.removeListener('app:close-request', listener);
  },

  // ========================================================================
  // Peers — SAS pairing (discovery + pairing lifecycle). UI in P-0650.
  // The 6-digit SAS is surfaced ONLY for the user to compare on both screens.
  // ========================================================================

  /** LAN peers currently discovered via mDNS (presence only — no access) */
  peerListDiscovered: (): Promise<Array<{ machineId: string; alias: string; address: string }>> =>
    ipcRenderer.invoke('peer:listDiscovered'),

  /** Start a SAS pairing session with a discovered peer (by machineId) */
  peerStartPairing: (machineId: string): Promise<{ ok: boolean; sessionId?: string; reason?: string }> =>
    ipcRenderer.invoke('peer:startPairing', machineId),

  /** Start a SAS pairing session with a typed-in host:port (no mDNS needed) */
  peerStartPairingByAddress: (address: string): Promise<{ ok: boolean; sessionId?: string; reason?: string }> =>
    ipcRenderer.invoke('peer:startPairingByAddress', address),

  /** The user's ONE accept/reject decision (did the two codes match?) */
  peerConfirmPairing: (sessionId: string, accepted: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('peer:confirmPairing', sessionId, accepted),

  /** Cancel the active pairing session */
  peerCancelPairing: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('peer:cancelPairing'),

  /** Whether cross-machine fleet is wired at all (tab renders a hint when off). */
  peerFleetEnabled: (): Promise<boolean> => ipcRenderer.invoke('peer:fleetEnabled'),

  /** Configured peers with live online status + enable flag. Empty when fleet is off. */
  peerList: (): Promise<Array<{
    id: string;
    machineId?: string;
    alias: string;
    address: string;
    direction: 'inbound' | 'outbound' | 'bidirectional';
    inbound: boolean;
    peerAllowsMe?: boolean;
    enabled: boolean;
    online: boolean;
  }>> => ipcRenderer.invoke('peer:list'),

  /** Set whether a peer may call this machine. Persists + re-authorizes + reports to the peer. */
  peerSetInbound: (peerId: string, inbound: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('peer:setInbound', peerId, inbound),

  /** Toggle whether a peer is dialled by the fleet transport. */
  peerSetEnabled: (peerId: string, enabled: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('peer:setEnabled', peerId, enabled),

  /** Remove a peer entirely — config + secret + pinned cert. */
  peerUnpair: (peerId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('peer:unpair', peerId),

  /** Remote: the sessions running on a peer (its session_list, via Fleet). */
  peerSessions: (peerId: string): Promise<Array<{ id: string; name: string; cliType: string; state?: string; activityLevel?: 'active' | 'inactive' | 'idle' }>> =>
    ipcRenderer.invoke('peer:sessions', peerId),

  /** Remote: open a peer's session here as a local row you can drive directly. */
  peerAttach: (peerId: string, sessionId: string): Promise<{ ok: boolean; sessionId?: string; error?: string }> =>
    ipcRenderer.invoke('peer:attach', peerId, sessionId),

  /** Remote spawn: a peer's spawnable directories (its directory_list). */
  peerDirs: (peerId: string): Promise<Array<{ name: string; path: string; projectId?: string; projectName?: string }>> =>
    ipcRenderer.invoke('peer:dirs', peerId),

  /** Remote spawn: list the peer's own CLI type ids and display names. */
  peerCliTypes: (peerId: string): Promise<Array<{ id: string; name: string; kind?: 'cli' | 'api' | 'comfyui' }>> =>
    ipcRenderer.invoke('peer:cliTypes', peerId),

  /** Remote spawn: start `cliType` in `dirPath` on the peer and open it here. */
  peerSpawn: (peerId: string, cliType: string, dirPath: string): Promise<{ ok: boolean; sessionId?: string; error?: string }> =>
    ipcRenderer.invoke('peer:spawn', peerId, cliType, dirPath),

  /** Recent proxied-call audit entries (last 7 days, newest first). */
  peerGetAudit: (): Promise<Array<{
    id: string;
    peerId: string;
    method: string;
    argSummary: string;
    outcome: 'ok' | 'denied' | 'rate-limited' | 'error';
    ranAt: number;
    error?: string;
  }>> => ipcRenderer.invoke('peer:getAudit'),

  /** Subscribe to a peer appearing on the LAN */
  onPeerDiscovered: (callback: (peer: { machineId: string; alias: string; address: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:discovered', listener);
    return () => ipcRenderer.removeListener('peer:discovered', listener);
  },

  /** Subscribe to a peer leaving the LAN */
  onPeerLost: (callback: (data: { machineId: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:lost', listener);
    return () => ipcRenderer.removeListener('peer:lost', listener);
  },

  /** Subscribe to a peer initiating a pairing WITH US (we are the responder) */
  onPeerIncoming: (callback: (data: { sessionId: string; machineId: string; alias: string; address: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:incoming', listener);
    return () => ipcRenderer.removeListener('peer:incoming', listener);
  },

  /** Subscribe to the SAS becoming available for the active session */
  onPeerSas: (callback: (data: { sessionId: string; sas: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:sas', listener);
    return () => ipcRenderer.removeListener('peer:sas', listener);
  },

  /** Subscribe to a completed pairing */
  onPeerPaired: (callback: (data: { sessionId: string; peerId: string; machineId: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:paired', listener);
    return () => ipcRenderer.removeListener('peer:paired', listener);
  },

  /** Subscribe to a failed/aborted pairing */
  onPeerFailed: (callback: (data: { sessionId: string; reason: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:failed', listener);
    return () => ipcRenderer.removeListener('peer:failed', listener);
  },

  /** Subscribe to the configured-peer registry changing (add/remove/allow/enable). */
  onPeerConfigChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('peer-config:changed', listener);
    return () => ipcRenderer.removeListener('peer-config:changed', listener);
  },

  /** Subscribe to a peer link coming online / going offline. */
  onPeerLinkStatus: (callback: (data: { peerId: string; online: boolean }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer-link:status', listener);
    return () => ipcRenderer.removeListener('peer-link:status', listener);
  },

  /** Subscribe to a peer's pushed session snapshot over the existing Fleet link. */
  onPeerSessionsChanged: (callback: (data: { peerId: string; sessions: Array<{ id: string; name: string; cliType: string; state?: string; activityLevel?: 'active' | 'inactive' | 'idle' }> }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('peer:sessions-changed', listener);
    return () => ipcRenderer.removeListener('peer:sessions-changed', listener);
  },

  /** Subscribe to the audit log changing. */
  onPeerAuditChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('peer-audit:changed', listener);
    return () => ipcRenderer.removeListener('peer-audit:changed', listener);
  },

  // ---- mobile (paired phones over BLE) --------------------------------------

  profileList: (): Promise<Array<{
    id: string; name: string; isAdmin: boolean; hasPin: boolean; isActive?: boolean;
    sessionCount?: number; recoverableSessionCount?: number; deviceCount?: number; canDelete?: boolean;
  }>> => ipcRenderer.invoke('profile:list'),

  profileActive: (): Promise<{
    id: string; name: string; isAdmin: boolean; hasPin: boolean; isActive: boolean;
    sessionCount: number; recoverableSessionCount: number; deviceCount: number; canDelete: boolean;
  }> => ipcRenderer.invoke('profile:active'),

  profileCreate: (name: string): Promise<{ id: string; name: string; isAdmin: boolean; hasPin: boolean }> =>
    ipcRenderer.invoke('profile:create', name),

  profileRename: (id: string, name: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('profile:rename', id, name),

  profileSetPin: (id: string, pin: string | null): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('profile:setPin', id, pin),

  profileSwitch: (id: string, pin?: string): Promise<{
    ok: boolean; error?: string; pinRequired?: boolean; retryAfterMs?: number;
  }> => ipcRenderer.invoke('profile:switch', id, pin),

  profileDelete: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('profile:delete', id),

  profileBindDevice: (deviceId: string, profileId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('profile:bindDevice', deviceId, profileId),

  profileOnChanged: (callback: (profile: { id: string; name: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, profile: { id: string; name: string }) => callback(profile);
    ipcRenderer.on('profile:changed', listener);
    return () => ipcRenderer.removeListener('profile:changed', listener);
  },

  profileOnRegistryChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('profile:registryChanged', listener);
    return () => ipcRenderer.removeListener('profile:registryChanged', listener);
  },

  /** Paired phones with live online status + enable flag. Never carries a PSK. */
  mobileList: (): Promise<Array<{
    id: string;
    userProfileId: string;
    machineId: string;
    name: string;
    allow: string[];
    enabled: boolean;
    online: boolean;
    createdAt: number;
    lastSeenAt?: number;
  }>> => ipcRenderer.invoke('mobile:list'),

  /** Arm pairing mode — the user has put the phone into advertising mode. */
  mobileStartPairing: (): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('mobile:startPairing'),

  /** The user's ONE accept/reject decision (did the two codes match?). */
  mobileConfirmPairing: (accepted: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('mobile:confirmPairing', accepted),

  /** Abandon the active pairing flow. */
  mobileCancelPairing: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('mobile:cancelPairing'),

  /** The current pairing state, for a dialog opened mid-flow. */
  mobilePairingState: (): Promise<{
    status: 'idle' | 'scanning' | 'awaiting-sas' | 'paired' | 'failed';
    sas?: string;
    confirmed?: boolean;
    deviceName?: string;
    reason?: string;
  }> => ipcRenderer.invoke('mobile:pairingState'),

  /** Replace a device's tool-name allow-list (glob patterns). */
  mobileSetAllowList: (deviceId: string, allow: string[]): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('mobile:setAllowList', deviceId, allow),

  /** Toggle whether a device may connect. Off drops the live link immediately. */
  mobileSetEnabled: (deviceId: string, enabled: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('mobile:setEnabled', deviceId, enabled),

  /** Revoke a device: removes the record + PSK and drops the live link. */
  mobileRevoke: (deviceId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('mobile:revoke', deviceId),

  /**
   * The LAN transport's settings and where a phone can reach it (P-0752).
   * `addresses` is what the user copies onto the phone; there is no host input
   * because the bind is a wildcard and the phone holds the address.
   */
  mobileLanConfig: (): Promise<{
    enabled: boolean;
    port: number;
    listening: boolean;
    addresses: string[];
    pairingAddresses: string[];
  }> => ipcRenderer.invoke('mobile:lanConfig'),

  /** Persists AND hot-applies — no restart, same as the fleet panel. */
  mobileSetLanConfig: (config: { enabled: boolean; port: number }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('mobile:setLanConfig', config),

  /**
   * Where the phone downloads the app: a GitHub release asset for the version
   * of Helm that is running, never `latest`. Never rejects — an unusable
   * version answers `{ ok: false, reason }`.
   */
  mobileApkRelease: (): Promise<
    | {
        ok: true;
        version: string;
        tag: string;
        assetName: string;
        url: string;
        qrPayload: string;
        availability: 'available' | 'missing' | 'unknown';
        note: string;
      }
    | { ok: false; reason: string }
  > => ipcRenderer.invoke('mobile:apkRelease'),

  /** Subscribe to the paired-device registry changing. */
  onMobileDevicesChanged: (callback: () => void) => {
    const listener = () => { callback(); };
    ipcRenderer.on('mobile-devices:changed', listener);
    return () => ipcRenderer.removeListener('mobile-devices:changed', listener);
  },

  /** Subscribe to the pairing flow advancing (scanning → SAS → paired/failed). */
  onMobilePairingState: (callback: (data: {
    status: 'idle' | 'scanning' | 'awaiting-sas' | 'paired' | 'failed';
    sas?: string;
    confirmed?: boolean;
    deviceName?: string;
    reason?: string;
  }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('mobile-pairing:state', listener);
    return () => ipcRenderer.removeListener('mobile-pairing:state', listener);
  },

  /** Subscribe to self-update download/install progress. */
  onUpdateProgress: (callback: (data: {
    stage: 'downloading' | 'restarting' | 'failed';
    percent: number;
    receivedBytes?: number;
    totalBytes?: number;
    error?: string;
  }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: any) => { callback(data); };
    ipcRenderer.on('update:progress', listener);
    return () => ipcRenderer.removeListener('update:progress', listener);
  },


  // ---- voice (desktop hold-to-talk to the Helm operator) ---------------------

  /** Read the shared local speech tool paths. */
  voiceGetConfig: (): Promise<VoiceConfig> =>
    ipcRenderer.invoke('voice:getConfig'),

  /** Update shared local speech tool paths. */
  voiceSetConfig: (updates: Partial<VoiceConfig>): Promise<{ ok: boolean; config?: VoiceConfig; error?: string }> =>
    ipcRenderer.invoke('voice:setConfig', updates),

  /** Recorded clip → text via the shared OpenWhispr setup. */
  voiceTranscribe: (audio: Uint8Array, mimeType: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> =>
    ipcRenderer.invoke('voice:transcribe', audio, mimeType),

  /** Text → OGG/Opus bytes via the shared Piper setup. */
  voiceSpeak: (text: string): Promise<{ ok: true; audio: Uint8Array; mimeType: string } | { ok: false; error: string }> =>
    ipcRenderer.invoke('voice:speak', text),

  /** Deliver the user's spoken words to the Helm operator. */
  voiceAsk: (text: string): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke('voice:ask', text),

  /** The operator's newest persisted chat_send, or null. */
  voiceLastOperatorReply: (): Promise<string | null> =>
    ipcRenderer.invoke('voice:lastOperatorReply'),

  /** Each operator chat_send, once. Returns an unsubscribe. */
  onVoiceOperatorReply: (callback: (reply: { sessionId: string; text: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, reply: { sessionId: string; text: string }) => { callback(reply); };
    ipcRenderer.on('voice:operatorReply', listener);
    return () => ipcRenderer.removeListener('voice:operatorReply', listener);
  },

  // ---- desktop Chat tab -----------------------------------------------------

  /** One session's journaled conversation, oldest first. */
  chatHistory: (sessionId: string): Promise<ChatJournalEntry[]> =>
    ipcRenderer.invoke('chat:history', sessionId),

  /** Send a desktop Chat turn; successful delivery is mirrored to chat surfaces. */
  chatSend: (input: { sessionId: string; text: string; filePath?: string; originId?: string }): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke('chat:send', input),

  /** Who a notice to all root sessions would reach right now (docs/broadcast.md). */
  broadcastPreview: (): Promise<BroadcastPreviewReply> => ipcRenderer.invoke('broadcast:preview'),

  /** Send it. Reuse the requestId on a retry: it never sends twice and reports the current state. */
  broadcastSend: (input: { requestId: string; text: string }): Promise<BroadcastSendReply> =>
    ipcRenderer.invoke('broadcast:send', input),

  /** The user's conversation with a plan, newest page first (docs/plan-chat.md). */
  planChatRead: (input: PlanChatReadInput): Promise<PlanChatReadReply> => ipcRenderer.invoke('planChat:read', input),

  /** The plan's notes: the pool in order, facts, dead ends and the rest. */
  planChatNotebook: (input: { planId: string }): Promise<PlanNotebookReply> => ipcRenderer.invoke('planChat:notebook', input),

  /** Write to a plan. Reuse the requestId on a retry: it never sends twice. */
  planChatSend: (input: PlanChatSendInput): Promise<PlanChatSendReply> => ipcRenderer.invoke('planChat:send', input),

  /** The conversation or notebook of a plan in the active profile moved: read it again. Returns an unsubscribe. */
  onPlanChatChanged: (callback: (change: { planId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: { planId: string }) => { callback(change); };
    ipcRenderer.on('planChat:changed', listener);
    return () => ipcRenderer.removeListener('planChat:changed', listener);
  },

  /** Every appended journal entry across all sessions. Returns an unsubscribe. */
  onChatEntry: (callback: (entry: ChatJournalEntry) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, entry: ChatJournalEntry) => { callback(entry); };
    ipcRenderer.on('chat:entry', listener);
    return () => ipcRenderer.removeListener('chat:entry', listener);
  },
} as const;

export type PreloadMethodImplementations = typeof PRELOAD_METHOD_IMPLEMENTATIONS;

export function createHelmPreloadApi(): HelmPreloadApi<PreloadMethodImplementations> {
  return createPreloadDomains(PRELOAD_METHOD_IMPLEMENTATIONS);
}
