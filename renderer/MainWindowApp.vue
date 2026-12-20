<script setup lang="ts">
/**
 * MainWindowApp.vue -- main Helm window shell.
 *
 * Owns the full layout: sidebar (left) + main area (right) + modals.
 * Composables handle bootstrap, navigation, and gamepad input.
 * Components are presentational — they receive props and emit events.
 */

import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { sessionsState } from './screens/sessions-state.js';
import { useAppStore } from './stores/app.js';
import { startNewItemPulses } from './composables/useNewItemPulse.js';
import { watchProjects } from './projects-sync.js';
import { adoptTerminalHost, getTerminalManager } from './runtime/terminal-provider.js';
import { getCliDisplayName } from './utils.js';
import { initConfigCache } from './bindings.js';
import { doSpawn, doSpawnShell, switchToSession, doCloseSession,
  bootstrap, teardown, startTimerRefresh, stopTimerRefresh,
  setPendingContextText, refreshProjects, refreshSessions,
  cycleActiveSession,
} from './composables/useAppBootstrap.js';
import { createWorkspaceKeyHandlers } from './keyboard/handlers/workspace-keys.js';
import { selectSessionFromDock } from './dock-session-navigation.js';
import { registerKeyHandler } from './keyboard/router.js';
import { installDockKeyRouter } from './keyboard/install.js';
import { useTerminalKeys } from './composables/useTerminalKeys.js';
import { onPlanContextSave } from './plans/plan-screen.js';
import { getActiveSessionDir } from './stores/app.js';
import { onViewChange, type MainView as ViewName } from './main-view/main-view-manager.js';
import { useToast } from './composables/useToast.js';
import { useSettingsController } from './composables/useSettingsController.js';
import { useVoiceSettingsController } from './composables/useVoiceSettingsController.js';
import { useInputRouter } from './composables/useInputRouter.js';
import { useSidebarController } from './composables/useSidebarController.js';
import { useSessionRenameFocusGuard } from './composables/useSessionRenameFocusGuard.js';
import { useRecycleBin } from './composables/useRecycleBin.js';
import { useArtifactViewer } from './composables/useArtifactViewer.js';
import { useArtifactSessionBinding } from './composables/useArtifactSessionBinding.js';
import { useRuntimeGroups } from './composables/useRuntimeGroups.js';
import { useRuntimeGroupActions } from './composables/useRuntimeGroupActions.js';
import { useItemEditor } from './composables/useItemEditor.js';
import { usePlanWorkspaceController } from './composables/usePlanWorkspaceController.js';
import { walkthroughClient, appClient, configClient, deliveryClient, dialogClient, eventsClient, projectsClient, sessionsClient, systemClient } from './ipc/clients.js';
import {
  contextMenu,
  hideContextMenu,
  takeChatContextMenuPasteHandler,
  openQuickSpawn,
  isAnyBridgeModalVisible,
  showAppCloseConfirm,
  showFolderCloseConfirm,
  openRuntimeGroupMoveSubmenu,
} from './stores/modal-bridge.js';
import ItemEditor from './components/panels/ItemEditor.vue';
import type { ScheduledTask } from '../src/types/scheduled-task.js';
import {
  setPlanEditorOpener as setPlanEditorCompatibilityOpener,
  setItemEditorCloser as setItemEditorCompatibilityCloser,
  setItemEditorVisibilityChecker as setItemEditorCompatibilityVisibilityChecker,
  setItemEditorButtonHandler as setItemEditorCompatibilityButtonHandler,
  setPlanChangesChecker as setPlanCompatibilityChangesChecker,
} from './stores/item-editor-registry.js';
import {
  setPlanEditorOpener as setChipBarPlanEditorOpener,
} from './stores/chip-bar.js';
import {
  setPlanEditorOpener as setPlanScreenPlanEditorOpener,
  setItemEditorCloser as setPlanScreenItemEditorCloser,
  setItemEditorVisibilityChecker as setPlanScreenItemEditorVisibilityChecker,
  setPlanChangesChecker as setPlanScreenPlanChangesChecker,
  setPlanScreenContextEditorOpener,
} from './plans/plan-screen.js';
import { deliverBulkText } from './paste-handler.js';
import type { ContextMenuAction } from '../src/types/context-menu.js';

// Docking workspace — every view/tool window is resolved through the registry.
import { provideHelmPaneContext } from './dock-pane-context.js';
import { setPaneVisibilityBridge } from './dock-visibility-bridge.js';
import {
  PANE_ARTIFACTS,
  PANE_CHAT,
  PANE_DRAFT,
  PANE_WALKTHROUGH,
  PANE_TODOS,
  PANE_PLAN_SCREEN,
  PANE_SESSIONS,
  PANE_TERMINAL,
} from './dock-types.js';
import { confirmCloseSessionById, setSessionLocked, setSessionHidden, setSessionFrozen, setSessionKeepWarm, NAVIGATION_KEY_BUTTONS } from './screens/sessions.js';
import { startRename } from './sidebar/session-services.js';

// Sidebar components
import StatusStrip from './components/sidebar/StatusStrip.vue';
import RecycleBinModal from './components/sidebar/RecycleBinModal.vue';
import SettingsScreen from './components/settings/SettingsScreen.vue';
import SettingsPage from './components/settings/primitives/SettingsPage.vue';
import { resolveSettingsPage } from './components/settings/settings-registry.js';
import FirstRunOnboarding from './components/modals/FirstRunOnboarding.vue';

// Settings tab components
import BindingsTab from './components/settings/pages/BindingsTab.vue';
import ToolsPage from './components/settings/tools/ToolsPage.vue';
import RolesPage from './components/settings/tools/RolesPage.vue';
import ProfileChip from './components/settings/tools/ProfileChip.vue';
import { toolsNavRequest } from './components/settings/tools/tool-editor-view-state.js';
import SessionListSettings from './components/settings/pages/SessionListSettings.vue';
import ScheduledTasksTab from './components/settings/pages/ScheduledTasksTab.vue';
import ProjectsTab from './components/settings/pages/ProjectsTab.vue';
import ChipbarActionsTab from './components/settings/pages/ChipbarActionsTab.vue';
import McpTab from './components/settings/pages/McpTab.vue';
import PeersTab from './components/settings/pages/PeersTab.vue';
import VoiceTab from './components/settings/pages/VoiceTab.vue';
import UpdatesTab from './components/settings/pages/UpdatesTab.vue';
import OperatorTab from './components/settings/pages/OperatorTab.vue';
import AutoMemoryTab from './components/settings/pages/AutoMemoryTab.vue';
import MqttTab from './components/settings/pages/MqttTab.vue';
import DreamingTab from './components/settings/pages/DreamingTab.vue';
import PeerPairingDialog from './components/modals/PeerPairingDialog.vue';
import MobileTab from './components/settings/pages/MobileTab.vue';
import CliIntegrationsTab from './components/settings/pages/CliIntegrationsTab.vue';
import MobilePairingDialog from './components/modals/MobilePairingDialog.vue';
import { usePeers } from './composables/usePeers.js';
import SkillsTab from './components/settings/pages/SkillsTab.vue';
import ProfilesTab from './components/settings/pages/ProfilesTab.vue';
import ProfileSwitcher from './components/profiles/ProfileSwitcher.vue';

