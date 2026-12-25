/**
 * A huddle in the session list: the real stores, groups and gamepad code over a fake factory feed.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import SessionList from '../renderer/components/sidebar/SessionList.vue';
import { state } from '../renderer/state.js';
import { sessionsState } from '../renderer/stores/sessions-screen.js';
import { watchNavListRebuild } from '../renderer/composables/useAppBootstrap.js';
import { useNavigationStore } from '../renderer/stores/navigation.js';
import { useChatStore } from '../renderer/stores/chat.js';
import { usePlanChatStore } from '../renderer/stores/plan-chat.js';
import { useLlmNotificationsStore } from '../renderer/stores/llmNotifications.js';
import { setPlanEditorOpener } from '../renderer/stores/chip-bar.js';
import { setItemEditorVisibilityChecker } from '../renderer/stores/item-editor-registry.js';
import { closeConfirm, formModal } from '../renderer/stores/modal-bridge.js';
import { setFactorySource, useFactories } from '../renderer/stores/factories.js';
import { bridgeFactorySource, createFactorySource } from '../renderer/factory/factory-source.js';
import { handleSessionsScreenButton, getTabCycleSessionIds, syncSessionHighlight } from '../renderer/screens/sessions.js';
import { startRename } from '../renderer/sidebar/session-services.js';
import { buildSessionShortcutMap } from '../renderer/utils/session-shortcut-map.js';
import { huddleHasKeys } from '../renderer/plans/huddle-item.js';
import { ACTIVITY_COLORS } from '../renderer/state-colors.js';
import type { ChatJournalEntry } from '../src/mobile/mobile-chat-journal.js';
import type { HuddleRecord } from '../src/types/factory.js';
import { factory, member } from './factory-test-data.js';

const PLAN = { planId: 'plan-1', plan: 'P-7', title: 'Fix the link' };
const IDS = ['fm', 'sm', 'w1', 'other', 'w2', 'w3', 'last'];
const LEAD = { factoryBranch: 'P-7-fix' };

let huddles: HuddleRecord[];
let chatEntry: (entry: ChatJournalEntry) => void;
let opened: string[];
let editorOpen: boolean;
let wrapper: VueWrapper | null = null;

const workers = ['w1', 'other', 'w2', 'w3', 'last'].map(id => member(id, 'worker'));
const status = () => ({ factories: [factory('f1', [member('fm', 'factory-manager', [member('sm', 'sequence-manager', workers)])], {
  huddles: huddles.map(huddle => ({ ...huddle, lead: huddle.sessionIds[0]!, workers: huddle.sessionIds.length })),
})] });

async function huddleOf(...sessionIds: string[]): Promise<void> {
  huddles = sessionIds.length ? [{ ...PLAN, sessionIds }] : [];
  await useFactories().refresh();
}

const rows = () => sessionsState.navList.filter(item => item.type !== 'group-header').map(item => item.id);
const focusOn = (id: string) => {
  sessionsState.activeFocus = 'sessions';
  sessionsState.sessionsFocusIndex = sessionsState.navList.findIndex(item => item.id === id);
  useNavigationStore().captureCurrentFocus();
};
const focused = () => sessionsState.navList[sessionsState.sessionsFocusIndex]?.id;

beforeEach(async () => {
  localStorage.clear();
  opened = [];
  editorOpen = false;
  (window as any).gamepadCli = {
    chatHistory: async () => [],
    onChatEntry: (listener: typeof chatEntry) => { chatEntry = listener; return () => {}; },
    planGetItem: async (id: string) => ({ id, title: PLAN.title, status: 'coding' }),
    configGetChipbarActions: async () => ({ actions: [] }),
    sessionTodoList: async () => [],
  };
  setFactorySource(createFactorySource({ factoryStatus: async () => status(), factoryUpdate: async () => undefined, onFactoryChanged: () => () => {} }));
  setPlanEditorOpener((_sessionId, plan) => { opened.push(plan.id); editorOpen = true; });
  setItemEditorVisibilityChecker(() => editorOpen);
  state.sessions = IDS.map(id => ({ id, name: `Name ${id}`, cliType: 'claude', processId: 1, workingDir: 'X:/repo', ...(id === 'w1' ? LEAD : {}) }));
  state.activeSessionId = 'other';
  state.sessionStates.clear();
  state.sessionActivityLevels.clear();
  sessionsState.cardColumn = 0;
  usePlanChatStore().endOpenTab();
  await huddleOf('w1', 'w2', 'w3');
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  setFactorySource(bridgeFactorySource);
  state.sessions = [];
  state.activeSessionId = null;
  closeConfirm.visible = false;
  formModal.visible = false;
});

describe('huddle in the list', () => {
  it('is one item at the place of its lead, and cards again when one worker is left', async () => {
    expect(rows()).toEqual(['fm', 'sm', 'plan-1', 'other', 'last']);
    await huddleOf('w2', 'w1');
    expect(rows()).toEqual(['fm', 'sm', 'other', 'plan-1', 'w3', 'last']);
    // The session list can know it before main's next answer.
    state.sessions = state.sessions.filter(session => session.id !== 'w2');
    expect(rows()).toEqual(['fm', 'sm', 'w1', 'other', 'w3', 'last']);
  });

  it('leaves sessions that only share a plan apart', async () => {
    await huddleOf();
    state.workingPlanClaims.set('w1', { sessionClaims: [{ sessionId: 'w1', claimedAt: 1 }, { sessionId: 'w2', claimedAt: 2 }] });
    expect(rows()).toEqual(IDS);
    state.workingPlanClaims.clear();
  });

  it('is folded away with its manager', () => {
    useFactories().toggleCollapsed('sm');
    expect(rows()).toEqual(['fm', 'sm']);
    useFactories().toggleCollapsed('sm');
  });

  it('has one Ctrl+N slot, and Ctrl+Tab never lands on one of its workers', () => {
    expect([...buildSessionShortcutMap(sessionsState.navList, new Set())]).toEqual([['fm', 1], ['sm', 2], ['plan-1', 3], ['other', 4], ['last', 5]]);
    expect(getTabCycleSessionIds()).toEqual(['fm', 'sm', 'other', 'last']);
  });
});

describe('selecting a huddle', () => {
  it('is one stop for the D-pad, which passes without opening; A opens it on the conversation', async () => {
    const activate = vi.spyOn(useNavigationStore(), 'activateSession').mockImplementation(sessionId => ({ kind: 'local-terminal', sessionId }));
    focusOn('sm');
    handleSessionsScreenButton('DPadDown');
    expect(focused()).toBe('plan-1');
    await flushPromises();
    expect(opened).toEqual([]);
    expect(activate).not.toHaveBeenCalled();
    handleSessionsScreenButton('DPadDown');
    expect(focused()).toBe('other');

    handleSessionsScreenButton('DPadUp');
    usePlanChatStore().setTab('details');
    handleSessionsScreenButton('A');
    await flushPromises();
    expect(opened).toEqual(['plan-1']);
    expect(usePlanChatStore().tab).toBe('conversation');
    // Closing the editor: back on the item, and the user's own tab was not changed.
    usePlanChatStore().endOpenTab();
    expect(usePlanChatStore().tab).toBe('details');
    expect(focused()).toBe('plan-1');
    activate.mockRestore();
  });

  it('does not leave the next plan on the conversation when the editor did not open', async () => {
    usePlanChatStore().setTab('details');
    setPlanEditorOpener(() => {});
    focusOn('plan-1');
    handleSessionsScreenButton('A');
    await flushPromises();
    expect(usePlanChatStore().tab).toBe('details');
  });

  it('never closes, or acts on, a session from the item', () => {
    const close = vi.fn();
    focusOn('plan-1');
    // Right would reach a card's close button.
    for (let i = 0; i < 4; i++) handleSessionsScreenButton('DPadRight', close);
    expect(sessionsState.cardColumn).toBe(0);
    // Consumed, so no binding of the session shown elsewhere fires.
    for (const button of ['X', 'Y', 'B', 'LeftBumper', 'RightTrigger']) expect(handleSessionsScreenButton(button, close)).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(closeConfirm.visible).toBe(false);

    // What Ctrl+Shift+W and Alt+N ask first.
    expect(huddleHasKeys('sessions')).toBe(true);
    expect(huddleHasKeys('terminal')).toBe(false);
    focusOn('other');
    expect(huddleHasKeys('sessions')).toBe(false);
  });

  it('keeps the selection through a new lead, the end of the huddle, and its start', async () => {
    focusOn('plan-1');
    await huddleOf('w3', 'w2');
    useNavigationStore().onNavListRebuilt();
    expect(focused()).toBe('plan-1');

    focusOn('plan-1');
    state.sessions = state.sessions.filter(session => session.id !== 'w3');
    await huddleOf();
    useNavigationStore().onNavListRebuilt();
    expect(focused()).toBe('w2');

    await huddleOf('w1', 'w2');
    useNavigationStore().onNavListRebuilt();
    expect(focused()).toBe('plan-1');
  });

  it('ends on the worker that joined after the item was selected', async () => {
    const stop = watchNavListRebuild();
    await huddleOf('w1', 'w2');
    await flushPromises();
    focusOn('plan-1');
    await huddleOf('w1', 'w2', 'w3');
    await flushPromises();
    state.sessions = state.sessions.filter(session => session.id !== 'w1' && session.id !== 'w2');
    await huddleOf();
    await flushPromises();
    expect(focused()).toBe('w3');
    stop();
  });

  it('is what a worker opened on its own is shown at', () => {
    syncSessionHighlight('w2');
    expect(focused()).toBe('plan-1');
  });

  it('renames a worker in a form: it has no card to type in', () => {
    startRename('w2');
    expect(sessionsState.editingSessionId).toBeNull();
    expect(formModal.visible).toBe(true);
    expect(formModal.fields[0]).toMatchObject({ defaultValue: 'Name w2' });
  });
});

describe('what the item tells', () => {
  function mountList(): VueWrapper {
    return mount(SessionList, {
      props: {
        hasSessions: true, groups: sessionsState.groups as never, directories: [], navIndexMap: new Map(), activeFocus: 'sessions',
        focusedNavItem: null, focusColumn: 0 as const, activeSessionId: null, editingSessionId: null,
        sessionStates: state.sessionStates, sessionActivityLevels: state.sessionActivityLevels, artifactCounts: new Map(),
        workingPlanLabels: new Map(), workingPlanTooltips: new Map(), pendingSchedules: new Map(), gridSessions: new Set<string>(),
        llmNotifications: new Map(), getCliDisplayName: (c: string) => c, resolveGroupDisplayName: (p: string) => p, sessionShortcutMap: new Map(),
      },
    });
  }
  const card = () => wrapper!.get('[data-huddle-id="plan-1"]');
  let seq = 0;
  const say = (sessionId: string, planId?: string) =>
    chatEntry({ seq: ++seq, record: { sessionId, sessionName: sessionId, text: 'x', at: seq, ...(planId ? { planId } : {}) } });

  it('shows the plan, the size, a green dot when one works, and no card of a worker', async () => {
    state.sessionActivityLevels.set('w3', 'active');
    wrapper = mountList();
    expect(card().text()).toContain('Fix the link');
    expect(card().text()).toContain('Huddle, 3 workers');
    const dot = card().get('.context-ring__dot').element as HTMLElement;
    const green = document.createElement('i');
    green.style.background = ACTIVITY_COLORS.active!;
    expect(dot.getAttribute('style')).toContain(green.style.background);
    expect(wrapper.find('[data-session-id="w1"]').exists()).toBe(false);
    await card().trigger('click');
    await flushPromises();
    expect(opened).toEqual(['plan-1']);
  });

  it('names the worker that waits, is frozen or is out of quota, and counts notifications', () => {
    state.sessionStates.set('w2', 'waiting');
    state.sessions = state.sessions.map(session => session.id === 'w3'
      ? { ...session, frozen: true, quotaUsage: { weekly: { usedPercent: 100, resetsAtEpochMs: Date.now() + 60_000 } } as never } : session);
    useLlmNotificationsStore().add({ sessionId: 'w3', title: 'Failed', content: 'The build broke' });
    wrapper = mountList();
    expect(wrapper.findAll('.huddle-card__alert').map(alert => alert.text())).toEqual(['⏳ Waiting: Name w2', '⛔ Out of quota: Name w3', '❄️ Frozen: Name w3']);
    expect(card().get('.session-notify-chip').text()).toBe('🔔1');
    useLlmNotificationsStore().dismissSession('w3');
  });

  it('names the worker at an open prompt, only while it is open', async () => {
    const blocked = (blockedOn?: 'choice-prompt') => {
      state.sessions = state.sessions.map(session => session.id === 'w2' ? { ...session, blockedOn } : session);
    };
    blocked('choice-prompt');
    wrapper = mountList();
    expect(wrapper.findAll('.huddle-card__alert').map(alert => alert.text())).toEqual(['⏳ Waiting: Name w2']);
    blocked();
    await wrapper.setProps({ groups: sessionsState.groups } as never);
    expect(wrapper.findAll('.huddle-card__alert')).toEqual([]);
  });

  it('tells workers with Helm\'s own long names apart', () => {
    state.sessions = state.sessions.map(session => session.id === 'w1' ? { ...session, name: 'P-7 Fix the link' }
      : session.id === 'w2' ? { ...session, name: 'P-7 Fix the link (huddle 2)' } : session);
    wrapper = mountList();
    expect(card().get('.huddle-card__names').text()).toBe('P-7, P-7 (huddle 2), Name w3');
    state.sessionStates.set('w2', 'waiting');
    wrapper.unmount();
    wrapper = mountList();
    expect(card().get('.huddle-card__alert').text()).toBe('⏳ Waiting: P-7 (huddle 2)');
  });

  it('adds up unread messages; reading the conversation clears its answers and nothing else', async () => {
    const chat = useChatStore();
    await chat.start(IDS);
    wrapper = mountList();
    say('w1', 'plan-1');
    say('w1');
    say('w2', 'plan-1');
    say('w2', 'plan-2');
    say('other');
    await flushPromises();
    expect(card().get('.session-chat-unread').text()).toBe('4 new');

    chat.setViewedPlan('plan-1');
    say('w3', 'plan-1');
    await flushPromises();
    expect(card().get('.session-chat-unread').text()).toBe('2 new');
    expect(['w1', 'w2', 'w3'].map(chat.unreadCountFor)).toEqual([1, 1, 0]);

    // Its own chat clears what is left of that worker.
    chat.setViewedPlan(null);
    chat.setViewedSession('w1');
    chat.setViewedSession('w2');
    chat.setViewedSession(null);
    await flushPromises();
    expect(card().find('.session-chat-unread').exists()).toBe(false);
    say('w3', 'plan-1');
    await flushPromises();
    expect(card().get('.session-chat-unread').text()).toBe('1 new');
    chat.stop();
  });
});
