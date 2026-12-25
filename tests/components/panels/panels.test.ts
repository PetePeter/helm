/**
 * Phase 5 — Right Panel component tests.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

// Mock state-colors before component imports
vi.mock('../../../renderer/state-colors.js', () => ({
  PLAN_SEQUENCE_COLOR: '#8a8f98',
  getActivityColor: (level: string) => {
    const map: Record<string, string> = { active: '#44cc44', inactive: '#4488ff', idle: '#555555' };
    return map[level] ?? '#555555';
  },
  getPlanStatusColor: (status: string) => {
    const map: Record<string, string> = {
      planning: '#555555', ready: '#4488ff', coding: '#44cc44',
      review: '#44ccff', blocked: '#ff9f1a', done: '#555555',
    };
    return map[status] ?? map.planning;
  },
}));

import ItemEditor from '../../../renderer/components/panels/ItemEditor.vue';
import PromptTextarea from '../../../renderer/components/common/PromptTextarea.vue';
import PlanScreen from '../../../renderer/components/panels/PlanScreen.vue';
import { planListState } from '../../../renderer/plans/plan-list-state.js';
import SequencePanel from '../../../renderer/components/panels/SequencePanel.vue';

// ---------------------------------------------------------------------------
// ItemEditor
// ---------------------------------------------------------------------------
describe('ItemEditor', () => {
  describe('Escape', () => {
    const mountPlan = (onSave = vi.fn()) => mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true, mode: 'plan', sessionId: 'sess-1',
        initialLabel: 'Plan task', initialText: 'Need details', planStatus: 'ready',
        planCallbacks: { onSave, onDelete: vi.fn() },
      },
    });

    it('closes from the description with no edits, without saving', async () => {
      const onSave = vi.fn();
      const w = mountPlan(onSave);
      await w.find('textarea').trigger('keydown', { key: 'Escape' });
      expect(w.emitted('close')).toHaveLength(1);
      expect(onSave).not.toHaveBeenCalled();
      w.unmount();
    });

    it('persists pending edits before closing', async () => {
      const onSave = vi.fn();
      const w = mountPlan(onSave);
      await w.find('textarea').setValue('Edited details');
      await w.find('textarea').trigger('keydown', { key: 'Escape' });
      await flushPromises();
      expect(onSave).toHaveBeenCalledWith({ description: 'Edited details' });
      expect(w.emitted('close')).toHaveLength(1);
      w.unmount();
    });
  });

  it('saves only the cleared type, as an explicit undefined', async () => {
    const onSave = vi.fn();
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'ready',
        planType: 'bug',
        planCallbacks: { onSave, onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-type-select').setValue('');
    await w.find('.item-editor-save').trigger('click');

    expect(onSave).toHaveBeenCalledExactlyOnceWith({ type: undefined });
    expect(Object.keys(onSave.mock.calls[0][0])).toEqual(['type']);
  });

  it('keeps blocked plan saves in the editor until a blocker reason is entered', async () => {
    const onSave = vi.fn();
    const w = mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave, onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-status-select').setValue('blocked');
    await w.find('.item-editor-save').trigger('click');

    expect(onSave).not.toHaveBeenCalled();
    expect(w.emitted('close')).toBeUndefined();
    expect(document.activeElement).toBe(w.find('.item-editor-plan-info').element);

    w.unmount();
  });

  it('keeps done plan saves in the editor until completion notes are entered', async () => {
    const onSave = vi.fn();
    const w = mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'review',
        planCallbacks: { onSave, onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-status-select').setValue('done');
    await w.find('.item-editor-save').trigger('click');

    expect(onSave).not.toHaveBeenCalled();
    expect(w.emitted('close')).toBeUndefined();
    expect(document.activeElement).toBe(w.find('.item-editor-plan-info').element);

    await w.find('.item-editor-plan-info').setValue('Reviewed and completed');
    await w.find('.item-editor-save').trigger('click');

    expect(onSave).toHaveBeenCalledWith({
      status: 'done',
      stateInfo: 'Reviewed and completed',
    });

    w.unmount();
  });

  it('does not auto-save a blocked plan before a blocker reason is entered', async () => {
    const onSave = vi.fn();
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave, onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-status-select').setValue('blocked');
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(onSave).not.toHaveBeenCalled();
  });

  it('does not auto-save immediately on first render', async () => {
    const onSave = vi.fn();
    mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave, onDelete: vi.fn() },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(onSave).not.toHaveBeenCalled();
  });

  // --- PromptTextarea maxHeightPx prop (P-0318) ---

  // --- PromptTextarea resize shrink (P-0338) ---

  it('autosize: manualHeight below scrollHeight makes textarea shrinkable', async () => {
    const w = mount(PromptTextarea, {
      attachTo: document.body,
      props: { modelValue: '', minRows: 2, maxRows: 20 },
    });
    await flushPromises();
    const textarea = w.find('.prompt-textarea__editor').element as HTMLTextAreaElement;
    // Simulate large content by faking scrollHeight
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 400 });

    const vm = w.vm as any;
    vm.setHeight(80); // drag up: user wants 80px despite 400px content
    await flushPromises();

    const parsedHeight = parseFloat(textarea.style.height);
    expect(parsedHeight).toBeLessThan(400);
    expect(textarea.style.overflowY).toBe('auto');
    w.unmount();
  });

  // --- ItemEditor plan mode maxHeightPx (P-0318) ---

  // --- v5 overlay: fill body, Sequence, Blocked by, Bind to ---

  const linkPlans = [
    { id: 'plan-1', title: 'Self', status: 'ready', dirPath: 'X:/p', sequenceId: 's1' },
    { id: 'p2', title: 'Blocker', humanId: 'P-0002', status: 'coding', dirPath: 'X:/p' },
    { id: 'p3', title: 'Candidate', status: 'planning', dirPath: 'X:/p' },
    { id: 'p4', title: 'Downstream', status: 'planning', dirPath: 'X:/p' },
  ];
  function mockLinks() {
    const api = {
      planGetItem: vi.fn().mockResolvedValue(linkPlans[0]),
      planList: vi.fn().mockResolvedValue(linkPlans),
      planDeps: vi.fn().mockResolvedValue([{ fromId: 'p2', toId: 'plan-1' }, { fromId: 'plan-1', toId: 'p4' }]),
      planSequenceList: vi.fn().mockResolvedValue([{ id: 's1', title: 'Auth', order: 0 }, { id: 's2', title: 'UI', order: 1 }]),
      planSequenceAssign: vi.fn().mockResolvedValue(true),
      planAddDep: vi.fn().mockResolvedValue(true),
      planRemoveDep: vi.fn().mockResolvedValue(true),
      planAttachmentList: vi.fn().mockResolvedValue([]),
    };
    (window as any).gamepadCli = api;
    return api;
  }
  const mountLinkedPlan = () => mount(ItemEditor, {
    props: { visible: true, mode: 'plan', sessionId: 's', planId: 'plan-1', initialLabel: 'Self', initialText: '', planStatus: 'ready', planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() } },
  });

  it('lists blockers and offers only cycle-free candidates', async () => {
    const api = mockLinks();
    const w = mountLinkedPlan();
    await flushPromises();
    expect(w.find('.item-editor-blockers').text()).toContain('P-0002');
    const options = w.findAll('.item-editor-blocker-select option').map(o => o.attributes('value'));
    expect(options).toEqual(['', 'p3']);
    await w.find('.item-editor-blocker-select').setValue('p3');
    expect(api.planAddDep).toHaveBeenCalledWith('p3', 'plan-1');
    await w.find('.item-editor-blockers .plan-blocker-badge-remove').trigger('click');
    expect(api.planRemoveDep).toHaveBeenCalledWith('p2', 'plan-1');
  });
});

// ---------------------------------------------------------------------------
// PlanScreen
// ---------------------------------------------------------------------------
describe('PlanScreen', () => {
  const makeItems = () => [
    { id: 'n1', title: 'Task 1', description: 'First task', status: 'ready' as const },
    { id: 'n2', title: 'Task 2', description: 'Second task depends on first', status: 'planning' as const },
    { id: 'n3', title: 'Done Task', description: 'Already completed', status: 'done' as const },
  ];

  const layout = {
    nodes: [
      { id: 'n1', x: 60, y: 60, layer: 0, order: 0 },
      { id: 'n2', x: 340, y: 60, layer: 1, order: 0 },
      { id: 'n3', x: 620, y: 60, layer: 2, order: 0 },
    ],
    width: 880,
    height: 220,
  };

  const baseProps = {
    visible: true,
    dirPath: '/home/project',
    items: makeItems(),
    deps: [{ fromId: 'n1', toId: 'n2' }],
    layout,
    selectedId: null as string | null,
    notice: '',
  };

  // The Delete cases press the key on the canvas, which is only drawn in canvas view.
  beforeEach(() => { Object.assign(planListState, { dirPath: baseProps.dirPath, view: 'canvas' }); });

  it('emits deleteNode on Delete for a single selected plan', async () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1' } });
    await w.find('.plan-canvas').trigger('keydown', { key: 'Delete' });
    expect(w.emitted('deleteNode')).toEqual([['n1']]);
  });

  it('does not emit deleteNode on Delete for multi-selection', async () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1', selectedIds: new Set(['n1', 'n2']) } });
    await w.find('.plan-canvas').trigger('keydown', { key: 'Delete' });
    expect(w.emitted('deleteNode')).toBeUndefined();
  });

  // --- Delete key behavior ---
  it('ignores Delete from editable elements', async () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1' }, attachTo: document.body });
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    await w.find('.plan-canvas').trigger('keydown', { key: 'Delete' });

    expect(w.emitted('deleteNode')).toBeUndefined();
    input.remove();
    w.unmount();
  });
});

// ---------------------------------------------------------------------------
// SequencePanel
// ---------------------------------------------------------------------------
describe('SequencePanel', () => {
  const baseProps = { sequences: [], selectedItem: null };
  let wrapper: ReturnType<typeof mount>;

  function makeConfigMock(prefs: Record<string, unknown> = {}) {
    return {
      configGetEditorPrefs: vi.fn().mockResolvedValue(prefs),
      configSetEditorPrefs: vi.fn().mockResolvedValue({ success: true }),
    };
  }

  beforeEach(() => {
    (global as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    (window as any).helm = { config: makeConfigMock() };
  });

  afterEach(() => {
    wrapper?.unmount();
    document.body.innerHTML = '';
    delete (window as any).helm;
  });

  it('labels sequence archive actions and confirms archiving with its plans', async () => {
    const seq = { id: 's1', title: 'Alpha', missionStatement: 'Do stuff', order: 0 };
    wrapper = mount(SequencePanel, {
      props: { sequences: [seq], selectedItem: null },
      attachTo: document.body,
    });
    (wrapper.vm as any).openEdit(seq);
    await flushPromises();

    const actionButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.plan-sequence-modal__actions button'));
    expect(actionButtons().map((button) => button.textContent?.trim())).toContain('Archive');
    const archiveWithPlans = actionButtons().find((button) => button.textContent?.trim() === 'Archive + Plans')!;
    await archiveWithPlans.click();
    expect(actionButtons().map((button) => button.textContent?.trim())).toContain('Confirm Archive All');
    const confirm = actionButtons().find((button) => button.textContent?.trim() === 'Confirm Archive All')!;
    await confirm.click();
    await flushPromises();

    expect(wrapper.emitted('deleteSequenceWithPlans')).toEqual([['s1']]);
  });

  it('emits createSequence on save in create mode', async () => {
    wrapper = mount(SequencePanel, { props: baseProps, attachTo: document.body });
    (wrapper.vm as any).openCreate();
    await flushPromises();
    const input = document.querySelector('.plan-sequence-modal__input') as HTMLInputElement;
    input.value = 'My Seq';
    input.dispatchEvent(new Event('input'));
    await flushPromises();
    Array.from(document.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Create')!
      .click();
    await flushPromises();
    expect(wrapper.emitted('createSequence')).toEqual([['My Seq', '']]);
  });
});