import { loadSessions } from './screens/sessions.js';

import AppModalHost from './components/app/AppModalHost.vue';

const appStore = useAppStore();
const state = appStore.state;
import { useChipBarStore } from './stores/chip-bar.js';
import { useNavigationStore } from './stores/navigation.js';
import { primaryViewFor, useSessionsScreenStore } from './stores/sessions-screen.js';
import { useSessionViewMemory } from './composables/useSessionViewMemory.js';
import { useFactories } from './stores/factories.js';
import { claimedFactorySessionIds } from './factory/factory-list.js';
import { slotToIndex } from './composables/useNumberAccelerator.js';
import { createSelectionKeyHandlers } from './keyboard/handlers/selection-keys.js';
import { bindWalkthroughDock, useWalkthroughStore } from './stores/walkthrough.js';
import { useSessionSelectionStore } from './stores/session-selection.js';
import { useOpenGrid } from './composables/useOpenGrid.js';
import { useLlmNotificationsStore } from './stores/llmNotifications.js';
import { useFlashAttention } from './composables/useFlashAttention.js';
import { listRegisteredPanes, useDockWorkspace } from './composables/useDockWorkspace.js';
import { usePeerSessionPanes } from './composables/usePeerSessionPanes.js';
import { useFactoryPane } from './composables/useFactoryPane.js';
import { createFactoryNavigator, installFactoryNavigator, openNewFactory } from './factory/factory-navigator.js';
import { PANE_FACTORY } from './factory/factory-pane.js';
import { createDockViewRouting } from './composables/useDockViewRouting.js';
import DockViewMenu from './components/dock/DockViewMenu.vue';
import DockWorkspace from './components/dock/DockWorkspace.vue';
import { createVoiceKeyHandler } from './keyboard/handlers/voice-keys.js';
import { useVoiceCall } from './composables/useVoiceCall.js';
import { useFirstRunOnboarding } from './composables/useFirstRunOnboarding.js';
import type { DockMode, DockSide, DropTarget, PaneId } from './dock-types.js';

// ============================================================================
// Reactive view state
// ============================================================================

const activeView = ref<'terminal' | 'plan'>('terminal');
const settingsVisible = ref(false);
const profileSwitcherRef = ref<{ open: () => void } | null>(null);
const terminalContainerRef = ref<HTMLElement | null>(null);
const chipBarStore = useChipBarStore();
const navStore = useNavigationStore();
const sessionsScreenStore = useSessionsScreenStore();
const llmNotificationsStore = useLlmNotificationsStore();
const flashAttention = useFlashAttention();
const recycleBin = useRecycleBin();
const runtimeGroups = useRuntimeGroups();
const runtimeGroupActions = useRuntimeGroupActions();
const artifactViewer = useArtifactViewer();
const peers = usePeers();

// The layout tree is persisted through the app-data config boundary. Legacy
// localStorage widths/visibility are read only by the persistence adapter when
// no versioned layout exists yet.
const dockWorkspace = useDockWorkspace(undefined, {
  persistence: {
    load: () => configClient.configGetWorkspaceLayout(),
    save: (layout) => configClient.configSetWorkspaceLayout(layout),
    viewportWidth: () => window.innerWidth,
  },
});
const dockViewMenuOpen = ref(false);

const dockAwareNavigation = {
  closeSettings: () => navStore.closeSettings(),
  closePlan: () => navStore.closePlan(),
  openPlan: (dirPath: string) => navStore.openPlan(dirPath),
  navigateToSession: (sessionId: string) => selectSessionFromDock(sessionId, {
    isChatPaneActive: () => dockWorkspace.isVisible(PANE_CHAT),
    activateSession: (id) => navStore.activateSession(id),
    syncSidebarToSession: (id) => navStore.syncSidebarToSession(id),
    navigateToSession: (id) => navStore.navigateToSession(id),
    isInGrid: (id) => state.gridSessions.has(id),
    returnFromGrid: (id) => navStore.returnFromGrid(id),
  }),
};
const inputNavigation = {
  closeSettings: dockAwareNavigation.closeSettings,
  closePlan: dockAwareNavigation.closePlan,
  navigateToSession: (sessionId: string): void => { void dockAwareNavigation.navigateToSession(sessionId); },
};

// The imperative gamepad navigation in `screens/` decides whether to skip a
// zone. The dock is the only collapse authority, so it answers that question
// directly rather than a parallel set of collapse booleans.
setPaneVisibilityBridge(dockWorkspace.isVisible);

// A recursive dock renderer may move the host while keeping the workspace
// alive. TerminalManager adopts the existing DOM so xterm scrollback and PTY
// ownership remain attached to the same session.
watch(terminalContainerRef, (container) => {
  adoptTerminalHost(container);
}, { flush: 'post' });

const dockViewItems = computed(() => listRegisteredPanes(dockWorkspace.layout.value));

// Dock ↔ view-mode reconciliation. Tool panes are not part of it: focusing one
// must not start a view transition.
const {
  activateDockPane,
  closeDockPane,
  onDockFocusPane,
  onDockAutohideClose,
  syncViewFromDockLayout,
  fallbackToOpenView,
  invalidateActivations,
  paneForView,
} = createDockViewRouting({
  activeView,
  dock: dockWorkspace,
  navStore,
  artifacts: artifactViewer,
  getActiveSessionDir,
});

function onDockViewToggle(paneId: PaneId): void {
  dockViewMenuOpen.value = false;
  if (dockWorkspace.isOpen(paneId)) void closeDockPane(paneId);
  else void activateDockPane(paneId);
}

function onDockLayoutReset(): void {
  invalidateActivations();
  dockWorkspace.reset();
  if (activeView.value === 'plan') void navStore.closePlan();
  activeView.value = 'terminal';
  dockViewMenuOpen.value = false;
}

function onDockActivatePane(paneId: PaneId): void {
  void activateDockPane(paneId);
}

function onDockClosePane(paneId: PaneId): void {
  void closeDockPane(paneId);
}

/**
 * Opening an edge rail reveals the dock and hands it focus — an opened pane the
 * user can see is a pane the gamepad can drive. The dock keeps its autohide
 * mode, so leaving it re-collapses the rail instead of stealing layout space.
 */
function onDockRevealPane(paneId: PaneId): void {
  void activateDockPane(paneId, true);
}

// Collapsing a pinned dock is a mode change, not a close: the panes stay in the
// tree and the rail brings them back.
function onDockSetMode(paneId: PaneId, mode: DockMode): void {
  dockWorkspace.setMode(paneId, mode);
  if (mode !== 'pinned') dockWorkspace.unreveal(paneId);
}

function onDockResize(path: number[], sizes: number[]): void {
  dockWorkspace.resize(path, sizes);
  refitTerminalsSoon();
}

/**
 * Drag/keyboard layout moves. The model is the only authority, so a rejected
 * move simply leaves the layout untouched; the terminal host is adopted by the
 * new pane element rather than remounted, so PTY ownership never changes.
 */
function onDockMovePane(paneId: PaneId, target: DropTarget): void {
  try {
    dockWorkspace.move(paneId, target);
    refitTerminalsSoon();
  } catch {
    // An invalid drop leaves the previous layout in place.
  }
}

