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
import { setPlanDataSource, usePlansStore } from '../../../renderer/stores/plans.js';
import type { FactoryStatus, MemberNode } from '../../../src/types/factory.js';
import type { PlanItem, PlanSequence } from '../../../src/types/plan.js';
import { factory, member } from '../../factory-test-data.js';
import { getPanePadHandler } from '../../../renderer/input/pane-pad-handlers.js';
import { PANE_FACTORY } from '../../../renderer/factory/factory-pane.js';

const plan = (id: string, sequenceId: string | undefined, status: PlanItem['status'] = 'planning'): PlanItem =>
  ({ id, humanId: `P-${id}`, dirPath: 'X:/repo', title: `title-${id}`, description: '', status, sequenceId, createdAt: 1, updatedAt: 1 });
const seq = (id: string, order: number): PlanSequence =>
  ({ id, dirPath: 'X:/repo', title: `seq-${id}`, missionStatement: '', order, createdAt: 1, updatedAt: 1 });

/** The plan store behind the board: two sequences, plus a queued plan nobody holds yet. */
let PLANS: PlanItem[];
const SEQUENCES = [seq('s-a', 0), seq('s-b', 1), seq('s-c', 2), seq('s-done', 3)];

/** FM -> two SMs -> plan-holding workers and a reviewer, plus an ad-hoc member beside the FM. */
function boardTree(): MemberNode[] {
  return [
    member('fm', 'factory-manager', [
      member('sm-a', 'sequence-manager', [member('w1', 'worker', [], { planId: 'p1' }), member('r1', 'reviewer', [], { planId: 'p2' })]),
      member('sm-b', 'sequence-manager', [member('w2', 'worker', [], { planId: 'p3' })]),
    ]),
    member('adhoc', 'adhoc'),
  ];
}

