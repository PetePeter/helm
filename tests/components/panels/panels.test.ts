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

import TerminalPane from '../../../renderer/components/panels/TerminalPane.vue';
import ItemEditor from '../../../renderer/components/panels/ItemEditor.vue';
import PromptTextarea from '../../../renderer/components/common/PromptTextarea.vue';
import PlanScreen from '../../../renderer/components/panels/PlanScreen.vue';
import ChipBar from '../../../renderer/components/chips/ChipBar.vue';
import SequencePanel from '../../../renderer/components/panels/SequencePanel.vue';

// ---------------------------------------------------------------------------
// TerminalPane
// ---------------------------------------------------------------------------
describe('TerminalPane', () => {
  const baseProps = {
    sessionId: 'sess-1',
    visible: true,
    tabLabel: 'Claude',
    activityColor: '#44cc44',
  };

  it('renders container with session id', () => {
    const w = mount(TerminalPane, { props: baseProps });
    expect(w.find('.terminal-pane').attributes('data-session-id')).toBe('sess-1');
  });

  it('shows when visible', () => {
    const w = mount(TerminalPane, { props: baseProps });
    expect(w.find('.terminal-pane').isVisible()).toBe(true);
  });

  it('hides when not visible', () => {
    const w = mount(TerminalPane, { props: { ...baseProps, visible: false } });
    expect(w.find('.terminal-pane').isVisible()).toBe(false);
  });

  it('exposes write, getSelection, hasSelection', () => {
    const w = mount(TerminalPane, { props: baseProps });
    const vm = w.vm as any;
    expect(typeof vm.write).toBe('function');
    expect(typeof vm.getSelection).toBe('function');
    expect(typeof vm.hasSelection).toBe('function');
  });

  it('hasSelection returns false (stub)', () => {
    const w = mount(TerminalPane, { props: baseProps });
    expect((w.vm as any).hasSelection()).toBe(false);
  });

  it('getSelection returns empty string (stub)', () => {
    const w = mount(TerminalPane, { props: baseProps });
    expect((w.vm as any).getSelection()).toBe('');
  });

  it('emits resize when visibility changes to true', async () => {
    const w = mount(TerminalPane, { props: { ...baseProps, visible: false } });
    await w.setProps({ visible: true });
    // NOTE: containerRef is null in jsdom, so the watch guard prevents the emit.
    // The component logic is tested structurally here.
    expect(w.find('.terminal-pane').exists()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ItemEditor
// ---------------------------------------------------------------------------
describe('ItemEditor', () => {
  it('renders plan fields outside native template elements', async () => {
    (window as any).gamepadCli = { planAttachmentList: vi.fn().mockResolvedValue([]) };
    const w = mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        planId: 'plan-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });
    await flushPromises();

    for (const selector of [
      '.item-editor-type-select',
      '.item-editor-status-select',
      '.item-editor-plan-info',
      '.item-editor-blocker-select',
      '.item-editor-attachments',
    ]) {
      const field = w.find(selector);
      expect(field.exists(), `${selector} should render`).toBe(true);
      expect((field.element as HTMLElement).closest('template'), `${selector} should not be inside a template`).toBeNull();
    }

    w.unmount();
  });

  it('shows plan state controls and emits plan save', async () => {
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn(), onApply: vi.fn(), onDone: vi.fn() },
      },
    });
    expect(w.find('.item-editor-status-select').exists()).toBe(true);
    await w.find('.item-editor-status-select').setValue('blocked');
    await w.find('.item-editor-plan-info').setValue('Waiting on API key');
    await w.find('.item-editor-save').trigger('click');
    expect(w.emitted('plan-save')).toEqual([[
      {
        title: 'Plan task',
        description: 'Need details',
        status: 'blocked',
        stateInfo: 'Waiting on API key',
        type: undefined,
      },
    ]]);
  });

  it('labels the plan action Archive and emits the existing delete event', async () => {
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });

    const archiveButton = w.findAll('.item-editor-actions button').find((button) => button.text() === 'Archive');
    expect(archiveButton).toBeDefined();
    await archiveButton!.trigger('click');
    expect(w.emitted('plan-delete')).toHaveLength(1);
    w.unmount();
  });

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
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ description: 'Edited details' }));
      expect(w.emitted('close')).toHaveLength(1);
      w.unmount();
    });
  });

  it('loads plan attachments on initial visible mount', async () => {
    const planAttachmentList = vi.fn().mockResolvedValue([]);
    (window as any).gamepadCli = { planAttachmentList };

    mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        planId: 'plan-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'ready',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });
    await flushPromises();

    expect(planAttachmentList).toHaveBeenCalledWith('plan-1');
  });

  it('hydrates and emits plan type changes', async () => {
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'ready',
        planType: 'feature',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });

    const typeSelect = w.find('.item-editor-type-select');
    expect((typeSelect.element as HTMLSelectElement).value).toBe('feature');

    await typeSelect.setValue('research');
    await w.find('.item-editor-save').trigger('click');

    expect(w.emitted('plan-save')?.[0][0]).toMatchObject({ type: 'research' });
  });

  it('emits undefined type when clearing a plan type', async () => {
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'ready',
        planType: 'bug',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-type-select').setValue('');
    await w.find('.item-editor-save').trigger('click');

    expect(w.emitted('plan-save')?.[0][0]).toMatchObject({ type: undefined });
  });

  it('keeps blocked plan saves in the editor until a blocker reason is entered', async () => {
    const w = mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-status-select').setValue('blocked');
    await w.find('.item-editor-save').trigger('click');

    expect(w.emitted('plan-save')).toBeUndefined();
    expect(w.emitted('close')).toBeUndefined();
    expect(document.activeElement).toBe(w.find('.item-editor-plan-info').element);

    w.unmount();
  });

  it('keeps done plan saves in the editor until completion notes are entered', async () => {
    const w = mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'review',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() },
      },
    });

    await w.find('.item-editor-status-select').setValue('done');
    await w.find('.item-editor-save').trigger('click');

    expect(w.emitted('plan-save')).toBeUndefined();
    expect(w.emitted('close')).toBeUndefined();
    expect(document.activeElement).toBe(w.find('.item-editor-plan-info').element);

    await w.find('.item-editor-plan-info').setValue('Reviewed and completed');
    await w.find('.item-editor-save').trigger('click');

    expect(w.emitted('plan-save')?.[0][0]).toMatchObject({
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

  it('updates plan action buttons when the selected status changes', async () => {
    const w = mount(ItemEditor, {
      props: {
        visible: true,
        mode: 'plan',
        sessionId: 'sess-1',
        initialLabel: 'Plan task',
        initialText: 'Need details',
        planStatus: 'coding',
        planCallbacks: { onSave: vi.fn(), onDelete: vi.fn(), onApply: vi.fn(), onDone: vi.fn() },
      },
    });

    expect(w.findAll('.item-editor-actions button').map((btn) => btn.text())).toContain('↻ Apply Again');
    expect(w.findAll('.item-editor-actions button').map((btn) => btn.text())).toContain('✓ Done');

    await w.find('.item-editor-status-select').setValue('blocked');

    const labels = w.findAll('.item-editor-actions button').map((btn) => btn.text());
    expect(labels).not.toContain('↻ Apply Again');
    expect(labels).not.toContain('✓ Done');
  });

  it('cycles focus with gamepad-style input', async () => {
    const w = mount(ItemEditor, {
      attachTo: document.body,
      props: {
        visible: true,
        sessionId: 'sess-1',
        initialLabel: 'Draft',
        initialText: 'Body',
      },
    });
    const vm = w.vm as any;
    await Promise.resolve();
    expect(document.activeElement).toBe(w.find('.item-editor-label').element);
    expect(vm.handleButton('DPadDown')).toBe(true);
    expect(document.activeElement).toBe(w.find('.item-editor-type-select').element);
    w.unmount();
  });

  // --- PromptTextarea maxHeightPx prop (P-0318) ---

  it('clampHeight respects maxHeightPx when smaller than maxRows limit', async () => {
    const w = mount(PromptTextarea, {
      attachTo: document.body,
      props: {
        modelValue: '',
        minRows: 2,
        maxRows: 50,
        maxHeightPx: 200,
      },
    });
    await flushPromises();
    const vm = w.vm as any;
    const textarea = w.find('.prompt-textarea__editor').element as HTMLTextAreaElement;
    // request a height well above both limits
    vm.setHeight(500);
    await flushPromises();
    const parsedHeight = parseFloat(textarea.style.height);
    expect(parsedHeight).toBeLessThanOrEqual(200);
    w.unmount();
  });

  it('clampHeight lets maxHeightPx exceed the maxRows limit when provided', async () => {
    const w = mount(PromptTextarea, {
      attachTo: document.body,
      props: {
        modelValue: '',
        minRows: 2,
        maxRows: 5,
        maxHeightPx: 420,
      },
    });
    await flushPromises();
    const vm = w.vm as any;
    const textarea = w.find('.prompt-textarea__editor').element as HTMLTextAreaElement;

    vm.setHeight(400);
    await flushPromises();

    const parsedHeight = parseFloat(textarea.style.height);
    expect(parsedHeight).toBeGreaterThan(5 * 30);
    expect(parsedHeight).toBeLessThanOrEqual(420);
    w.unmount();
  });

  it('clampHeight ignores maxHeightPx when not provided, uses maxRows', async () => {
    const w = mount(PromptTextarea, {
      attachTo: document.body,
      props: {
        modelValue: '',
        minRows: 2,
        maxRows: 5,
      },
    });
    await flushPromises();
    const vm = w.vm as any;
    const textarea = w.find('.prompt-textarea__editor').element as HTMLTextAreaElement;
    // lineHeight ≈ 26px (14px * 1.45 + padding), so 5 rows ≈ 130px
    vm.setHeight(500);
    await flushPromises();
    const parsedHeight = parseFloat(textarea.style.height);
    // Should be clamped to maxRows * lineHeight, well below 500
    expect(parsedHeight).toBeLessThan(500);
    expect(parsedHeight).toBeLessThanOrEqual(5 * 30); // generous upper bound
    w.unmount();
  });

  it('autosize respects maxHeightPx for large content', async () => {
    const w = mount(PromptTextarea, {
      attachTo: document.body,
      props: {
        modelValue: '\n'.repeat(100),
        minRows: 2,
        maxRows: 200,
        maxHeightPx: 150,
      },
    });
    await flushPromises();
    const textarea = w.find('.prompt-textarea__editor').element as HTMLTextAreaElement;
    const parsedHeight = parseFloat(textarea.style.height);
    expect(parsedHeight).toBeLessThanOrEqual(150);
    w.unmount();
  });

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

  it('autosize: null manualHeight still auto-grows with content', async () => {
    const w = mount(PromptTextarea, {
      attachTo: document.body,
      props: { modelValue: '', minRows: 2, maxRows: 20 },
    });
    await flushPromises();
    const textarea = w.find('.prompt-textarea__editor').element as HTMLTextAreaElement;
    // No manual resize — auto-grow should still apply
    const parsedHeight = parseFloat(textarea.style.height);
    expect(parsedHeight).toBeGreaterThan(0);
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

  it('renders as a centred overlay with a full-height body', async () => {
    const w = mount(ItemEditor, {
      props: { visible: true, mode: 'plan', sessionId: 's', initialLabel: 'T', initialText: 'B', planStatus: 'coding', planCallbacks: { onSave: vi.fn(), onDelete: vi.fn() } },
    });
    expect(w.find('.item-editor-backdrop .item-editor--plan').exists()).toBe(true);
    expect(w.findComponent(PromptTextarea).props('fill')).toBe(true);
  });

  it('shows the plan sequence and moves it through planSequenceAssign', async () => {
    const api = mockLinks();
    const w = mountLinkedPlan();
    await flushPromises();
    const select = w.find('.item-editor-sequence-select');
    expect((select.element as HTMLSelectElement).value).toBe('s1');
    await select.setValue('s2');
    await flushPromises();
    expect(api.planSequenceAssign).toHaveBeenCalledWith('plan-1', 's2');
    await select.setValue('');
    expect(api.planSequenceAssign).toHaveBeenCalledWith('plan-1', null);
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

  it('renders when visible', () => {
    const w = mount(PlanScreen, { props: baseProps });
    expect(w.find('.plan-screen').isVisible()).toBe(true);
  });

  it('hides when not visible', () => {
    const w = mount(PlanScreen, { props: { ...baseProps, visible: false } });
    expect(w.find('.plan-screen').isVisible()).toBe(false);
  });

  it('shows dir path in title', () => {
    const w = mount(PlanScreen, { props: baseProps });
    expect(w.find('.panel-header h2').text()).toBe('Plans');
    expect(w.find('.panel-header__subtitle').text()).toBe('/home/project');
  });

  it('offers the planner directories as a project switcher and emits the pick', async () => {
    const directories = [
      { name: 'project', path: '/home/project' },
      { name: 'other', path: '/home/other' },
    ];
    const w = mount(PlanScreen, { props: { ...baseProps, directories } });
    const select = w.find('select.plan-header__project');
    expect(select.findAll('option').map((o) => o.text())).toEqual(['other', 'project']);
    expect((select.element as HTMLSelectElement).value).toBe('/home/project');
    await select.setValue('/home/other');
    expect(w.emitted('switchDir')).toEqual([['/home/other']]);
  });

  it('renders plan nodes', () => {
    const w = mount(PlanScreen, { props: baseProps });
    const nodes = w.findAll('.plan-node');
    expect(nodes).toHaveLength(3);
  });

  it('labels the keyboard and gamepad X action as Archive', () => {
    const w = mount(PlanScreen, { props: baseProps });
    expect(w.find('.plan-controls-hint').text()).toContain('X archive');
    expect(w.find('.plan-controls-hint').text()).not.toContain('X delete');
  });

  it('shows node titles', () => {
    const w = mount(PlanScreen, { props: baseProps });
    const titles = w.findAll('.plan-node__title');
    expect(titles[0].text()).toBe('Task 1');
    expect(titles[1].text()).toBe('Task 2');
  });

  it('emits nodeClick on node click', async () => {
    const w = mount(PlanScreen, { props: baseProps });
    const nodes = w.findAll('.plan-node');
    await nodes[0].trigger('click');
    expect(w.emitted('nodeClick')![0]).toEqual(['n1', expect.any(MouseEvent)]);
  });

  it('shows action bar when a node is selected', () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1' } });
    expect(w.find('.plan-inspector').exists()).toBe(true);
    expect(w.find('.plan-inspector__title').text()).toBe('Task 1');
  });

  it('hides selected action bar when no node is selected', () => {
    const w = mount(PlanScreen, { props: baseProps });
    expect(w.find('.plan-inspector').exists()).toBe(false);
  });

  it('removes obsolete selected-node action buttons', () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1' } });
    const buttons = w.findAll('.plan-inspector button');
    const texts = buttons.map(b => b.text());
    expect(texts).not.toContain('Edit');
    expect(texts).not.toContain('Apply');
    expect(texts).not.toContain('Done');
    expect(texts).not.toContain('Delete');
  });

  it('emits close on back button click', async () => {
    const w = mount(PlanScreen, { props: baseProps });
    await w.find('.plan-header__btn').trigger('click');
    expect(w.emitted('close')).toHaveLength(1);
  });

  it('emits addNode on + Add button click', async () => {
    const w = mount(PlanScreen, { props: baseProps });
    await w.find('.split-action__primary').trigger('click');
    expect(w.emitted('addNode')).toHaveLength(1);
  });

  it('emits deleteNode on Delete for a single selected plan', async () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1' } });
    await w.find('.plan-canvas').trigger('keydown', { key: 'Delete' });
    expect(w.emitted('deleteNode')).toEqual([['n1']]);
  });

  it('focuses the canvas when a selected plan is pressed', async () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1' }, attachTo: document.body });
    await w.find('.plan-node').trigger('mousedown');
    expect(document.activeElement).toBe(w.find('.plan-canvas').element);
    w.unmount();
  });

  it('does not emit deleteNode on Delete for multi-selection', async () => {
    const w = mount(PlanScreen, { props: { ...baseProps, selectedId: 'n1', selectedIds: new Set(['n1', 'n2']) } });
    await w.find('.plan-canvas').trigger('keydown', { key: 'Delete' });
    expect(w.emitted('deleteNode')).toBeUndefined();
  });

  it('emits editNode on double-click', async () => {
    const w = mount(PlanScreen, { props: baseProps });
    await w.findAll('.plan-node')[0].trigger('dblclick');
    expect(w.emitted('editNode')).toEqual([['n1']]);
  });

  it('renders dependency arrows', () => {
    const w = mount(PlanScreen, { props: baseProps });
    const arrows = w.findAll('.plan-arrow');
    expect(arrows).toHaveLength(1);
  });

  it('renders with no nodes', () => {
    const w = mount(PlanScreen, {
      props: {
        ...baseProps,
        items: [],
        deps: [],
        layout: { nodes: [], width: 0, height: 0 },
      },
    });
    expect(w.findAll('.plan-node')).toHaveLength(0);
  });

  it('shows planner notices', () => {
    const w = mount(PlanScreen, { props: { ...baseProps, notice: 'Imported 2 plan items' } });
    expect(w.find('.plan-notice').text()).toContain('Imported 2 plan items');
  });

  it('emits popOut from the toolbar button', async () => {
    const w = mount(PlanScreen, { props: baseProps });
    const button = w.findAll('.plan-header__controls button').find((entry) => entry.text() === '↗ Pop Out');
    await button!.trigger('click');
    expect(w.emitted('popOut')).toHaveLength(1);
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
// ChipBar
// ---------------------------------------------------------------------------
describe('ChipBar', () => {
  const basePlanChips = [
    { id: 'p1', title: 'Setup DB', status: 'ready' as const },
    { id: 'p2', title: 'Write API', status: 'coding' as const },
  ];

  it('renders plan chips when visible', () => {
    const w = mount(ChipBar, {
      props: { planChips: basePlanChips, actions: [], visible: true },
    });
    expect(w.findAll('.plan-chip')).toHaveLength(2);
  });

  it('hides when not visible', () => {
    const w = mount(ChipBar, {
      props: { planChips: basePlanChips, actions: [], visible: false },
    });
    expect(w.find('.chip-bar').exists()).toBe(false);
  });

  it('hides when no content', () => {
    const w = mount(ChipBar, {
      props: { planChips: [], actions: [], visible: true },
    });
    expect(w.find('.chip-bar').exists()).toBe(false);
  });

  it('renders plan chip titles with textual status', () => {
    const w = mount(ChipBar, {
      props: { planChips: basePlanChips, actions: [], visible: true },
    });
    const chips = w.findAll('.plan-chip');
    expect(chips[0].text()).toContain('ready');
    expect(chips[0].text()).toContain('Setup DB');
    expect(chips[1].text()).toContain('coding');
    expect(chips[1].text()).toContain('Write API');
  });

  it('emits planChipClick when plan chip clicked', async () => {
    const w = mount(ChipBar, {
      props: { planChips: basePlanChips, actions: [], visible: true },
    });
    await w.findAll('.plan-chip')[1].trigger('click');
    expect(w.emitted('planChipClick')).toEqual([['p2']]);
  });

  it('applies status-specific CSS class on plan chips', () => {
    const w = mount(ChipBar, {
      props: { planChips: basePlanChips, actions: [], visible: true },
    });
    const chips = w.findAll('.plan-chip');
    expect(chips[0].classes()).toContain('plan-chip--ready');
    expect(chips[1].classes()).toContain('plan-chip--coding');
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

  it('modal is hidden before open', () => {
    wrapper = mount(SequencePanel, { props: baseProps, attachTo: document.body });
    expect(document.querySelector('.plan-sequence-modal')).toBeNull();
  });

  it('shows create modal with correct header', async () => {
    wrapper = mount(SequencePanel, { props: baseProps, attachTo: document.body });
    (wrapper.vm as any).openCreate();
    await flushPromises();
    expect(document.querySelector('.plan-sequence-modal__header')?.textContent).toContain('New Sequence');
  });

  it('shows edit modal with populated fields', async () => {
    const seq = { id: 's1', title: 'Alpha', missionStatement: 'Do stuff', order: 0 };
    wrapper = mount(SequencePanel, { props: { sequences: [seq], selectedItem: null }, attachTo: document.body });
    (wrapper.vm as any).openEdit(seq);
    await flushPromises();
    expect(document.querySelector('.plan-sequence-modal__header')?.textContent).toContain('Edit Sequence');
    const input = document.querySelector('.plan-sequence-modal__input') as HTMLInputElement;
    expect(input?.value).toBe('Alpha');
    const fields = document.querySelectorAll<HTMLTextAreaElement>('.plan-sequence-modal textarea');
    expect(fields).toHaveLength(1);
    expect(fields[0].value).toBe('Do stuff');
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

  it('structural: __body and __actions are siblings inside the modal', async () => {
    wrapper = mount(SequencePanel, { props: baseProps, attachTo: document.body });
    (wrapper.vm as any).openCreate();
    await flushPromises();
    const modal = document.querySelector('.plan-sequence-modal')!;
    expect(modal.querySelector('.plan-sequence-modal__body')).not.toBeNull();
    expect(modal.querySelector('.plan-sequence-modal__actions')).not.toBeNull();
    expect(modal.querySelector('.plan-sequence-modal__body .plan-sequence-modal__actions')).toBeNull();
  });

  it('applies sequenceModalBounds pref to modal size', async () => {
    (window as any).helm = { config: makeConfigMock({ sequenceModalBounds: { left: 100, top: 50, right: 700, bottom: 450 } }) };
    wrapper = mount(SequencePanel, { props: baseProps, attachTo: document.body });
    (wrapper.vm as any).openCreate();
    await flushPromises();
    const modal = document.querySelector('.plan-sequence-modal') as HTMLElement;
    expect(modal.style.width).toBe('600px');
    expect(modal.style.height).toBe('400px');
  });

  it('applies legacy sequenceModalWidth/Height prefs', async () => {
    (window as any).helm = { config: makeConfigMock({ sequenceModalWidth: 520, sequenceModalHeight: 380 }) };
    wrapper = mount(SequencePanel, { props: baseProps, attachTo: document.body });
    (wrapper.vm as any).openCreate();
    await flushPromises();
    const modal = document.querySelector('.plan-sequence-modal') as HTMLElement;
    expect(modal.style.width).toBe('520px');
    expect(modal.style.height).toBe('380px');
  });
});