function onDockReorderTab(paneId: PaneId, index: number): void {
  try {
    dockWorkspace.reorder(paneId, index);
  } catch {
    // Reorder is clamped by the model; an unknown pane is simply ignored.
  }
}

function onDockPaneEdge(paneId: PaneId, side: DockSide): void {
  try {
    dockWorkspace.dockToEdge(paneId, side);
    refitTerminalsSoon();
  } catch {
    // Docking the last remaining pane to an edge is rejected by the model.
  }
}

// main-view-manager stays the view transition authority; the dock mirrors it.
// Reconciling here — rather than a second routing path — is what lets a normal
// openPlan() bring back a view pane the user closed to the View menu, instead
// of transitioning into a pane that is not in the tree.
watch(() => activeView.value, (view) => {
  const paneId = paneForView(view);
  if (!paneId) return;
  if (!dockWorkspace.isOpen(paneId)) {
    try {
      dockWorkspace.restore(paneId);
    } catch {
      // Only an already-docked pane can throw here; nothing left to reconcile.
      return;
    }
  }
  if (!dockWorkspace.isVisible(paneId)) dockWorkspace.activate(paneId);
  dockWorkspace.focusPane(paneId);
});

// A call started from any binding must be visible and hang-up-able: bring the
// Sessions pane (which hosts the pinned Helm section) back if it was closed or
// hidden behind another tab or on an auto-hide rail.
watch(() => useVoiceCall().inCall.value, (inCall) => {
  if (!inCall) return;
  try {
    if (!dockWorkspace.isOpen(PANE_SESSIONS)) dockWorkspace.restore(PANE_SESSIONS);
    if (!dockWorkspace.isVisible(PANE_SESSIONS)) dockWorkspace.activate(PANE_SESSIONS);
    // A rail (auto-hide) pane only shows when revealed.
    if (!dockWorkspace.isVisible(PANE_SESSIONS)) dockWorkspace.reveal(PANE_SESSIONS);
  } catch {
    // Already docked elsewhere; nothing to bring back.
  }
});

// Bringing the window forward while viewing the active session means the user has
// seen it — clear its flash. (The activeSessionId watcher handles session switches.)
const onWindowFocusClearFlash = (): void => {
  if (state.activeSessionId) flashAttention.clear(state.activeSessionId);
};

const {
  itemEditorVisible,
  itemEditorMode,
  itemEditorSessionId,
  itemEditorLabel,
  itemEditorText,
  itemEditorPlanId,
  itemEditorPlanStatus,
  itemEditorPlanStateInfo,
  itemEditorPlanType,
  itemEditorPlanSize,
  itemEditorPlanAutoImplement,
  itemEditorPlanCompletionRecap,
  itemEditorPlanHumanId,
  itemEditorPlanCreatedAt,
  itemEditorPlanStateUpdatedAt,
  itemEditorPlanCallbacks,
  itemEditorCompletionNotes,
  itemEditorContextId,
  itemEditorContextType,
  itemEditorContextPermission,
  itemEditorContextCallbacks,
  itemEditorContextBoundPlans,
  itemEditorContextBoundSequences,
  itemEditorContextBindTargets,
  itemEditorPendingContextUnbinds,
  itemEditorRef,
  openPlanEditor,
  openContextEditor,
  closeItemEditor,
  saveContextEditor,
  onItemEditorClose,
  onPlanSave,
  onPlanApply,
  onPlanDone,
  onPlanDelete,
  onContextDelete,
  hasUnsavedChanges,
  handleButton: handleItemEditorButton,
} = useItemEditor({
  saveContext: (id, updates, pendingUnbinds) => onPlanContextSave(id, updates, pendingUnbinds),
});
let unsubContextMenuAction: (() => void) | null = null;
let unsubLlmNotify: (() => void) | null = null;
let unsubFlashAttention: (() => void) | null = null;
let unsubAppCloseRequest: (() => void) | null = null;

// Non-modal local state
const bindingEditorVisible = ref(false);
const bindingEditorButton = ref('');
const bindingEditorProfileId = ref('');
const bindingEditorBinding = ref<any>(null);

// Settings panel state
const settingsPanelRef = ref<any>(null);
const {
  settingsTab,
  settingsTools,
  settingsProjects,
  settingsChipbarActions,
  settingsMcpConfig,
  settingsSkills,
  settingsSkillDraft,
  skillBodyCache,
  settingsBindings,
  settingsBindingSortField,
  settingsBindingSortDirection,
  settingsAddableButtons,
  settingsBindingProfiles,
  settingsBindingProfileId,
  loadSettingsData,
  loadBindingProfiles,
  validateCliTypeName,
  toolEditorBindingProfiles,
  loadToolForEdit,
  saveTool,
  onToolAdd,
  setToolProvider,
  onToolClone,
  onToolDelete,
  onToolReorder,
  onChipbarActionAdd,
  onChipbarActionEdit,
  onChipbarActionDelete,
  onChipbarActionMove,
  onMcpUpdate,
  onMcpGenerateToken,
  onMcpRunInShell,
  onSkillSelect,
  onSkillNew,
  onSkillSave,
  onSkillDelete,
  onSkillClone,
  onSkillClearReviews,
  onSkillResetUseCount,
  onSkillResetAllCounts,
  onSkillLoadBodies,
  onBindingAdd,
  onBindingDelete,
  onBindingProfileSelect,
  onBindingProfileCreate,
  onBindingProfileRename,
  onBindingProfileDelete,
  onBindingSortChange,
} = useSettingsController({
  refreshProjects,
  doSpawnShell,
  reloadSessions: () => { loadSessions(); },
  closeSettings: () => {
    settingsVisible.value = false;
    navStore.closeSettings();
  },
  openBindingEditor: (button, profileId, binding) => onEditBinding(button, profileId, binding),
});
const { settingsVoiceConfig, loadVoiceConfig, onVoiceUpdateField } = useVoiceSettingsController();
const peerSessionPanes = usePeerSessionPanes(dockWorkspace);
const factoryPane = useFactoryPane(dockWorkspace);
// The Factory pane moves the main area through the shell, never the dock directly.
const uninstallFactoryNavigator = installFactoryNavigator(createFactoryNavigator({
  navigateToSession: (id) => navStore.navigateToSession(id),
  activateSession: (id) => navStore.activateSession(id),
  syncSidebarToSession: (id) => navStore.syncSidebarToSession(id),
  activatePane: async (paneId) => {
    // Registration is watcher-driven; a pane opened in the same tick as the
    // factory was selected must exist before it can be activated.
    if (paneId === PANE_FACTORY) factoryPane.ensureOpen();
    await activateDockPane(paneId);
  },
}));