const STATUS: FactoryStatus = {
  factories: [factory('f1', boardTree(), {
    name: 'ux-fix',
    targetBranch: 'wip/ux',
    maxWorkers: 3,
    workerCount: 2,
    projectDir: 'X:/repo',
    pushToRemote: true,
    asks: [{ sessionId: 'sm-a', roleId: 'sequence-manager', question: 'Merge order?', at: 1 }],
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
  PLANS = [plan('p1', 's-a', 'coding'), plan('p2', 's-a', 'review'), plan('q1', 's-a'), plan('d1', 's-a', 'done'), plan('p3', 's-b', 'coding'), plan('pa', 's-x', 'coding'), plan('pb', 's-y', 'coding'), plan('c1', 's-c', 'done'), plan('c2', 's-c'), plan('z1', 's-done', 'done'), plan('loose', undefined, 'ready')];
  setPlanDataSource({
    planGetItem: async id => PLANS.find(p => p.id === id) ?? null,
    planList: async dir => PLANS.filter(p => p.dirPath === dir),
    planSequenceList: async dir => SEQUENCES.filter(s => s.dirPath === dir),
    onPlanChanged: () => () => {},
  });
  update = vi.fn(async () => ({ ok: true }));
  bridge = {
    factoryStatus: async () => STATUS,
    factoryUpdate: update,
    factoryCreate: async params => ({ id: 'f-new', ...params }),
    createSessionWithRole: async () => ({ id: 'fm-new' }),
    onFactoryChanged: () => () => {},
  };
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
  usePlansStore().stopTracking();
  const { state } = useAppStore();
  state.sessions.splice(0, state.sessions.length);
  state.sessionActivityLevels.clear();
  contextMenu.visible = false;
  useFactories().closeCreate();
  state.projects = [];
  state.cliTypes = [];
  delete (window as { helm?: unknown }).helm;
});

async function mountPane(): Promise<VueWrapper> {
  wrapper = mount(FactoryPane, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

const rowFor = (w: VueWrapper, sessionId: string) => w.find(`[data-focus-id="member:${sessionId}"]`);

describe('FactoryPane', () => {
  it('opens Chat, never the terminal, when a manager row is clicked; workers open the terminal', async () => {
    const w = await mountPane();
    await rowFor(w, 'fm').trigger('click');
    await rowFor(w, 'sm-b').trigger('click');
    await rowFor(w, 'w1').trigger('click');
    await rowFor(w, 'adhoc').trigger('click');
    expect(opened).toEqual([['fm', 'chat'], ['sm-b', 'chat'], ['w1', 'terminal'], ['adhoc', 'terminal']]);
  });

  it('has an X on every listed band, also one nobody runs, that asks about that sequence; Settings has none', async () => {
    const asked: string[][] = [];
    (window as { helm?: unknown }).helm = { factory: {
      factoryRemoveSequenceQuestion: async (factoryId: string, sequenceId: string) => {
        asked.push([factoryId, sequenceId]);
        return { factoryId, sequenceId, title: 'seq-s-c', members: [], plans: [], staying: [] };
      },
    } };
    bridge.factoryStatus = async () => ({ factories: [{ ...STATUS.factories[0], sequenceIds: ['s-a', 's-c'] }] });
    const w = await mountPane();
    const xs = w.findAll('[data-focus-id$=":remove"]');
    expect(xs.map(x => x.attributes('data-focus-id'))).toEqual(['lane:sm-a:remove', 'lane:seq:s-c:remove']);
    await xs[1].trigger('click');
    await flushPromises();
    expect(asked).toEqual([['f1', 's-c']]);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Remove seq-s-c from this factory?');
    await w.find('[data-focus-id="factory:settings"]').trigger('click');
    expect(w.text()).not.toContain('Remove sequence');
  });

  it('shows the pending question and opens the ASKER\'s chat', async () => {
    const w = await mountPane();
    const banner = w.find('.factory-ask');
    expect(banner.text()).toContain('live-sm-a');
    expect(banner.text()).toContain('Merge order?');
    await banner.trigger('click');
    expect(opened).toEqual([['sm-a', 'chat']]);
  });

  it('costs one D-pad stop per row: a row\'s icons join the focus order only while focus is inside it', async () => {
    const w = await mountPane();
    const focusOrder = () => w.findAll('.focusable').map(el => el.attributes('data-focus-id') ?? el.attributes('aria-label') ?? el.classes().join('.'));
    const idle = focusOrder().filter(id => id?.startsWith('member:'));
    expect(idle).toEqual(['member:fm', 'member:sm-a', 'member:w1', 'member:r1', 'member:sm-b', 'member:w2', 'member:adhoc']);

    await rowFor(w, 'sm-a').trigger('focusin');
    const focused = focusOrder().filter(id => id?.startsWith('member:'));
    expect(focused).toEqual([
      'member:fm',
      'member:sm-a', 'member:sm-a:terminal', 'member:sm-a:chat', 'member:sm-a:menu',
      'member:w1', 'member:r1', 'member:sm-b', 'member:w2', 'member:adhoc',
    ]);

    // Focus moving onto one of its own buttons keeps them reachable; leaving the row drops them.
    await rowFor(w, 'sm-a').trigger('focusout', { relatedTarget: w.find('[data-focus-id="member:sm-a:chat"]').element });
    expect(focusOrder().filter(id => id?.startsWith('member:sm-a:'))).toHaveLength(3);
    await rowFor(w, 'sm-a').trigger('focusout', { relatedTarget: rowFor(w, 'w1').element });
    expect(focusOrder().filter(id => id?.startsWith('member:'))).toEqual(idle);
  });

  it('walks the floor with the D-pad through the registered pane handler, and drops it on unmount', async () => {
    const w = await mountPane();
    const pad = (button: string) => getPanePadHandler(PANE_FACTORY)!(button);
    const focusedId = () => (document.activeElement as HTMLElement | null)?.dataset.focusId;

    rowFor(w, 'sm-a').element.focus();
    expect(pad('DPadRight')).toBe(true);
    expect(focusedId()).toBe('lane:sm-a:queued');
    pad('DPadRight'); pad('DPadRight');
    expect(focusedId()).toBe('member:w1');
    pad('DPadRight');
    expect(focusedId()).toBe('member:r1');
    pad('DPadDown');
    expect(focusedId()).toBe('member:w2');
    pad('DPadUp'); pad('DPadUp');
    expect(focusedId()).toBe('pick:s-c');
    pad('DPadUp');
    expect(focusedId()).toBe('member:fm');
    pad('DPadUp');
    expect(focusedId()).toBe('factory-pending');
    // A is the generic path's click, so a card still opens through its row's one rule.
    expect(pad('A')).toBe(false);

    w.unmount();
    wrapper = undefined;
    expect(getPanePadHandler(PANE_FACTORY)).toBeUndefined();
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

  it('edits member tool pools after creation, sending the whole map', async () => {
    useAppStore().state.cliTypes = ['claude-code', 'codex'];
    const w = await mountPane();
    await w.findAll('button').find(b => b.text().includes('Settings'))!.trigger('click');
    const form = w.find('form.factory-settings');
    await form.find('[aria-label="Add Workers tool"]').trigger('click');
    await form.find('[aria-label="Add Workers tool"]').trigger('click');
    await form.find('input[aria-label="Workers tool 2 max"]').setValue('3');
    await form.trigger('submit');
    await flushPromises();
    expect(update).toHaveBeenCalledWith('f1', { toolPools: { worker: [{ cliType: 'claude-code', max: 1 }, { cliType: 'codex', max: 3 }] } });
  });

  it('sets amber/red context limits per member tool; an inverted pair stays on the form', async () => {
    useAppStore().state.cliTypes = ['claude-code'];
    const w = await mountPane();
    await w.findAll('button').find(b => b.text().includes('Settings'))!.trigger('click');
    const form = w.find('form.factory-settings');
    await form.find('[aria-label="Add Workers tool"]').trigger('click');
    await form.find('input[aria-label="Workers tool 1 amber above (tokens)"]').setValue('90000');
    await form.find('input[aria-label="Workers tool 1 red above (tokens)"]').setValue('50000');
    await form.trigger('submit');
    await flushPromises();
    expect(update).not.toHaveBeenCalled();
    expect(form.text()).toContain('Red must be above amber');
    await form.find('input[aria-label="Workers tool 1 red above (tokens)"]').setValue('120000');
    await form.trigger('submit');
    await flushPromises();
    expect(update).toHaveBeenCalledWith('f1', {
      toolPools: { worker: [{ cliType: 'claude-code', max: 1 }] },
      contextLimits: { worker: { 'claude-code': { amber: 90000, red: 120000 } } },
    });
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

  // P-3156: with the window's pushes late, every press sent "pause" again and the factory could not be resumed.
  it('switches between Pause and Resume on each press when no push arrives', async () => {
    let paused = false;
    bridge.factoryStatus = async () => ({ factories: [factory('f1', [], { paused })] });
    (window as { helm?: unknown }).helm = { factory: { factorySetPaused: async (_id: string, next: boolean) => { paused = next; } } };
    const w = await mountPane();
    const press = async () => { await w.get('[data-focus-id="factory:pause"]').trigger('click'); await flushPromises(); };
    const label = () => w.get('[data-focus-id="factory:pause"]').text();

    await press();
    expect([paused, label()]).toEqual([true, '▶ Resume factory']);
    await press();
    expect([paused, label()]).toEqual([false, '⏸ Pause factory']);
    await press();
    expect([paused, label()]).toEqual([true, '▶ Resume factory']);
  });

  it('frees the button with the right label when the status read hangs', async () => {
    const w = await mountPane();
    const calls: boolean[] = [];
    (window as { helm?: unknown }).helm = { factory: { factorySetPaused: async (_id: string, next: boolean) => { calls.push(next); } } };
    let answer: (status: FactoryStatus) => void = () => {};
    bridge.factoryStatus = () => new Promise(resolve => { answer = resolve; });
    vi.useFakeTimers();
    try {
      const button = w.get('[data-focus-id="factory:pause"]');
      await button.trigger('click');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(button.text()).toBe('▶ Resume factory');
      expect(button.attributes('disabled')).toBeUndefined();
      await button.trigger('click');
      expect(calls).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
      bridge.factoryStatus = async () => STATUS;
      answer(STATUS);
      await flushPromises();
    }
  });

  it('shows why a press was refused, until the next press works', async () => {
    const setPaused = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'factory:set-paused': Error: Factory not found: f1"));
    (window as { helm?: unknown }).helm = { factory: { factorySetPaused: setPaused } };
    const w = await mountPane();
    const button = w.get('[data-focus-id="factory:pause"]');
    await button.trigger('click');
    await flushPromises();
    expect(w.get('[role="alert"]').text()).toContain('Could not pause the factory: Factory not found: f1');
    expect(button.text()).toBe('⏸ Pause factory');
    await button.trigger('click');
    await flushPromises();
    expect(w.find('[role="alert"]').exists()).toBe(false);
  });

  describe('New factory', () => {
    /** The preload's factory domain as the role picker and the branch default read it. */
    function backend(level: 'full' | 'partial', cliTypes = ['claude-code', 'codex']) {
      const { state } = useAppStore();
      state.projects = [{ id: 'p1', name: 'Repo', canonicalPath: 'X:/repo', alternatePaths: [] }, { id: 'p2', name: 'Other', canonicalPath: 'X:/other', alternatePaths: [] }];
      state.cliTypes = cliTypes;
      state.sessions.push({ id: 'mine', name: 'mine', cliType: 'claude-code', processId: 1, projectId: 'p1' });
      state.activeSessionId = 'mine';
      (window as { helm?: unknown }).helm = { factory: {
        factoryRoles: async () => [{ id: 'factory-manager', name: 'Factory manager', write: 'none' }],
        factoryEnforcement: async () => ({
          'claude-code': { name: 'Claude Code', roles: { 'factory-manager': { level: 'full', reason: 'hooks' } } },
          codex: { name: 'Codex', roles: { 'factory-manager': { level, reason: 'no write hook' } } },
        }),
        factoryCurrentBranch: async (dir: string) => (dir === 'X:/repo' ? 'feat/x' : 'main'),
        factoryHasRemote: async (dir: string) => { remoteChecks.push(dir); return dir === 'X:/repo'; },
      } };
    }
    let remoteChecks: string[] = [];
    beforeEach(() => { remoteChecks = []; });

    it('ticks Push only for a checkout with a remote, asking once per project, and leaves a box the user set alone', async () => {
      backend('full');
      const w = await mountPane();
      await w.find('[data-focus-id="factory:new"]').trigger('click');
      await flushPromises();
      const form = w.find('form[aria-label="New factory"]');
      const push = () => (form.find('input[type="checkbox"]').element as HTMLInputElement).checked;
      expect(push()).toBe(true);
      await form.find('select[aria-label="Project"]').setValue('p2');
      await flushPromises();
      expect(push()).toBe(false);
      expect(remoteChecks).toEqual(['X:/repo', 'X:/other']);
      await form.find('input[type="checkbox"]').setValue(true);
      await form.find('select[aria-label="Project"]').setValue('p1');
      await form.find('select[aria-label="Project"]').setValue('p2');
      await flushPromises();
      expect(push()).toBe(true);
    });

    it('"New branch" creates feature/<name> locally and targets it; a refusal stays on the field', async () => {
      backend('full');
      const helm = (window as { helm: { factory: Record<string, unknown> } }).helm.factory;
      helm.factoryBranches = async () => ['main'];
      const made: Array<[string, string]> = [];
      helm.factoryCreateBranch = async (dir: string, name: string) => {
        if (name === 'taken') throw new Error("Error invoking remote method 'factory:create-branch': Error: Branch feature/taken already exists");
        made.push([dir, name]);
        return `feature/${name}`;
      };
      const created: Array<Record<string, unknown>> = [];
      bridge.factoryCreate = async params => { created.push(params as Record<string, unknown>); return { id: 'f-new', ...params }; };
      const w = await mountPane();
      await w.find('[data-focus-id="factory:new"]').trigger('click');
      await flushPromises();
      const form = w.find('form[aria-label="New factory"]');
      await form.find('input[aria-label="Factory name"]').setValue('voip');
      await form.find('select[aria-label="Target branch"]').setValue('\u0000new-branch');
      await form.find('input[aria-label="New branch name"]').setValue('taken');
      await form.trigger('submit');
      await flushPromises();
      expect(form.text()).toContain('Branch feature/taken already exists');
      expect(created).toEqual([]);
      await form.find('input[aria-label="New branch name"]').setValue('voip');
      await form.trigger('submit');
      await flushPromises();
      expect(made).toEqual([['X:/repo', 'voip']]);
      expect(created[0]).toMatchObject({ targetBranch: 'feature/voip' });
    });

    it('preselects the first tool that fully enforces the factory manager, not simply the first tool', async () => {
      backend('partial', ['codex', 'claude-code']);
      const w = await mountPane();
      await w.find('[data-focus-id="factory:new"]').trigger('click');
      await flushPromises();
      expect((w.find('select[aria-label="Factory manager tool"]').element as HTMLSelectElement).value).toBe('claude-code');
    });

    it('creates the factory, then starts its manager there with the tool and first instruction', async () => {
      const created: unknown[] = [];
      const started: unknown[] = [];
      bridge.factoryCreate = async params => { created.push(params); return { id: 'f-new' }; };
      bridge.createSessionWithRole = async params => { started.push(params); return { id: 'fm-new' }; };
      backend('full');
      const w = await mountPane();
      await w.find('[data-focus-id="factory:new"]').trigger('click');
      await flushPromises();
      const form = w.find('form[aria-label="New factory"]');
      await form.find('input[aria-label="Factory name"]').setValue('Alpha');
      await form.find('select[aria-label="Factory manager tool"]').setValue('codex');
      await form.find('textarea[aria-label="First instruction"]').setValue('Ship U1');
      await form.trigger('submit');
      await flushPromises();

      // Managers keep warm by default (780dec51).
      expect(created).toEqual([{ projectId: 'p1', name: 'Alpha', targetBranch: 'feat/x', maxWorkers: 3, pushToRemote: true, keepWarmManagers: true }]);
      expect(started).toEqual([{ cliType: 'codex', dirPath: 'X:/repo', initialPrompt: 'Ship U1', roleId: 'factory-manager', factoryId: 'f-new' }]);
      expect(w.find('form[aria-label="New factory"]').exists()).toBe(false);
    });
  });
});
