/**
 * Pane wrapper tests.
 *
 * These wrappers are the seam between the docking shell and the existing views:
 * they must render their underlying component and forward exactly the events the
 * shell used to handle inline. Children are stubbed because the wrapper — not the
 * view — is the unit under test; the views keep their own suites.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { nextTick, ref, type Ref } from 'vue';

import PlanScreenPane from '../../../renderer/components/dock/PlanScreenPane.vue';
import ArtifactsPane from '../../../renderer/components/dock/ArtifactsPane.vue';

import PlanScreen from '../../../renderer/components/panels/PlanScreen.vue';
import ArtifactViewer from '../../../renderer/components/panels/ArtifactViewer.vue';

import { HELM_PANE_CONTEXT, type HelmPaneContext } from '../../../renderer/dock-pane-context.js';
import { sessionsState } from '../../../renderer/screens/sessions-state.js';
import { appState } from '../../../renderer/stores/app.js';

interface Fake {
  context: HelmPaneContext;
  terminalContainerRef: Ref<HTMLElement | null>;
}

function makeContext(): Fake {
  const terminalContainerRef = ref<HTMLElement | null>(null);
  const sidebar = {
    spawnCollapsed: ref(false),
    plannerCollapsed: ref(false),
    schedulerCollapsed: ref(false),
    historyModalVisible: ref(false),
    getSortField: () => 'name',
    getSortDirection: () => 'asc',
    onSortChange: vi.fn(),
    onSessionClick: vi.fn(),
    onSessionRename: vi.fn(),
    onCommitRename: vi.fn(),
    onCancelRename: vi.fn(),
    onRequestClose: vi.fn(),
    onSessionStateChange: vi.fn(),
    onGroupToggleCollapse: vi.fn(),
    onShowPlans: vi.fn(),
    onCancelSchedule: vi.fn(),
    toggleSpawnCollapse: vi.fn(),
    togglePlannerCollapse: vi.fn(),
    toggleSchedulerCollapse: vi.fn(),
    openSchedulerPopup: vi.fn(),
    openSchedulerHistory: vi.fn(),
    recreateFromHistory: vi.fn(),
    deleteScheduledTask: vi.fn(),
    onSpawn: vi.fn(),
  };
  const planWorkspace = {
    onPlanPopOut: vi.fn(),
    onToggleTypeFilter: vi.fn(),
    onToggleStatusFilter: vi.fn(),
    onResetFilters: vi.fn(),
    onToggleHasAttachmentFilter: vi.fn(),
    onToggleRelatedFocus: vi.fn(),
  };
  const context = {
    terminalContainerRef,
    sidebar,
    planWorkspace,
    groups: {
      newGroup: vi.fn(),
      newGroupWithSession: vi.fn(),
      rename: vi.fn(),
      close: vi.fn(),
      addSession: vi.fn(),
      removeSession: vi.fn(),
    },
    showArtifactsForSession: vi.fn(),
  } as unknown as HelmPaneContext;
  return { context, terminalContainerRef };
}

function mountPane(component: unknown, context: HelmPaneContext) {
  return mount(component as any, {
    shallow: true,
    global: {
      plugins: [createPinia()],
      provide: { [HELM_PANE_CONTEXT as symbol]: context },
      stubs: { DockPaneBody: false },
    },
  });
}

let fake: Fake;

beforeEach(() => {
  fake = makeContext();
  appState.activeSessionId = null;
  appState.sessions = [];
  appState.projects = [];
  sessionsState.cliTypes = [];
  sessionsState.directories = [];
  // groups/navList are derived getters on the store — they follow from sessions.
  (window as any).gamepadCli = {
    planList: vi.fn().mockResolvedValue([]),
    planDeps: vi.fn().mockResolvedValue([]),
    planSequenceList: vi.fn().mockResolvedValue([]),
    planAttachmentHasAny: vi.fn().mockResolvedValue({}),
    configGetPlanFilters: vi.fn().mockResolvedValue({}),
    configSetPlanFilters: vi.fn().mockResolvedValue(undefined),
  };
});

describe('pane wrappers render their view', () => {
  // On rehydrate the active session id is restored before the session list
  // carries workingDir, so a watcher on the id alone binds null and never
  // rebinds — the canvas stays empty until an unrelated session is opened.
  it('PlanScreenPane binds once workingDir arrives after the session id', async () => {
    appState.activeSessionId = 's-hydrating';
    appState.sessions = [];
    const wrapper = mountPane(PlanScreenPane, fake.context);
    await nextTick();
    expect(wrapper.findComponent(PlanScreen).props('dirPath')).toBe('');

    appState.sessions = [{ id: 's-hydrating', workingDir: 'X:/rehydrated' }] as any;
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(wrapper.findComponent(PlanScreen).props('dirPath')).toBe('X:/rehydrated');
  });

  it('PlanScreenPane does not refetch when the session list is replaced with equal values', async () => {
    appState.activeSessionId = 's-1';
    appState.sessions = [{ id: 's-1', workingDir: 'X:/one' }] as any;
    const wrapper = mountPane(PlanScreenPane, fake.context);
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 0));
    const callsAfterMount = (window as any).gamepadCli.planList.mock.calls.length;

    appState.sessions = [{ id: 's-1', workingDir: 'X:/one' }] as any;
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(wrapper.findComponent(PlanScreen).props('dirPath')).toBe('X:/one');
    expect((window as any).gamepadCli.planList.mock.calls.length).toBe(callsAfterMount);
  });

  it('session-scoped panes follow the same selected session after a switch', async () => {
    appState.sessions = [
      { id: 's-1', workingDir: 'X:/one' },
      { id: 's-2', workingDir: 'X:/two' },
    ] as any;
    appState.activeSessionId = 's-1';
    const plan = mountPane(PlanScreenPane, fake.context);
    const artifacts = mountPane(ArtifactsPane, fake.context);

    appState.activeSessionId = 's-2';
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(plan.findComponent(PlanScreen).props('dirPath')).toBe('X:/two');
    expect(artifacts.findComponent(ArtifactViewer).props('sessionId')).toBe('s-2');
    expect(appState.activeSessionId).toBe('s-2');
  });
});