const firstRunOnboarding = useFirstRunOnboarding({
  getCompleted: () => configClient.configGetOnboardingCompleted(),
  setCompleted: (completed) => configClient.configSetOnboardingCompleted(completed),
  getTools: async () => state.cliTypes.map((id) => ({ id, name: getCliDisplayName(id) })),
  getProjects: async () => {
    await refreshProjects();
    return state.projects;
  },
  browseDirectory: () => dialogClient.dialogOpenFolder(),
  createProject: (dirPath) => projectsClient.projectCreate(dirPath),
  spawnSession: (cliType, dirPath, prompt) => doSpawn(cliType, dirPath, prompt),
  openPane: (paneId) => {
    void activateDockPane(paneId, paneId === PANE_ARTIFACTS || paneId === PANE_DRAFT || paneId === PANE_TODOS);
  },
  openSettings: (tabId) => {
    if (tabId === 'scheduled-tasks') {
      schedulerPopupTaskId.value = null;
      schedulerPopupVisible.value = true;
      return;
    }
    openSettingsTab(tabId);
  },
});

const sidebarController = useSidebarController({
  navStore: dockAwareNavigation,
  refreshProjects,
  doSpawn,
  doCloseSession,
});
useSessionRenameFocusGuard(dockWorkspace.focusedPaneId);
const {
  schedulerPopupVisible,
  schedulerPopupTaskId,
  recreatePrefill,
  onSessionClick,
  onSessionRename,
  onSessionMoveToGrid,
  onSessionReturnFromGrid,
  onSpawn,
  onDirPickerSelect,
  installDirPickerBridge,
} = sidebarController;

// Re-fit terminals after the panel opens/closes/resizes — the terminal column
// width changes, so xterm needs a fresh fit on the next frame.
function refitTerminalsSoon(): void {
  requestAnimationFrame(() => { getTerminalManager()?.fitActive(); });
}

// Keep artifacts bound to whichever session is active; the plan pane owns its
// own session binding because it can remain mounted alongside the terminal.
useArtifactSessionBinding(artifactViewer);
const { addToast } = useToast();
const planWorkspaceController = usePlanWorkspaceController();

// ============================================================================
// Computed props for components
// ============================================================================

// Runtime group name for the session the context menu targets (null when ungrouped).
const contextMenuGroupName = computed<string | null>(() => {
  const sessionId = contextMenu.sourceSessionId || null;
  if (!sessionId) return null;
  return runtimeGroupActions.groupOfSession(sessionId)?.name ?? null;
});

/** The menu's target session and its state-dependent labels/actions. */
const contextMenuSession = computed(() => {
  const sessionId = contextMenu.sourceSessionId || null;
  return sessionId ? state.sessions.find(s => s.id === sessionId) ?? null : null;
});
const contextMenuSessionFlags = computed(() => {
  const s = contextMenuSession.value;
  return {
    locked: !!s?.locked,
    frozen: !!s?.frozen,
    keepWarm: !!s?.keepWarm,
    hooked: !!s?.hooked,
    hidden: !!s?.hidden,
    remote: !!s?.remote,
    factoryMember: !!s && claimedFactorySessionIds(useFactories().factories).has(s.id),
  };
});

const contextMenuIsInGrid = computed(() =>
  !!contextMenu.sourceSessionId && state.gridSessions.has(contextMenu.sourceSessionId),
);

useSessionViewMemory({
  activeSessionId: () => state.activeSessionId,
  currentView: () => (dockWorkspace.isVisible(PANE_CHAT) ? 'chat' : dockWorkspace.isVisible(PANE_TERMINAL) ? 'terminal' : null),
  preferredView: (id) => state.sessions.find((session) => session.id === id)?.preferredView
    ?? (primaryViewFor(id) === 'chat' ? 'chat' : undefined),
  show: (view) => dockWorkspace.activate(view === 'chat' ? PANE_CHAT : PANE_TERMINAL),
  save: (id, view) => {
    const session = state.sessions.find((entry) => entry.id === id);
    if (session) session.preferredView = view;
    void sessionsClient.sessionSetPreferredView?.(id, view);
  },
});

const walkthrough = useWalkthroughStore();
onUnmounted(bindWalkthroughDock(walkthrough, () => state.activeSessionId, activateDockPane));
watch(() => state.activeSessionId, id => {
  if (id) void walkthrough.load(id).catch(error => console.warn('Cannot load walkthrough', error));
}, { immediate: true });

watch(() => state.activeSessionId, (next, prev) => {
  if (prev !== next) dockWorkspace.switchSessionTabs(prev ?? null, next ?? null);
  if (!next) return;
  // Focusing a session clears any flash-attention pulse on it.
  flashAttention.clear(next);
  if (prev && prev !== next) {
    state.lastSelectedSessionId = prev;
  }
  state.recentSessionId = next;
});

// Only prune IDs seen before and now absent; the initial list can be empty or partial.
watch(() => state.sessions.map(session => session.id), (next, previous) => {
  dockWorkspace.pruneSessionTabs(previous, next);
});

const { handleButton, handleRelease, handleModalKeyboardBridge } = useInputRouter({
  settingsVisible,
  activeView,
  bindingEditorVisible,
  itemEditorVisible,
  itemEditorRef,
  settingsPanelRef,
  navStore: inputNavigation,
  closeSession: doCloseSession,
  openProfileSwitcher: () => profileSwitcherRef.value?.open(),
  focusedPaneId: dockWorkspace.focusedPaneId,
  getFocusedItemId: dockWorkspace.getFocusedItemId,
});

// Router registrations, released on unmount.
const keyHandlerCleanups: Array<() => void> = [];
let uninstallKeyRouter: (() => void) | null = null;


/**
 * Workspace keys, owned by the router.
 *
 * Eligibility (modal open, editable field, which pane is focused or visible) is
 * resolved once per event by the router and handed to each handler, replacing
 * the per-listener DOM probes that used to guess it. Ctrl+Shift+A shows
 * Artifacts; it never toggles.
 */
const workspaceKeyHandlers = createWorkspaceKeyHandlers({
  activatePane: (paneId) => {
    if (paneId === PANE_WALKTHROUGH && walkthrough.detachedOwner) {
      void walkthroughClient.walkthroughWindow('focus');
      return;
    }
    void activateDockPane(paneId, paneId === PANE_ARTIFACTS || paneId === PANE_DRAFT || paneId === PANE_TODOS);
  },
  collapsePane: (paneId) => dockWorkspace.setCollapsed(paneId, true),
  isPaneCollapsed: (paneId) => dockWorkspace.isCollapsed(paneId),
  cycleSession: (direction) => { cycleActiveSession(direction); },
  jumpToSession: (slot) => {
    for (const [sessionId, assignedSlot] of sessionsScreenStore.sessionShortcutMap) {
      if (assignedSlot === slot) { void dockAwareNavigation.navigateToSession(sessionId); return true; }
    }
    return false;
  },
  fireChipAction: (slot) => {
    const action = chipBarStore.actions[slotToIndex(slot)];
    if (!action) return false;
    void chipBarStore.triggerAction(action.sequence);
    return true;
  },
  spawnSession: () => {
    setPendingContextText(null);
    openQuickSpawn((cliType, machineId) => { void onSpawn(cliType, machineId); }, undefined, true);
  },
  closeActiveSession: () => {
    if (state.activeSessionId) confirmCloseSessionById(state.activeSessionId, doCloseSession);
  },
});

