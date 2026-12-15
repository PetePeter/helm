/**
 * FactoryPane.vue — the real pane over a fake bridge and the real stores.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import FactoryPane from '../../../renderer/components/dock/FactoryPane.vue';
import { useAppStore } from '../../../renderer/stores/app.js';
import { setFactorySource, useFactories } from '../../../renderer/stores/factories.js';
import { contextMenu } from '../../../renderer/stores/modal-bridge.js';
import { installFactoryNavigator, type FactoryNavigator } from '../../../renderer/factory/factory-navigator.js';
import { createFactorySource, type FactoryBridge } from '../../../renderer/factory/factory-source.js';
import type { FactoryStatus } from '../../../src/types/factory.js';
import { factory, member, sampleTree } from '../../factory-test-data.js';

const STATUS: FactoryStatus = {
  factories: [factory('f1', sampleTree(), {
    name: 'ux-fix',
    targetBranch: 'wip/ux',
    maxWorkers: 3,
    workerCount: 2,
    intakeCount: 2,
    pushToRemote: true,
    pending: { sessionId: 'sm-a', roleId: 'sequence-manager', question: 'Merge order?', at: 1 },
  })],
};

let opened: Array<[string, string]>;
let uninstall: () => void;
let wrapper: VueWrapper | undefined;
let bridge: FactoryBridge;
let update: ReturnType<typeof vi.fn>;

function seedSessions(): void {
  const { state } = useAppStore();
  for (const id of ['fm', 'sm-a', 'sm-b', 'w1', 'r1', 'w2', 'adhoc']) {
    state.sessions.push({ id, name: `live-${id}`, cliType: 'claude', processId: 1 });
  }
  state.sessionActivityLevels.set('w1', 'active');
}

beforeEach(() => {
  opened = [];
  update = vi.fn(async () => ({ ok: true }));
  bridge = { factoryStatus: async () => STATUS, factoryUpdate: update, onFactoryChanged: () => () => {} };
  setFactorySource(createFactorySource(bridge));
  const navigator: FactoryNavigator = {
    openSession: async (sessionId, view) => { opened.push([sessionId, view]); },
    showFactoryPane: async () => {},
  };
  uninstall = installFactoryNavigator(navigator);
  seedSessions();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  uninstall();
  useFactories().stop();
  const { state } = useAppStore();
  state.sessions.splice(0, state.sessions.length);
  state.sessionActivityLevels.clear();
  contextMenu.visible = false;
});

async function mountPane(): Promise<VueWrapper> {
  wrapper = mount(FactoryPane, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

const rowFor = (w: VueWrapper, sessionId: string) => w.find(`[data-focus-id="member:${sessionId}"]`);

describe('FactoryPane', () => {
  it('renders the header facts and the tree in reading order', async () => {
    const w = await mountPane();
    const header = w.find('.factory-head').text();
    expect(header).toContain('ux-fix');
    expect(header).toContain('wip/ux');
    expect(header).toContain('2/3');
    expect(header).toContain('on');
    expect(w.findAll('[role="treeitem"]').map(row => row.attributes('data-focus-id'))).toEqual([
      'member:fm', 'member:sm-a', 'member:w1', 'member:r1', 'member:sm-b', 'member:w2', 'member:adhoc',
    ]);
    expect(rowFor(w, 'w1').text()).toContain('live-w1');
  });

  it('opens Chat, never the terminal, when a manager row is clicked; workers open the terminal', async () => {
    const w = await mountPane();
    await rowFor(w, 'fm').trigger('click');
    await rowFor(w, 'sm-b').trigger('click');
    await rowFor(w, 'w1').trigger('click');
    await rowFor(w, 'adhoc').trigger('click');
    expect(opened).toEqual([['fm', 'chat'], ['sm-b', 'chat'], ['w1', 'terminal'], ['adhoc', 'terminal']]);
  });

  it('gives every row explicit terminal and chat buttons that do not trigger the row click', async () => {
    const w = await mountPane();
    await w.find('[data-focus-id="member:fm:terminal"]').trigger('click');
    await w.find('[data-focus-id="member:w1:chat"]').trigger('click');
    expect(opened).toEqual([['fm', 'terminal'], ['w1', 'chat']]);
  });

  it('shows the pending question and opens the ASKER\'s chat', async () => {
    const w = await mountPane();
    const banner = w.find('.factory-ask');
    expect(banner.text()).toContain('live-sm-a');
    expect(banner.text()).toContain('Merge order?');
    await banner.trigger('click');
    expect(opened).toEqual([['sm-a', 'chat']]);
  });

  it('opens a row from Enter or Space on the row itself, but not from a key pressed on its buttons', async () => {
    const w = await mountPane();
    await rowFor(w, 'w1').trigger('keydown', { key: 'Enter' });
    await rowFor(w, 'sm-a').trigger('keydown', { key: ' ' });
    await w.find('[data-focus-id="member:w1:chat"]').trigger('keydown', { key: 'Enter' });
    expect(opened).toEqual([['w1', 'terminal'], ['sm-a', 'chat']]);
  });

  it('costs one D-pad stop per row: a row\'s twisty and icons join the focus order only while focus is inside it', async () => {
    const w = await mountPane();
    const focusOrder = () => w.findAll('.focusable').map(el => el.attributes('data-focus-id') ?? el.attributes('aria-label') ?? el.classes().join('.'));
    const idle = focusOrder().filter(id => id?.startsWith('member:'));
    expect(idle).toEqual(['member:fm', 'member:sm-a', 'member:w1', 'member:r1', 'member:sm-b', 'member:w2', 'member:adhoc']);

    await rowFor(w, 'sm-a').trigger('focusin');
    const focused = focusOrder().filter(id => id?.startsWith('member:'));
    expect(focused).toEqual([
      'member:fm',
      'member:sm-a', 'member:sm-a:toggle', 'member:sm-a:terminal', 'member:sm-a:chat', 'member:sm-a:menu',
      'member:w1', 'member:r1', 'member:sm-b', 'member:w2', 'member:adhoc',
    ]);

    // Focus moving onto one of its own buttons keeps them reachable; leaving the row drops them.
    await rowFor(w, 'sm-a').trigger('focusout', { relatedTarget: w.find('[data-focus-id="member:sm-a:chat"]').element });
    expect(focusOrder().filter(id => id?.startsWith('member:sm-a:'))).toHaveLength(4);
    await rowFor(w, 'sm-a').trigger('focusout', { relatedTarget: rowFor(w, 'w1').element });
    expect(focusOrder().filter(id => id?.startsWith('member:'))).toEqual(idle);
  });

  it('collapses a manager subtree from its twisty without opening the session', async () => {
    const w = await mountPane();
    await w.find('[data-focus-id="member:sm-a:toggle"]').trigger('click');
    expect(w.findAll('[role="treeitem"]').map(row => row.attributes('data-focus-id'))).toEqual([
      'member:fm', 'member:sm-a', 'member:sm-b', 'member:w2', 'member:adhoc',
    ]);
    expect(rowFor(w, 'sm-a').text()).toContain('2 hidden');
    expect(opened).toEqual([]);
  });

  it('opens the shared session menu from the kebab and from right-click, for any role', async () => {
    const w = await mountPane();
    for (const id of ['fm', 'w1', 'adhoc']) {
      contextMenu.visible = false;
      await w.find(`[data-focus-id="member:${id}:menu"]`).trigger('click');
      expect(contextMenu).toMatchObject({ visible: true, mode: 'session', sourceSessionId: id });
    }
    contextMenu.visible = false;
    await rowFor(w, 'r1').trigger('contextmenu');
    expect(contextMenu).toMatchObject({ visible: true, mode: 'session', sourceSessionId: 'r1' });
    expect(opened).toEqual([]);
  });

  it('dims a member whose session is gone and offers no actions for it', async () => {
    const { state } = useAppStore();
    state.sessions.splice(state.sessions.findIndex(s => s.id === 'w2'), 1);
    const w = await mountPane();
    const row = rowFor(w, 'w2');
    expect(row.text()).toContain('not running');
    expect(row.find('[data-focus-id="member:w2:menu"]').exists()).toBe(false);
    await row.trigger('click');
    expect(opened).toEqual([]);
  });

  it('saves only the changed settings through the bridge', async () => {
    const w = await mountPane();
    await w.findAll('button').find(b => b.text().includes('Settings'))!.trigger('click');
    const form = w.find('form.factory-settings');
    await form.find('input[aria-label="Max workers"]').setValue('5');
    await form.trigger('submit');
    await flushPromises();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('f1', { maxWorkers: 5 });
    expect(w.find('form.factory-settings').exists()).toBe(false);
  });

  it('keeps the form open with the backend\'s reason when an update is refused', async () => {
    update.mockRejectedValue(new Error("Error invoking remote method 'factory:update': Error: Branch wip/x does not exist"));
    const w = await mountPane();
    await w.findAll('button').find(b => b.text().includes('Settings'))!.trigger('click');
    await w.find('input[aria-label="Target branch"]').setValue('wip/x');
    await w.find('form.factory-settings').trigger('submit');
    await flushPromises();
    expect(w.find('[role="alert"]').text()).toBe('Branch wip/x does not exist');
  });

  it('disables the pending banner and says so when the asker is not running', async () => {
    const { state } = useAppStore();
    state.sessions.splice(state.sessions.findIndex(s => s.id === 'sm-a'), 1);
    const w = await mountPane();
    const banner = w.find('.factory-ask');
    expect(banner.attributes('disabled')).toBeDefined();
    expect(banner.text()).toContain('asker not running');
    expect(banner.attributes('data-autofocus')).toBeUndefined();
    expect(rowFor(w, 'fm').attributes('data-autofocus')).toBeDefined();
    await banner.trigger('click');
    expect(opened).toEqual([]);
  });

  it('labels readyCount as plans ready to start and hides the intake chip while it is zero', async () => {
    bridge.factoryStatus = async () => ({ factories: [factory('f1', [member('a', 'worker')], { readyCount: 3, intakeCount: 0 })] });
    const w = await mountPane();
    const header = w.find('.factory-head').text();
    expect(header).toContain('3 ready to start');
    expect(header).not.toContain('📥');
    expect(header).not.toContain('awaiting merge');
  });

  it('shows the intake count once there is intake', async () => {
    const w = await mountPane();
    expect(w.find('.factory-head').text()).toContain('📥 2');
  });

  it('renders an empty state when there are no factories', async () => {
    bridge.factoryStatus = async () => ({ factories: [] });
    const w = await mountPane();
    expect(w.text()).toContain('No factory yet');
    expect(w.findAll('[role="treeitem"]')).toHaveLength(0);
  });

  it('switches factories from the header when there are several', async () => {
    bridge.factoryStatus = async () => ({ factories: [factory('f1', [member('a', 'worker')], { name: 'one' }), factory('f2', [member('b', 'worker')], { name: 'two' })] });
    const w = await mountPane();
    expect(w.findAll('[role="treeitem"]').map(r => r.attributes('data-focus-id'))).toEqual(['member:a']);
    await w.find('select').setValue('f2');
    expect(w.findAll('[role="treeitem"]').map(r => r.attributes('data-focus-id'))).toEqual(['member:b']);
  });
});
