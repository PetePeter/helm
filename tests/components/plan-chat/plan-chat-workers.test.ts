/**
 * What a huddle's workers have instead of a card of their own: the real conversation, stores and menus.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import PlanConversation from '../../../renderer/components/plan-chat/PlanConversation.vue';
import { HELM_PANE_CONTEXT } from '../../../renderer/dock-pane-context.js';
import { installFactoryNavigator } from '../../../renderer/factory/factory-navigator.js';
import { setTerminalManager } from '../../../renderer/runtime/terminal-provider.js';
import { state } from '../../../renderer/state.js';
import { useChatStore } from '../../../renderer/stores/chat.js';
import { setItemEditorCloser } from '../../../renderer/stores/item-editor-registry.js';
import { useLlmNotificationsStore } from '../../../renderer/stores/llmNotifications.js';
import { closeConfirm, contextMenu, hideContextMenu } from '../../../renderer/stores/modal-bridge.js';
import type { ChatJournalEntry } from '../../../src/mobile/mobile-chat-journal.js';

const members = [
  { sessionId: 'a', name: 'Alpha', colour: 1, lead: true, activity: 'active' },
  { sessionId: 'b', name: 'Beta', colour: 2, lead: false, activity: 'idle' },
];
let did: string[];
let hear: (entry: ChatJournalEntry) => void;
let wrapper: VueWrapper;
let uninstall: () => void;

const box = (name: string) => wrapper.findAll('.plan-chat-member-box').find(el => el.get('.plan-chat-member__name').text() === name)!;
const pick = (name: string) => box(name).get('.plan-chat-member').trigger('click');
const press = async (name: string, button: string) => {
  await box(name).findAll('button').find(el => el.text() === button)!.trigger('click');
  await flushPromises();
};

async function open(): Promise<void> {
  wrapper = mount(PlanConversation, {
    attachTo: document.body,
    props: { planId: 'p1' },
    global: { provide: { [HELM_PANE_CONTEXT as symbol]: {
      sidebar: { onRequestClose: (id: string, name: string) => did.push(`close ${id} ${name}`), onCancelSchedule: (id: string) => did.push(`unschedule ${id}`) },
      showArtifactsForSession: (id: string) => did.push(`artifacts ${id}`),
    } }, stubs: { TerminalPane: { props: ['sessionId'], template: '<div class="terminal">{{ sessionId }}</div>', methods: { focus() {} } } } },
  });
  await flushPromises();
}

describe('workers in the conversation', () => {
  beforeEach(async () => {
    localStorage.clear();
    did = [];
    (window as any).gamepadCli = {
      planChatRead: async () => structuredClone({ ok: true, plan: { id: 'p1', title: 'T', status: 'coding', open: true }, members, entries: [], more: false }),
      planChatNotebook: async () => ({ ok: true, plan: { id: 'p1', title: 'T', status: 'coding', open: true }, open: [], facts: [], deadEnds: [], other: [] }),
      onPlanChatChanged: () => () => {},
      chatHistory: async () => [],
      onChatEntry: (listener: typeof hear) => { hear = listener; return () => {}; },
    };
    setTerminalManager({} as never);
    setItemEditorCloser(() => did.push('editor closed'));
    uninstall = installFactoryNavigator({ openSession: async (id, view) => { did.push(`${view} ${id}`); }, showFactoryPane: async () => {} });
    state.sessions = members.map(({ sessionId, name }) => ({ id: sessionId, name, cliType: 'claude', processId: 1 }));
    state.sessionStates.clear();
    await useChatStore().start(['a', 'b']);
  });
  afterEach(() => {
    wrapper.unmount();
    useChatStore().stop();
    uninstall();
    hideContextMenu();
    setTerminalManager(null);
    state.sessions = [];
    state.artifactCounts.clear();
  });

  it('shows a worker at an open permission prompt as waiting, only while it is open', async () => {
    await open();
    const block = async (blockedOn?: 'choice-prompt') => {
      state.sessions = state.sessions.map(session => session.id === 'b' ? { ...session, blockedOn } : session);
      await flushPromises();
    };
    await block('choice-prompt');
    expect(box('Beta').text()).toContain('⏳ Waiting');
    expect(box('Alpha').text()).not.toContain('Waiting');
    await block();
    expect(box('Beta').text()).not.toContain('Waiting');
  });

  it('shows which worker waits and which has messages of its own; answers on screen are read', async () => {
    state.sessionStates.set('b', 'waiting');
    await open();
    let seq = 0;
    const say = (sessionId: string, planId?: string) => hear({ seq: ++seq, record: { sessionId, sessionName: sessionId, text: 'x', at: seq, ...(planId ? { planId } : {}) } });
    say('a', 'p1');
    say('b', 'p1');
    say('b');
    await flushPromises();
    expect(box('Beta').text()).toContain('⏳ Waiting');
    expect(box('Alpha').text()).not.toContain('Waiting');
    expect(box('Beta').get('.session-chat-unread').text()).toBe('1 new');
    expect(box('Alpha').find('.session-chat-unread').exists()).toBe(false);

    // Behind the terminal the conversation is not on screen.
    await pick('Alpha');
    await press('Alpha', 'Terminal');
    say('a', 'p1');
    await flushPromises();
    expect(box('Alpha').get('.session-chat-unread').text()).toBe('1 new');
  });

  it('opens the terminal, own chat, menu and close of the picked worker, and of no other', async () => {
    await open();
    expect(wrapper.find('.plan-chat-member__actions').exists()).toBe(false);
    await pick('Beta');
    expect(wrapper.findAll('.plan-chat-member__actions')).toHaveLength(1);

    await press('Beta', 'Close');
    expect(did).toEqual(['close b Beta']);
    await press('Beta', 'Actions');
    expect(contextMenu).toMatchObject({ visible: true, mode: 'session', sourceSessionId: 'b' });
    await press('Beta', 'Terminal');
    expect(wrapper.get('.terminal').text()).toBe('b');
    did = [];
    await press('Beta', 'Own chat');
    expect(did).toEqual(['editor closed', 'chat b']);
  });

  it('has the focus back when the close dialog goes, so Esc reaches the plan editor', async () => {
    await open();
    await pick('Beta');
    closeConfirm.visible = true;
    // The dialog takes the focus away from what is behind it.
    (document.activeElement as HTMLElement).blur();
    await flushPromises();
    closeConfirm.visible = false;
    await flushPromises();
    expect(wrapper.element.contains(document.activeElement)).toBe(true);
  });

  it('opens a worker\'s notifications and artifacts', async () => {
    useLlmNotificationsStore().add({ sessionId: 'b', title: 'Failed', content: 'The build broke' });
    state.artifactCounts.set('b', 2);
    await open();
    expect(box('Alpha').find('.session-notify-chip').exists()).toBe(false);
    await box('Beta').get('.session-notify-chip').trigger('click');
    expect(box('Beta').text()).toContain('The build broke');
    await box('Beta').get('.session-artifact-entry').trigger('click');
    expect(did).toEqual(['editor closed', 'artifacts b']);
    useLlmNotificationsStore().dismissSession('b');
  });

  it('offers none of it in a window without the sessions', async () => {
    setTerminalManager(null);
    await open();
    await pick('Beta');
    expect(wrapper.find('.plan-chat-member__actions').exists()).toBe(false);
  });
});