// Terminal-owned keys (Esc, Ctrl+V, key relay). Rename and
// notification-clear are passed straight in; they used to travel as window
// CustomEvents purely because the relay had no way to reach the shell.
useTerminalKeys({
  getActiveSessionId: () => getTerminalManager()?.getActiveSessionId() ?? null,
  getEscProtectionEnabled: async () => {
    try {
      return await configClient.configGetEscProtectionEnabled();
    } catch (error) {
      console.error('Failed to get ESC protection setting:', error);
      return true;
    }
  },
  renameSession: (sessionId) => { onSessionRename(sessionId); },
  clearNotifications: (sessionId) => { llmNotificationsStore.dismissSession(sessionId); },
});

// Register global bindings during setup so artifact-frame keydowns can reach
// the complete router as soon as a pane is ready.
for (const handler of workspaceKeyHandlers) {
  keyHandlerCleanups.push(registerKeyHandler(handler));
}
keyHandlerCleanups.push(registerKeyHandler(createVoiceKeyHandler(() => { void useVoiceCall().toggleTalk(); })));

// Session-list selection keys (Space, Esc, Shift+Enter); they act only while the list has focus.
const sessionSelection = useSessionSelectionStore();
const { canOpenGrid, openGrid } = useOpenGrid();
for (const handler of createSelectionKeyHandlers({
  selectedCount: () => sessionSelection.count,
  clearSelection: () => sessionSelection.clear(),
  toggleFocusedRow: () => {
    const focused = navStore.focusedNavItem;
    if (!focused || focused.type !== 'session-card') return false;
    sessionSelection.toggle(focused.id);
    return true;
  },
  openGrid: () => {
    if (!canOpenGrid.value) return false;
    void openGrid();
    return true;
  },
})) {
  keyHandlerCleanups.push(registerKeyHandler(handler));
}

// Session-card 📄 badge: an additional entry point that SHOWS (never toggles)
// the artifact panel for that session — activate it, then reveal the panel.
function onShowArtifactsForSession(sessionId: string): void {
  void (async () => {
    await onSessionClick(sessionId);
    await activateDockPane(PANE_ARTIFACTS, true);
  })();
}

/** Surface a strip-and-reload failure (usually: no hooks, so no transcript). */
async function runTranscriptAction(pending: Promise<{ success: boolean; error?: string }>, label: string): Promise<void> {
  const result = await pending;
  if (!result.success) addToast({ message: `${label} failed: ${result.error ?? 'unknown error'}`, type: 'error' });
}

// Context menu
function onContextMenuAction(action: ContextMenuAction): void {
  const pasteIntoChat = action.id === 'paste' && contextMenu.mode === 'chat';
  const pasteChatText = pasteIntoChat ? takeChatContextMenuPasteHandler() : null;
  hideContextMenu();
  const sessionId = action.targetSessionId;
  const target = sessionId ? state.sessions.find(s => s.id === sessionId) ?? null : null;
  switch (action.id) {
    case 'rename-session':
      if (sessionId) startRename(sessionId);
      break;
    case 'toggle-freeze':
      if (target) void setSessionFrozen(target.id, !target.frozen);
      break;
    case 'toggle-lock':
      if (target) void setSessionLocked(target.id, !target.locked);
      break;
    case 'toggle-hidden':
      if (target) void setSessionHidden(target.id, !target.hidden);
      break;
    case 'toggle-keep-warm':
      if (target) void setSessionKeepWarm(target.id, !contextMenuSessionFlags.value.keepWarm);
      break;
    case 'copy': {
      const text = action.selectedText;
      if (text) navigator.clipboard.writeText(text);
      break;
    }
    case 'paste':
      navigator.clipboard.readText().then(text => {
        if (!text) return;
        if (pasteIntoChat) pasteChatText?.(text);
        else if (sessionId) void deliverBulkText(sessionId, text);
      });
      break;
    case 'new-session':
      setPendingContextText(null);
      openQuickSpawn((cliType, machineId) => { void onSpawn(cliType, machineId); }, undefined, true);
      break;
    case 'new-factory':
      void openNewFactory(target?.projectId ?? null);
      break;
    case 'new-session-with-selection': {
      setPendingContextText(action.selectedText || null);
      openQuickSpawn((cliType, machineId) => { void onSpawn(cliType, machineId); }, undefined, true);
      break;
    }
    case 'quick-compact': {
      if (sessionId) void runTranscriptAction(sessionsClient.sessionQuickCompact(sessionId), 'Quick compact');
      break;
    }
    case 'clone-session': {
      if (sessionId) {
        openQuickSpawn((cliType) => {
          void runTranscriptAction(sessionsClient.sessionClone(sessionId, cliType), 'Clone');
        });
      }
      break;
    }
    case 'switch-cli': {
      if (sessionId) {
        openQuickSpawn((cliType) => {
          void runTranscriptAction(sessionsClient.sessionSwitchCli(sessionId, cliType), 'Switch CLI');
        });
      }
      break;
    }
    case 'move-to-group': {
      if (sessionId) {
        const current = runtimeGroupActions.groupOfSession(sessionId);
        openRuntimeGroupMoveSubmenu(
          sessionId,
          current?.id ?? null,
          runtimeGroups.groups.value.map(g => ({ id: g.id, name: g.name })),
        );
      }
      break;
    }
    case 'remove-from-group': {
      if (sessionId) void runtimeGroupActions.removeFromGroup(sessionId);
      break;
    }
    case 'move-to-grid':
      if (sessionId) void onSessionMoveToGrid(sessionId);
      break;
    case 'return-from-grid':
      if (sessionId) void onSessionReturnFromGrid(sessionId);
      break;
  }
}

// Settings
function onOpenLogsFolder(): void {
  void systemClient.systemOpenLogsFolder();
}

/** App-level actions that live in the ☰ menu after the pane list. */
const appMenuActions = [
  { icon: '⚙', label: 'Settings', run: () => onOpenSettings() },
  { icon: '📖', label: 'User Guide', run: () => onOpenHelp() },
  { icon: '🚀', label: 'Getting Started', run: () => firstRunOnboarding.open() },
  { icon: '🐛', label: 'Open Logs Folder', run: () => onOpenLogsFolder() },
];

function onOpenHelp(): void {
  void systemClient.systemOpenHelp();
}

function onOpenSettings(): void {
  openSettingsTab(state.settingsTab || 'tools');
}

function openSettingsTab(tabId: string): void {
  settingsVisible.value = true;
  navStore.openSettings();
  settingsTab.value = resolveSettingsPage(tabId).id;
  void loadSettingsData();
  void loadVoiceConfig();
}

watch(settingsTab, () => {
  state.settingsTab = settingsTab.value;
});

/** Roles → "Open tool": land on the Tools page with that tool selected. */
function openToolFromRoles(toolKey: string): void {
  toolsNavRequest.selectKey = toolKey;
  settingsTab.value = 'tools';
}

function onCloseSettings(): void {
  settingsVisible.value = false;
  navStore.closeSettings();
}

// ── Scheduled Tasks Tab Handlers ─────────────────────────────────────────────

async function onScheduledTaskCreated(task: ScheduledTask): Promise<void> {
  console.log('[App] Scheduled task created:', task.title);
  recreatePrefill.value = null;
}

async function onScheduledTaskUpdated(task: ScheduledTask): Promise<void> {
  console.log('[App] Scheduled task updated:', task.title);
}

