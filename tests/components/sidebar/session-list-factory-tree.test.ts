/**
 * The factory tree inside the Session List: the real SessionList + SessionGroup
 * over groups built by the real buildSessionGroups, with a recording navigator
 * installed through the production seam.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';
import { buildSessionGroups } from '../../../renderer/session-groups.js';
import { installFactoryNavigator, type FactorySessionView } from '../../../renderer/factory/factory-navigator.js';
import { useFactories } from '../../../renderer/stores/factories.js';
import type { Session } from '../../../renderer/state.js';
import { factory, sampleTree } from '../../factory-test-data.js';

const CardStub = {
  props: ['session', 'factoryRow', 'depth'],
  emits: ['click', 'toggleMember'],
  template: `<div class="card" :data-id="session.id" :data-depth="depth" @click="$emit('click', session.id)">
    <span v-if="factoryRow" class="tag">{{ factoryRow.role.tag }}</span>
    <span v-if="factoryRow?.enforcement" class="warn">{{ factoryRow.enforcement }}</span>
    <button v-if="factoryRow?.collapsible" class="twisty" @click.stop="$emit('toggleMember', session.id)" />
  </div>`,
};

const IDS = ['fm', 'sm-a', 'w1', 'r1', 'sm-b', 'w2', 'adhoc'];
const sessions: Session[] = IDS.map(id => ({ id, name: id, cliType: 'claude', processId: 1, workingDir: 'X:/repo' }));

let opened: Array<[string, FactorySessionView]>;
let paneShown: number;
let uninstall: () => void;

beforeEach(() => {
  opened = [];
  paneShown = 0;
  uninstall = installFactoryNavigator({
    openSession: async (id, view) => { opened.push([id, view]); },
    showFactoryPane: async () => { paneShown++; },
  });
});
afterEach(() => uninstall());

function mountList(collapsed: string[] = [], pending = false) {
  const f = factory('f1', sampleTree(), pending
    ? { asks: [{ sessionId: 'sm-a', roleId: 'sequence-manager', question: 'Merge?', at: 1 }] }
    : {});
  const store = useFactories();
  const groups = buildSessionGroups(sessions, () => 'X:/repo', { order: [], collapsed }, [], {
    factories: [f], collapsedMembers: store.collapsed,
  });
  return mount(SessionList, {
    props: {
      hasSessions: true,
      groups,
      directories: [],
      navIndexMap: new Map<string, number>(),
      activeFocus: 'sessions',
      focusedNavItem: null,
      focusColumn: 0 as 0,
      activeSessionId: null,
      editingSessionId: null,
      sessionStates: new Map<string, string>(),
      sessionActivityLevels: new Map<string, string>(),
      artifactCounts: new Map<string, number>(),
      unreadChatCountFor: (id: string) => (id === 'sm-a' ? 3 : 0),
      workingPlanLabels: new Map<string, string>(),
      workingPlanTooltips: new Map<string, string>(),
      pendingSchedules: new Map<string, string>(),
      gridSessions: new Set<string>(),
      llmNotifications: new Map(),
      getCliDisplayName: (id: string) => id,
      resolveGroupDisplayName: (p: string) => p,
      sessionShortcutMap: new Map<string, number>(),
    },
    global: { stubs: { SessionCard: CardStub } },
  });
}

describe('Session List factory tree', () => {
  it('renders members in tree order with depth and role tags, ADHOC included', () => {
    const w = mountList();
    const cards = w.findAll('.card');
    expect(cards.map(c => [c.attributes('data-id'), c.attributes('data-depth'), c.find('.tag').text()])).toEqual([
      ['fm', '0', 'FM'], ['sm-a', '1', 'SM'], ['w1', '2', 'W'], ['r1', '2', 'R'], ['sm-b', '1', 'SM'], ['w2', '2', 'W'], ['adhoc', '0', 'ADHOC'],
    ]);
  });

  it('opens Chat for a manager and the normal session switch for a worker', async () => {
    const w = mountList();
    await w.get('[data-id="sm-a"]').trigger('click');
    await w.get('[data-id="w1"]').trigger('click');
    expect(opened).toEqual([['sm-a', 'chat']]);
    expect(w.emitted('sessionClick')).toEqual([['w1']]);
  });

  it('the factory name opens the Factory pane without collapsing', async () => {
    const w = mountList();
    // The header shows the factory's name, never its internal nav key (factory:<id>).
    expect(w.get('.group-name-link').text()).toBe('factory-f1');
    await w.get('.group-name-link').trigger('click');
    await Promise.resolve();
    expect(useFactories().selectedId).toBe('f1');
    expect(paneShown).toBe(1);
    expect(w.emitted('toggleGroupCollapse')).toBeUndefined();
  });

  it('the header toggles collapse and navigates nowhere', async () => {
    const w = mountList();
    await w.get('.group-header').trigger('click');
    expect(w.emitted('toggleGroupCollapse')).toEqual([['factory:f1']]);
    expect(opened).toEqual([]);
    expect(paneShown).toBe(0);
  });

  it('a manager twisty collapses its subtree in the store, without opening anything', async () => {
    const w = mountList();
    await w.get('[data-id="sm-a"] .twisty').trigger('click');
    expect(useFactories().collapsed.has('sm-a')).toBe(true);
    expect(opened).toEqual([]);
  });

  it('collapsed: header only, with the amber reminder that opens the asker Chat', async () => {
    const w = mountList(['factory:f1'], true);
    expect(w.findAll('.card')).toHaveLength(0);
    const reminder = w.get('.group-pending');
    expect(reminder.text()).toBe('💬 sm-a: Merge? (3)');
    await reminder.trigger('click');
    expect(opened).toEqual([['sm-a', 'chat']]);
  });

  it('no reminder while expanded', () => {
    expect(mountList([], true).find('.group-pending').exists()).toBe(false);
  });
});