// Clear any recreate prefill once the scheduler popup is dismissed so a later
// plain "New Schedule" never reopens with stale snapshot data.
watch(schedulerPopupVisible, (visible) => {
  if (!visible) recreatePrefill.value = null;
});

async function onScheduledTaskCancelled(taskId: string): Promise<void> {
  console.log('[App] Scheduled task cancelled:', taskId);
}

// Binding editor handlers
function onEditBinding(button: string, profileId: string, binding?: any): void {
  binding ??= settingsBindingProfiles.value.find((p) => p.id === profileId)?.bindings[button]
    ?? { action: 'keyboard', sequence: '' };
  bindingEditorButton.value = button;
  bindingEditorProfileId.value = profileId;
  bindingEditorBinding.value = { ...binding };
  bindingEditorVisible.value = true;
}

// Binding editor save
async function onBindingEditorSave(binding: any): Promise<void> {
  try {
    const result = await configClient.configSetBinding(
      bindingEditorProfileId.value,
      bindingEditorButton.value,
      binding
    );
    if (result.success) {
      // Refresh the runtime per-CLI cache and the settings view
      await initConfigCache();
      void loadBindingProfiles();
    }
    bindingEditorVisible.value = false;
  } catch (error) {
    console.error('Failed to save binding:', error);
    // Keep modal open if save fails
  }
}

// ============================================================================
// Lifecycle
// ============================================================================

// Runtime group sidebar actions (split button, headers, drop targets).
function onNewGroup(): void {
  runtimeGroupActions.promptCreate();
}
function onNewGroupWithSession(sessionId: string): void {
  runtimeGroupActions.promptCreate(sessionId);
}
function onGroupRename(groupId: string): void {
  const group = runtimeGroups.groups.value.find(g => g.id === groupId);
  if (group) runtimeGroupActions.promptRename(group);
}
function onGroupClose(groupId: string): void {
  const group = runtimeGroups.groups.value.find(g => g.id === groupId);
  if (group) {
    runtimeGroupActions.requestClose(group);
    return;
  }
  // Directory group — closing it closes every session in that folder, so it
  // asks first. Runtime groups get their own 3-way dialog above.
  const dirGroup = sessionsState.groups.find(g => g.dirPath === groupId);
  if (dirGroup && dirGroup.sessions.length > 0) {
    const sessionIds = dirGroup.sessions.map(session => session.id);
    showFolderCloseConfirm(dirGroup.displayName || dirGroup.dirPath, sessionIds.length, () => {
      for (const sessionId of sessionIds) {
        void doCloseSession(sessionId);
      }
    });
  }
}
function onGroupAddSession(groupId: string, sessionId: string): void {
  void runtimeGroupActions.moveToGroup(groupId, sessionId);
}
function onGroupRemoveSession(sessionId: string): void {
  void runtimeGroupActions.removeFromGroup(sessionId);
}

// The one seam panes read from. Everything here is shell-owned per-instance
// state; panes take domain state from the existing singletons themselves.
provideHelmPaneContext({
  terminalContainerRef,
  sidebar: sidebarController,
  planWorkspace: planWorkspaceController,
  groups: {
    newGroup: onNewGroup,
    newGroupWithSession: onNewGroupWithSession,
    rename: onGroupRename,
    close: onGroupClose,
    addSession: onGroupAddSession,
    removeSession: onGroupRemoveSession,
  },
  showArtifactsForSession: onShowArtifactsForSession,
});

// Rebuild the session list whenever runtime groups change (create/rename/close,
// membership moves). buildSessionGroups reads the live groups ref, so a rebuild
// re-partitions sessions between runtime and directory groups.
watch(runtimeGroups.groups, () => { refreshSessions(); }, { deep: true });

// Remote rows have no local group, but remain in the global D-pad/keyboard
// order. When one receives focus, activate its own pane so the row is visible.
watch(() => {
  if (sessionsState.activeFocus !== 'sessions') return '';
  const item = sessionsState.navList[sessionsState.sessionsFocusIndex];
  if (!item || item.type !== 'session-card') return '';
  const session = state.sessions.find(candidate => candidate.id === item.id);
  if (!session?.remote) return '';
  const paneId = `sessions:${session.remote.peerId}`;
  return dockWorkspace.paneOrder.value.includes(paneId) ? `${paneId}\n${session.id}` : '';
}, (focusedPeerSession) => {
  if (!focusedPeerSession) return;
  const [paneId, sessionId] = focusedPeerSession.split('\n');
  dockWorkspace.focusPane(paneId, sessionId);
}, { flush: 'post' });

let stopNewItemPulses: (() => void) | null = null;
let stopWatchingProjects: (() => void) | null = null;

onMounted(async () => {
  stopNewItemPulses = startNewItemPulses();
  stopWatchingProjects = watchProjects();
  const dockLoad = await dockWorkspace.loadPersisted();
  dockWorkspace.switchSessionTabs(null, state.activeSessionId ?? null);
  if (dockLoad.source === 'persisted') syncViewFromDockLayout();
  else fallbackToOpenView();

  recycleBin.ensureSubscribed();
  runtimeGroups.ensureSubscribed();
  artifactViewer.ensureSubscribed();
  // Subscribe app-wide, NOT from the Peers tab: an inbound pairing request must
  // raise its dialog even when Settings has never been opened this session.
  peerSessionPanes.start();
  factoryPane.start();
  void artifactViewer.setActiveSession(state.activeSessionId ?? null);

  // One listener for the whole window. Workspace keys and the modal bridge
  // register as handlers; the router resolves context and decides precedence.
  keyHandlerCleanups.push(registerKeyHandler({
    id: 'modal-stack-bridge',
    scope: 'modal',
    handle: (ctx) => handleModalKeyboardBridge(ctx.event),
  }));

  // Arrow/Enter/Delete/F5 are the keyboard spelling of gamepad buttons, so they
  // go through the same pane dispatch. The terminal is excluded explicitly
  // rather than by registration order: its own Escape handler owns that key.
  keyHandlerCleanups.push(registerKeyHandler({
    id: 'pane-navigation',
    scope: 'pane',
    // `ctx.scope === 'terminal'` means the keystroke landed inside xterm, which
    // owns arrows itself (TUI navigation) regardless of which pane is focused.
    claims: (ctx) => !ctx.isFocused(PANE_TERMINAL) && ctx.scope !== 'terminal',
    handle: (ctx) => {
      if (ctx.event.ctrlKey || ctx.event.altKey || ctx.event.metaKey) return false;
      const button = NAVIGATION_KEY_BUTTONS[ctx.key];
      if (!button) return false;
      handleButton(button);
      return true;
    },
  }));
  uninstallKeyRouter = installDockKeyRouter({
    getActiveSessionId: () => state.activeSessionId ?? null,
    getFocusedPane: () => dockWorkspace.focusedPaneId.value,
    isPaneVisible: (pane) => dockWorkspace.isVisible(pane),
    isPanelOpen: () => settingsVisible.value || itemEditorVisible.value || bindingEditorVisible.value,
  });

  if (!terminalContainerRef.value) {
    await appClient.appStartupReady();
    return;
  }

  try {
    await bootstrap({
      terminalContainer: terminalContainerRef.value,
      handleButton,
      handleRelease,
      onTerminalSwitch(sessionId) {
        void navStore.reconcileTerminalSwitch(sessionId ?? null);
        if (sessionId && !dockWorkspace.isVisible(PANE_CHAT)) activeView.value = 'terminal';
      },
      onTerminalEmpty() {
        void navStore.reconcileTerminalSwitch(null);
        chipBarStore.clear();
      },
      onTerminalTitleChange(sessionId, title) {
        const s = state.sessions.find(s => s.id === sessionId);
        if (s) s.title = title;
      },
    });

    installDirPickerBridge();

    // Grid placement (which sessions' terminals are in a grid window) is
    // followed by useAppBootstrap's applyGridSnapshot, not here.

    unsubContextMenuAction = eventsClient.onContextMenuAction
      ? eventsClient.onContextMenuAction((action: ContextMenuAction) => {
          contextMenu.sourceSessionId = action.targetSessionId ?? '';
          contextMenu.selectedText = action.selectedText;
          contextMenu.hasSelection = !!action.selectedText;
          onContextMenuAction(action);
        })
      : null;

    // LLM notification IPC listener
    unsubLlmNotify = eventsClient.onLlmNotify
      ? eventsClient.onLlmNotify(({ sessionId, title, content }) => {
          llmNotificationsStore.add({ sessionId, title, content });
        })
      : null;

    // Flash-attention IPC listener — skip only when the user is already looking at
    // the target (it is active AND the window has focus); a backgrounded active
    // session still flashes so the attention grab is not silently dropped.
    unsubFlashAttention = eventsClient.onFlashAttention
      ? eventsClient.onFlashAttention(({ sessionId }) => {
          if (sessionId === state.activeSessionId && document.hasFocus()) return;
          flashAttention.start({ sessionId });
        })
      : null;
    window.addEventListener('focus', onWindowFocusClearFlash);

    unsubAppCloseRequest = eventsClient.onAppCloseRequest
      ? eventsClient.onAppCloseRequest(() => {
          showAppCloseConfirm(
            () => { void appClient.appConfirmClose(true); },
            () => { void appClient.appConfirmClose(false); },
          );
        })
      : null;

    onViewChange((view: ViewName) => {
      activeView.value = view;
    });

    // Wire draft/plan editor callbacks
    setPlanEditorCompatibilityOpener(openPlanEditor);
    setItemEditorCompatibilityCloser(closeItemEditor);
    setItemEditorCompatibilityVisibilityChecker(() => itemEditorVisible.value);
    setItemEditorCompatibilityButtonHandler(handleItemEditorButton);
    setPlanCompatibilityChangesChecker(hasUnsavedChanges);

    setChipBarPlanEditorOpener(openPlanEditor);

    setPlanScreenPlanEditorOpener(openPlanEditor);
    setPlanScreenContextEditorOpener(openContextEditor);
    setPlanScreenItemEditorCloser(closeItemEditor);
    setPlanScreenItemEditorVisibilityChecker(() => itemEditorVisible.value);
    setPlanScreenPlanChangesChecker(hasUnsavedChanges);

    await chipBarStore.refresh(state.activeSessionId ?? null);
    await firstRunOnboarding.initialize();
  } catch (error) {
    console.error('[App] Startup failed:', error);
  } finally {
    try {
      await appClient.appStartupReady();
    } catch (error) {
      console.error('[App] Failed to notify main process that startup completed:', error);
    }
  }
});

onUnmounted(() => {
  stopNewItemPulses?.();
  stopWatchingProjects?.();
  peerSessionPanes.stop();
  factoryPane.stop();
  uninstallFactoryNavigator();
  for (const cleanup of keyHandlerCleanups.splice(0)) cleanup();
  uninstallKeyRouter?.();
  uninstallKeyRouter = null;
  unsubContextMenuAction?.();
  unsubContextMenuAction = null;
  unsubLlmNotify?.();
  unsubLlmNotify = null;
  unsubFlashAttention?.();
  unsubFlashAttention = null;
  window.removeEventListener('focus', onWindowFocusClearFlash);
  flashAttention.clearAll();
  unsubAppCloseRequest?.();
  unsubAppCloseRequest = null;
  teardown();
});
</script>

<template>
  <div class="helm-app-shell">
    <header class="app-header">
      <span class="sidebar-logo">
        <img src="./assets/helm-paper-boat.svg" alt="Helm logo" width="28" height="28">
      </span>
      <span class="sidebar-brand">
        <span class="sidebar-title">Helm</span>
        <span class="sidebar-tagline">steer your fleet of agents</span>
      </span>
      <div class="sidebar-actions">
        <ProfileSwitcher ref="profileSwitcherRef" @manage="openSettingsTab('user-profiles')" />
        <DockViewMenu
          :open="dockViewMenuOpen"
          :items="dockViewItems"
          label="☰"
          @open="dockViewMenuOpen = true"
          @close="dockViewMenuOpen = false"
          @toggle="onDockViewToggle"
          :actions="appMenuActions"
          @reset="onDockLayoutReset"
        />
      </div>
    </header>
    <StatusStrip
      :gamepad-count="state.gamepadCount"
      :total-sessions="state.sessions.filter(s => !s.remote).length"
      :active-sessions="state.sessions.filter(s => !s.remote && (state.sessionActivityLevels.get(s.id) ?? 'idle') === 'active').length"
    />
    <div class="app-workspace">
      <div class="app-main-area">
        <ItemEditor
          v-if="itemEditorVisible"
          ref="itemEditorRef"
          :visible="itemEditorVisible"
          :mode="itemEditorMode"
          :session-id="itemEditorSessionId"
          :initial-label="itemEditorLabel"
          :initial-text="itemEditorText"
          :plan-id="itemEditorPlanId"
          :plan-status="itemEditorPlanStatus"
          :plan-state-info="itemEditorPlanStateInfo"
          :plan-type="itemEditorPlanType"
          :plan-size="itemEditorPlanSize"
          :plan-auto-implement="itemEditorPlanAutoImplement"
          :plan-completion-recap="itemEditorPlanCompletionRecap"
          :plan-human-id="itemEditorPlanHumanId"
          :plan-created-at="itemEditorPlanCreatedAt"
          :plan-state-updated-at="itemEditorPlanStateUpdatedAt"
          :plan-callbacks="itemEditorPlanCallbacks"
          :completion-notes="itemEditorCompletionNotes"
          :context-id="itemEditorContextId"
          :context-type="itemEditorContextType"
          :context-permission="itemEditorContextPermission"
          :context-callbacks="itemEditorContextCallbacks"
          :context-bound-plans="itemEditorContextBoundPlans"
          :context-bound-sequences="itemEditorContextBoundSequences"
          :context-bind-targets="itemEditorContextBindTargets"
          :context-pending-unbind-count="itemEditorPendingContextUnbinds.length"
          @close="onItemEditorClose"
          @plan-save="onPlanSave"
          @plan-apply="onPlanApply"
          @plan-done="onPlanDone"
          @plan-delete="onPlanDelete"
          @context-save="(u) => itemEditorContextId && saveContextEditor(itemEditorContextId, u)"
          @context-delete="onContextDelete"
        />
        <DockWorkspace
          :layout="dockWorkspace.layout.value"
          :focused-pane-id="dockWorkspace.focusedPaneId.value"
          :focus-request-id="dockWorkspace.focusRequestId.value"
          :revealed-pane-ids="dockWorkspace.revealedPanes.value"
          @focus-pane="onDockFocusPane"
          @activate-pane="onDockActivatePane"
          @close-pane="onDockClosePane"
          @resize-split="onDockResize"
          @reveal-pane="onDockRevealPane"
          @autohide-close="onDockAutohideClose"
          @set-dock-mode="onDockSetMode"
          @set-group-collapsed="dockWorkspace.setCollapsed"
          @move-pane="onDockMovePane"
          @reorder-tab="onDockReorderTab"
          @dock-pane-edge="onDockPaneEdge"
        />
      </div>

      <div v-if="settingsVisible" class="settings-workspace-overlay">
        <SettingsScreen
          ref="settingsPanelRef"
          :active-tab="settingsTab"
          @update:active-tab="settingsTab = $event"
          @close="onCloseSettings"
        >
          <template #default="{ activeTab }">
            <SettingsPage
              :key="activeTab"
              :title="resolveSettingsPage(activeTab).label"
              :flush="activeTab === 'tools' || activeTab === 'roles'"
              :subtitle="activeTab === 'tools' ? 'CLI tools, API tools and ComfyUI' : activeTab === 'roles' ? 'What a session may do, on top of its tool' : undefined"
            >
              <template v-if="activeTab === 'tools' || activeTab === 'roles'" #actions><ProfileChip /></template>
              <RolesPage
                v-if="activeTab === 'roles'"
                @open-tool="openToolFromRoles"
              />
              <ToolsPage
                v-else-if="activeTab === 'tools'"
                :tools="settingsTools"
                :binding-profiles="toolEditorBindingProfiles"
                :validate-name="validateCliTypeName"
                :load="loadToolForEdit"
                :save="saveTool"
                :add="onToolAdd"
                :set-provider="setToolProvider"
                :clone="onToolClone"
                :remove="onToolDelete"
                :move="onToolReorder"
                @open-roles="settingsTab = 'roles'"
              />
              <ProjectsTab
                v-else-if="activeTab === 'projects'"
                @changed="refreshSessions"
              />
              <ChipbarActionsTab
                v-else-if="activeTab === 'chipbar-actions'"
                :actions="settingsChipbarActions"
                @add="onChipbarActionAdd"
                @edit="onChipbarActionEdit"
                @delete="onChipbarActionDelete"
                @move="onChipbarActionMove"
              />
              <VoiceTab
                v-else-if="activeTab === 'voice'"
                :config="settingsVoiceConfig"
                @update-field="onVoiceUpdateField"
              />
              <McpTab
                v-else-if="activeTab === 'mcp'"
                :config="settingsMcpConfig"
                @update="onMcpUpdate"
                @generate-token="onMcpGenerateToken"
                @run-in-shell="onMcpRunInShell"
              />
              <SkillsTab
                v-else-if="activeTab === 'skills'"
                :skills="settingsSkills"
                :draft="settingsSkillDraft"
                :projects="settingsProjects"
                :body-cache="skillBodyCache"
                @select="onSkillSelect"
                @new="onSkillNew"
                @save="onSkillSave"
                @delete="onSkillDelete"
                @clone="onSkillClone"
                @clear-reviews="onSkillClearReviews"
                @reset-use-count="onSkillResetUseCount"
                @reset-all-counts="onSkillResetAllCounts"
                @load-bodies="onSkillLoadBodies"
              />
              <PeersTab
                v-else-if="activeTab === 'peers'"
              />
              <MobileTab
                v-else-if="activeTab === 'mobile'"
              />
              <ProfilesTab
                v-else-if="activeTab === 'user-profiles'"
              />
              <CliIntegrationsTab
                v-else-if="activeTab === 'cli-integrations'"
              />
              <UpdatesTab
                v-else-if="activeTab === 'updates'"
              />
              <OperatorTab
                v-else-if="activeTab === 'operator'"
              />
              <AutoMemoryTab
                v-else-if="activeTab === 'auto-memory'"
              />
              <DreamingTab
                v-else-if="activeTab === 'dreaming'"
              />
              <MqttTab
                v-else-if="activeTab === 'mqtt'"
              />
              <SessionListSettings
                v-else-if="activeTab === 'session-list'"
              />
              <ScheduledTasksTab
                v-else-if="activeTab === 'scheduled-tasks'"
                @task-created="onScheduledTaskCreated"
                @task-updated="onScheduledTaskUpdated"
                @task-cancelled="onScheduledTaskCancelled"
              />
              <BindingsTab
                v-else-if="activeTab === 'bindings'"
                :bindings="settingsBindings"
                :profiles="settingsBindingProfiles"
                :profile-id="settingsBindingProfileId"
                :addable-buttons="settingsAddableButtons"
                :sort-field="settingsBindingSortField"
                :sort-direction="settingsBindingSortDirection"
                @add-binding="onBindingAdd"
                @edit-binding="onEditBinding($event, settingsBindingProfileId)"
                @delete-binding="onBindingDelete"
                @select-profile="onBindingProfileSelect"
                @create-profile="onBindingProfileCreate"
                @rename-profile="onBindingProfileRename"
                @delete-profile="onBindingProfileDelete"
                @sort-change="onBindingSortChange"
              />
            </SettingsPage>
          </template>
        </SettingsScreen>
        </div>

      </div>

    <RecycleBinModal v-model:visible="recycleBin.modalVisible.value" />
    <PeerPairingDialog />
    <MobilePairingDialog />

    <AppModalHost
      :cli-types="state.cliTypes"
      :context-menu-target-session-id="contextMenu.sourceSessionId || null"
      :context-menu-selected-text="contextMenu.selectedText"
      :context-menu-has-selection="contextMenu.hasSelection"
      :context-menu-position="contextMenu.position"
      :context-menu-is-in-grid="contextMenuIsInGrid"
      :context-menu-group-name="contextMenuGroupName"
      :context-menu-mode="contextMenu.mode"
      :context-menu-session-flags="contextMenuSessionFlags"
      v-model:binding-editor-visible="bindingEditorVisible"
      :binding-editor-button="bindingEditorButton"
      :binding-editor-profile-name="settingsBindingProfiles.find((p) => p.id === bindingEditorProfileId)?.name ?? ''"
      :binding-editor-binding="bindingEditorBinding"
      v-model:scheduler-popup-visible="schedulerPopupVisible"
      :scheduler-popup-task-id="schedulerPopupTaskId"
      :scheduler-popup-prefill="recreatePrefill"
      @close-session="(sessionId) => void doCloseSession(sessionId)"
      @context-menu-action="onContextMenuAction"
      @dir-select="onDirPickerSelect"
      @choose-tool="(cliType) => openQuickSpawn((c, machineId) => { void onSpawn(c, machineId); }, cliType, true)"
      @binding-save="onBindingEditorSave"
      @task-created="onScheduledTaskCreated"
      @task-updated="onScheduledTaskUpdated"
      @task-cancelled="onScheduledTaskCancelled"
    />
    <FirstRunOnboarding :flow="firstRunOnboarding" />
  </div>
</template>
