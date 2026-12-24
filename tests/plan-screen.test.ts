/**
 * Plan screen bridge tests.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockPlanList = vi.fn();
const mockPlanDeps = vi.fn();
const mockPlanUpdate = vi.fn();
const mockPlanDelete = vi.fn();
const mockPlanComplete = vi.fn();
const mockPlanApply = vi.fn();
const mockPlanSetState = vi.fn();
const mockPlanCreate = vi.fn();
const mockPlanAddDep = vi.fn();
const mockPlanRemoveDep = vi.fn();
const mockPlanSequenceList = vi.fn();
const mockPlanSequenceCreate = vi.fn();
const mockPlanSequenceUpdate = vi.fn();
const mockPlanSequenceAssign = vi.fn();
const mockPlanSequenceDelete = vi.fn();
const mockPlanSequenceDeleteWithPlans = vi.fn();
const mockPlanExportDirectory = vi.fn();
const mockPlanOpenExternal = vi.fn();
const mockPlanWriteFile = vi.fn();
const mockPlanReadFile = vi.fn();
const mockPlanClearCompleted = vi.fn();
const mockPlanCleanupCounts = vi.fn();
const mockPlanClearEmptySequences = vi.fn();
const mockWriteTempContent = vi.fn();
const mockDialogShowSaveFile = vi.fn();
const mockDialogShowOpenFile = vi.fn();
const mockDeliverPromptSequence = vi.fn();
const mockShowPlanDeleteConfirm = vi.fn();
const mockHidePlanDeleteConfirm = vi.fn();
const mockComputeLayout = vi.fn();
const bulkCleanup = { title: '', lines: [] as { count: number; noun: string }[], dirName: '', visible: false };
let cleanupCallback: (() => Promise<void>) | null = null;

// Spread the real module: a bare stub breaks any transitive import that needs
// another Vue export (modal-bridge pulls in composables that call `ref`).
vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return {
    ...actual,
    reactive: (obj: unknown) => obj,
    watch: (_source: unknown, _cb: unknown, _options?: unknown) => (() => void 0),
  };
});

vi.mock('../renderer/plans/plan-layout.js', () => ({
  computeLayout: (...args: unknown[]) => mockComputeLayout(...args),
}));

vi.mock('../renderer/sequence-delivery.js', () => ({
  deliverPromptSequence: (...args: unknown[]) => mockDeliverPromptSequence(...args),
}));

vi.mock('../renderer/stores/modal-bridge.js', () => ({
  showPlanDeleteConfirm: (...args: unknown[]) => mockShowPlanDeleteConfirm(...args),
  hidePlanDeleteConfirm: (...args: unknown[]) => mockHidePlanDeleteConfirm(...args),
  bulkCleanup,
  setBulkCleanupCallback: (cb: () => Promise<void>) => { cleanupCallback = cb; },
}));

vi.mock('../renderer/state.js', () => ({
  state: {
    activeSessionId: 'session-1',
    sessions: [
      { id: 'session-1', workingDir: '/test/dir' },
      { id: 'session-2', workingDir: '/other/dir' },
    ],
  },
}));

function fakeLayout(ids: string[]) {
  return {
    nodes: ids.map((id, index) => ({ id, x: 60 + index * 280, y: 60, layer: index, order: 0 })),
    width: 60 + ids.length * 280 + 60,
    height: 220,
  };
}

function planItem(id: string, title = id) {
  return { id, dirPath: '/test/dir', title, description: title, status: 'planning', createdAt: 1, updatedAt: 1 };
}

async function flushAsyncHandlers(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

let uninstallKeyRouter: (() => void) | null = null;

/**
 * Planner keys are a `pane`-scope router handler registered at module load, so
 * the router must be installed from the same module graph — after
 * `vi.resetModules()` — for dispatched events to reach it.
 */
async function getModule() {
  const mod = await import('../renderer/plans/plan-screen.js');
  // These suites cover the canvas; the list view is the default and tested on its own.
  (await import('../renderer/plans/plan-list-state.js')).planListState.view = 'canvas';
  const { installKeyRouter } = await import('../renderer/keyboard/router.js');
  uninstallKeyRouter?.();
  uninstallKeyRouter = installKeyRouter({
    getActiveSessionId: () => 'session-1',
    getFocusedPane: () => 'plan-screen',
    isPaneVisible: () => true,
    isModalOpen: () => false,
  });
  return mod;
}

afterEach(() => {
  uninstallKeyRouter?.();
  uninstallKeyRouter = null;
});

describe('plan screen bridge', () => {
  beforeEach(() => {
    vi.resetModules();
    bulkCleanup.title = '';
    bulkCleanup.lines = [];
    bulkCleanup.dirName = '';
    bulkCleanup.visible = false;
    cleanupCallback = null;

    mockPlanList.mockReset();
    mockPlanDeps.mockReset();
    mockPlanUpdate.mockReset();
    mockPlanDelete.mockReset();
    mockPlanComplete.mockReset();
    mockPlanApply.mockReset();
    mockPlanSetState.mockReset();
    mockPlanCreate.mockReset();
    mockPlanAddDep.mockReset();
    mockPlanRemoveDep.mockReset();
    mockPlanSequenceList.mockReset();
    mockPlanSequenceCreate.mockReset();
    mockPlanSequenceUpdate.mockReset();
    mockPlanSequenceAssign.mockReset();
    mockPlanSequenceDelete.mockReset();
    mockPlanSequenceDeleteWithPlans.mockReset();
    mockPlanExportDirectory.mockReset();
    mockPlanOpenExternal.mockReset();
    mockPlanWriteFile.mockReset();
    mockPlanReadFile.mockReset();
    mockPlanClearCompleted.mockReset();
    mockPlanCleanupCounts.mockReset();
    mockPlanClearEmptySequences.mockReset();
    mockWriteTempContent.mockReset();
    mockDialogShowSaveFile.mockReset();
    mockDialogShowOpenFile.mockReset();
    mockDeliverPromptSequence.mockReset();
    mockShowPlanDeleteConfirm.mockReset();
    mockHidePlanDeleteConfirm.mockReset();
    mockComputeLayout.mockReset();
    mockPlanSequenceList.mockResolvedValue([]);

    (window as any).gamepadCli = {
      planList: mockPlanList,
      planGetItem: async (id: string) => (await mockPlanList()).find((item: { id: string }) => item.id === id) ?? null,
      planDeps: mockPlanDeps,
      planUpdate: mockPlanUpdate,
      planDelete: mockPlanDelete,
      planComplete: mockPlanComplete,
      planApply: mockPlanApply,
      planSetState: mockPlanSetState,
      planCreate: mockPlanCreate,
      planAddDep: mockPlanAddDep,
      planRemoveDep: mockPlanRemoveDep,
      planSequenceList: mockPlanSequenceList,
      planSequenceCreate: mockPlanSequenceCreate,
      planSequenceUpdate: mockPlanSequenceUpdate,
      planSequenceDelete: mockPlanSequenceDelete,
      planSequenceAssign: mockPlanSequenceAssign,
      planSequenceDeleteWithPlans: mockPlanSequenceDeleteWithPlans,
      planExportDirectory: mockPlanExportDirectory,
      planOpenExternal: mockPlanOpenExternal,
      planWriteFile: mockPlanWriteFile,
      planReadFile: mockPlanReadFile,
      planClearCompleted: mockPlanClearCompleted,
      planCleanupCounts: mockPlanCleanupCounts,
      planClearEmptySequences: mockPlanClearEmptySequences,
      planAttachmentHasAny: vi.fn().mockResolvedValue({}),
      writeTempContent: mockWriteTempContent,
      dialogShowSaveFile: mockDialogShowSaveFile,
      dialogShowOpenFile: mockDialogShowOpenFile,
      configGetPlanFilters: vi.fn().mockResolvedValue({
        types: { bug: 'either', feature: 'either', research: 'either', untyped: 'either' },
        statuses: { planning: 'either', ready: 'either', coding: 'either', review: 'either', blocked: 'either', done: 'either' },
        hasAttachment: { yes: 'either', no: 'either' },
      }),
      configSetPlanFilters: vi.fn().mockResolvedValue(undefined),
    };
  });

  it('keeps new plans foreground while related focus is active until refresh or link', async () => {
    const mod = await getModule();
    const opener = vi.fn();
    const initialItems = [planItem('a'), planItem('b'), planItem('c')];
    const withNewItem = [...initialItems, planItem('n', 'New Plan')];
    mockPlanList
      .mockResolvedValueOnce(initialItems)
      .mockResolvedValueOnce(withNewItem)
      .mockResolvedValueOnce(withNewItem)
      .mockResolvedValueOnce(withNewItem);
    mockPlanDeps
      .mockResolvedValueOnce([{ fromId: 'a', toId: 'b' }])
      .mockResolvedValueOnce([{ fromId: 'a', toId: 'b' }])
      .mockResolvedValueOnce([{ fromId: 'a', toId: 'b' }])
      .mockResolvedValueOnce([{ fromId: 'a', toId: 'b' }, { fromId: 'a', toId: 'n' }]);
    mockComputeLayout.mockImplementation((layoutItems: typeof initialItems) => fakeLayout(layoutItems.map((item) => item.id)));
    mockPlanCreate.mockResolvedValue({ id: 'n' });
    mockPlanAddDep.mockResolvedValue(undefined);
    mod.setPlanEditorOpener(opener);

    await mod.showPlanScreen('/test/dir');
    mod.toggleRelatedFocus();
    await mod.onPlanAddNode();

    expect(mod.planScreenState.relatedTransientIds.has('n')).toBe(true);
    expect(mod.isPlanRelatedBackground('n')).toBe(false);
    expect(mod.isPlanRelatedBackground('c')).toBe(true);

    await mod.refreshCanvasIfVisible();
    expect(mod.planScreenState.relatedTransientIds.has('n')).toBe(false);
    expect(mod.isPlanRelatedBackground('n')).toBe(true);

    await mod.onPlanAddDependency('a', 'n');
    expect(mod.planScreenState.relatedTransientIds.has('n')).toBe(false);
    expect(mod.planScreenState.relatedFocusIds.has('n')).toBe(true);
    expect(mod.isPlanRelatedBackground('n')).toBe(false);
  });

  it('routes sequence with plans deletes through the confirmation bridge', async () => {
    const mod = await getModule();
    const sequence = { id: 'seq-1', title: 'Release Train', missionStatement: '', planIds: ['a'] };
    mockPlanList.mockResolvedValue([planItem('a')]);
    mockPlanDeps.mockResolvedValue([]);
    mockPlanSequenceList.mockResolvedValue([sequence]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));
    mockPlanSequenceDeleteWithPlans.mockResolvedValue(true);

    await mod.showPlanScreen('/test/dir');
    await mod.onPlanDeleteSequenceWithPlans('seq-1');

    expect(mockPlanSequenceDeleteWithPlans).not.toHaveBeenCalled();
    expect(mockShowPlanDeleteConfirm).toHaveBeenCalledWith(
      'Release Train',
      expect.any(Function),
      expect.objectContaining({
        itemKind: 'sequence and all contained plans',
        title: 'Archive Sequence + Plans',
        message: 'Archive sequence "Release Train" and all its plans? They will remain available in the Archive.',
        confirmLabel: 'Archive All',
      }),
    );
    await mockShowPlanDeleteConfirm.mock.calls[0][1]();
    await flushAsyncHandlers();
    expect(mockPlanSequenceDeleteWithPlans).toHaveBeenCalledWith('seq-1');
  });

  it('ignores stale planner reloads that resolve after a newer one', async () => {
    const mod = await getModule();
    // Local stand-in for Promise.withResolvers, which requires Node 22+;
    // keeps the test running on Node 20 (e.g. macOS CI/dev machines).
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const firstList = deferred<any[]>();
    const firstDeps = deferred<any[]>();
    const secondList = deferred<any[]>();
    const secondDeps = deferred<any[]>();

    mockPlanList.mockResolvedValueOnce([planItem('initial')]);
    mockPlanDeps.mockResolvedValueOnce([]);
    mockComputeLayout.mockImplementation((layoutItems: Array<{ id: string }>) => fakeLayout(layoutItems.map((item) => item.id)));

    await mod.showPlanScreen('/test/dir');

    mockPlanList
      .mockReturnValueOnce(firstList.promise)
      .mockReturnValueOnce(secondList.promise);
    mockPlanDeps
      .mockReturnValueOnce(firstDeps.promise)
      .mockReturnValueOnce(secondDeps.promise);
    mockPlanSequenceList.mockResolvedValue([]);

    const refreshOne = mod.refreshCanvasIfVisible();
    const refreshTwo = mod.refreshCanvasIfVisible();

    secondList.resolve([planItem('fresh')]);
    secondDeps.resolve([]);
    await refreshTwo;

    firstList.resolve([planItem('stale')]);
    firstDeps.resolve([]);
    await refreshOne;

    expect(mod.planScreenState.items.map((item) => item.id)).toEqual(['fresh']);
  });

  it('keeps saving the originally opened plan after selection moves to another node', async () => {
    const mod = await getModule();
    const opener = vi.fn();
    const items = [
      planItem('a', 'Plan A'),
      planItem('b', 'Plan B'),
    ];
    mockPlanList.mockResolvedValue(items);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a', 'b']));
    mod.setPlanEditorOpener(opener);

    await mod.showPlanScreen('/test/dir');
    mod.onPlanNodeEdit('a');

    const callbacks = opener.mock.calls[0][2];
    mod.onPlanNodeClick('b');
    await callbacks.onSave({
      title: 'Plan A updated',
      description: 'Still editing A',
      status: 'planning',
    });

    expect(mod.getSelectedPlanId()).toBe('b');
    expect(mockPlanUpdate).toHaveBeenCalledWith('a', {
      title: 'Plan A updated',
      description: 'Still editing A',
    });
    expect(mockPlanSetState).toHaveBeenCalledWith('a', 'planning', undefined);
  });

  it('loads and saves attachment filters without dropping them back to defaults', async () => {
    const configGetPlanFilters = vi.fn().mockResolvedValue({
      types: { bug: 'either', feature: 'no', research: 'either', untyped: 'either' },
      statuses: { planning: 'either', ready: 'either', coding: 'either', review: 'either', blocked: 'either', done: 'no' },
      hasAttachment: { yes: 'either', no: 'yes' },
    });
    const configSetPlanFilters = vi.fn().mockResolvedValue(undefined);
    (window as any).gamepadCli.configGetPlanFilters = configGetPlanFilters;
    (window as any).gamepadCli.configSetPlanFilters = configSetPlanFilters;
    const mod = await getModule();
    const item = planItem('a');
    mockPlanList.mockResolvedValue([item]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));

    await mod.showPlanScreen('/test/dir');

    expect(mod.planScreenState.filters.hasAttachment).toEqual({ yes: 'either', no: 'yes' });

    mod.toggleHasAttachmentFilter('yes');
    await flushAsyncHandlers();
    expect(configSetPlanFilters).toHaveBeenCalledWith(expect.objectContaining({
      hasAttachment: { yes: 'yes', no: 'yes' },
    }));
  });

  it('keeps persisting the live filters after a reset (regression: reset detached the preference ref)', async () => {
    const configSetPlanFilters = vi.fn().mockResolvedValue(undefined);
    (window as any).gamepadCli.configSetPlanFilters = configSetPlanFilters;
    const mod = await getModule();
    mockPlanList.mockResolvedValue([planItem('a')]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));

    await mod.showPlanScreen('/test/dir');
    mod.resetFilters();
    await flushAsyncHandlers();
    mod.toggleStatusFilter('done');
    await flushAsyncHandlers();

    expect(configSetPlanFilters.mock.calls.at(-1)?.[0].statuses.done).toBe('yes');
  });

  it('ignores a retired saved Auto filter while applying type, status and attachment choices', async () => {
    const filters = {
      types: { bug: 'yes', feature: 'no', research: 'either', untyped: 'either' },
      statuses: { planning: 'yes', ready: 'no', coding: 'either', review: 'either', blocked: 'either', done: 'either', suggested: 'either' },
      hasAttachment: { yes: 'no', no: 'yes' },
    };
    (window as any).gamepadCli.configGetPlanFilters = vi.fn().mockResolvedValue({ ...filters, auto: 'yes' });
    const mod = await getModule();
    await flushAsyncHandlers();
    mockPlanList.mockResolvedValue([
      { ...planItem('visible'), type: 'bug' },
      { ...planItem('wrong-type'), type: 'feature' },
      { ...planItem('wrong-status'), type: 'bug', status: 'ready' },
    ]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockImplementation((items: Array<{ id: string }>) => fakeLayout(items.map(item => item.id)));
    await mod.showPlanScreen('/test/dir');
    expect(mod.planScreenState.layout.nodes.map(node => node.id)).toEqual(['visible']);
    expect(mod.planScreenState.filters).toEqual(filters);
  });

  describe('text filter', () => {
    async function showWith(items: Array<ReturnType<typeof planItem> & { humanId?: string; type?: string }>, deps: Array<{ fromId: string; toId: string }> = []) {
      const mod = await getModule();
      mockPlanList.mockResolvedValue(items);
      mockPlanDeps.mockResolvedValue(deps);
      mockComputeLayout.mockImplementation((layoutItems: Array<{ id: string }>, layoutDeps: unknown[] = []) => ({
        ...fakeLayout(layoutItems.map((item) => item.id)),
        deps: layoutDeps,
      }));
      await mod.showPlanScreen('/test/dir');
      return mod;
    }

    afterEach(async () => { (await getModule()).setTextFilter(''); });

    it('drops dependencies touching hidden plans', async () => {
      const mod = await showWith(
        [planItem('a', 'auth'), planItem('b', 'auth too'), planItem('c', 'other')],
        [{ fromId: 'a', toId: 'b' }, { fromId: 'b', toId: 'c' }],
      );
      mod.setTextFilter('auth');
      const lastDeps = mockComputeLayout.mock.calls.at(-1)?.[1];
      expect(lastDeps).toEqual([{ fromId: 'a', toId: 'b' }]);
    });
  });

  it('coerces old boolean filter preferences to either', async () => {
    const legacyFilters = {
      types: { bug: false, feature: true, research: false, untyped: true },
      statuses: { planning: false, ready: true, coding: false, review: true, blocked: false, done: false },
      hasAttachment: { yes: true, no: false },
    };
    const configGetPlanFilters = vi.fn().mockResolvedValue(legacyFilters);
    (window as any).gamepadCli.configGetPlanFilters = configGetPlanFilters;
    mockPlanList.mockResolvedValue([]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout([]));

    const mod = await getModule();
    await mod.showPlanScreen('/test/dir');
    await flushAsyncHandlers();

    expect(mod.planScreenState.filters.types).toEqual({ bug: 'either', feature: 'either', research: 'either', untyped: 'either' });
    expect(mod.planScreenState.filters.statuses).toEqual({ planning: 'either', ready: 'either', coding: 'either', review: 'either', blocked: 'either', done: 'either', suggested: 'either' });
    expect(mod.planScreenState.filters.hasAttachment).toEqual({ yes: 'either', no: 'either' });
  });

  it('does not assign the active session when saving an unowned plan as review', async () => {
    const mod = await getModule();
    const opener = vi.fn();
    const item = { id: 'a', dirPath: '/test/dir', title: 'A', description: 'Alpha', status: 'ready', createdAt: 1, updatedAt: 1 };
    mockPlanList.mockResolvedValue([item]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));
    mockPlanUpdate.mockResolvedValue(undefined);
    mockPlanSetState.mockResolvedValue(undefined);
    mod.setPlanEditorOpener(opener);

    await mod.showPlanScreen('/test/dir');
    mod.handlePlanScreenAction('A');

    const callbacks = opener.mock.calls[0][2];
    await callbacks.onSave({
      title: 'Updated',
      description: 'Updated body',
      status: 'review',
    });

    expect(mockPlanSetState).toHaveBeenCalledWith('a', 'review', undefined);
  });

  it('saves an explicit planning status without forcing it back to ready', async () => {
    const mod = await getModule();
    const opener = vi.fn();
    const item = { id: 'a', dirPath: '/test/dir', title: 'A', description: 'Alpha', status: 'ready', createdAt: 1, updatedAt: 1 };
    mockPlanList.mockResolvedValue([item]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));
    mockPlanUpdate.mockResolvedValue(undefined);
    mockPlanSetState.mockResolvedValue(undefined);
    mod.setPlanEditorOpener(opener);

    await mod.showPlanScreen('/test/dir');
    mod.handlePlanScreenAction('A');

    const callbacks = opener.mock.calls[0][2];
    await callbacks.onSave({
      title: 'Updated',
      description: 'Updated body',
      status: 'planning',
    });

    expect(mockPlanSetState).toHaveBeenCalledWith('a', 'planning', undefined);
  });

  it('saves done through planComplete with completion notes', async () => {
    const mod = await getModule();
    const opener = vi.fn();
    const item = { id: 'a', dirPath: '/test/dir', title: 'A', description: 'Alpha', status: 'review', createdAt: 1, updatedAt: 1 };
    mockPlanList.mockResolvedValue([item]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));
    mockPlanUpdate.mockResolvedValue(undefined);
    mockPlanComplete.mockResolvedValue(undefined);
    mod.setPlanEditorOpener(opener);

    await mod.showPlanScreen('/test/dir');
    mod.handlePlanScreenAction('A');

    const callbacks = opener.mock.calls[0][2];
    await callbacks.onSave({
      title: 'Updated',
      description: 'Updated body',
      status: 'done',
      stateInfo: 'Reviewed and completed',
    });

    expect(mockPlanComplete).toHaveBeenCalledWith('a', 'Reviewed and completed');
    expect(mockPlanSetState).not.toHaveBeenCalled();
  });

  it('routes archive requests through the confirmation bridge and archives through planDelete', async () => {
    const mod = await getModule();
    const item = { ...planItem('a', 'A'), humanId: 'P-9011' };
    mockPlanList.mockResolvedValue([item]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['a']));
    mockPlanDelete.mockResolvedValue(undefined);

    await mod.showPlanScreen('/test/dir');
    mod.handlePlanScreenAction('X');

    expect(mockShowPlanDeleteConfirm).toHaveBeenCalledWith('A', expect.any(Function), expect.objectContaining({
      title: 'Archive Plan',
      message: 'Archive "A"? It can still be opened by its P-number (P-9011) in the Archive.',
      confirmLabel: 'Archive',
    }));
    const confirmCallback = mockShowPlanDeleteConfirm.mock.calls[0][1];
    await confirmCallback();
    expect(mockPlanDelete).toHaveBeenCalledWith('a');
  });

  it('routes canvas delete events through the archive confirmation and planDelete', async () => {
    const mod = await getModule();
    mockPlanList.mockResolvedValue([{ ...planItem('canvas-plan', 'Canvas plan'), humanId: 'P-9012' }]);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(fakeLayout(['canvas-plan']));
    mockPlanDelete.mockResolvedValue(undefined);

    await mod.showPlanScreen('/test/dir');
    mod.onPlanNodeDelete('canvas-plan');

    expect(mockShowPlanDeleteConfirm).toHaveBeenCalledWith('Canvas plan', expect.any(Function), expect.objectContaining({
      title: 'Archive Plan',
      message: 'Archive "Canvas plan"? It can still be opened by its P-number (P-9012) in the Archive.',
      confirmLabel: 'Archive',
    }));
    await mockShowPlanDeleteConfirm.mock.calls[0][1]();
    expect(mockPlanDelete).toHaveBeenCalledWith('canvas-plan');
  });

  describe('bulk cleanup (P-0805)', () => {
    const counts = { donePlans: 2, emptySequences: 1 };

    async function openScreen() {
      const mod = await getModule();
      mockPlanList.mockResolvedValue([]);
      mockPlanDeps.mockResolvedValue([]);
      mockComputeLayout.mockReturnValue(fakeLayout([]));
      mockPlanCleanupCounts.mockResolvedValue(counts);
      await mod.showPlanScreen('/test/dir');
      return mod;
    }

    it('previews the one-click cleanup with every count it will archive, and archives nothing yet', async () => {
      const mod = await openScreen();
      mod.onPlanCleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockPlanCleanupCounts).toHaveBeenCalledWith('/test/dir');
      expect(bulkCleanup).toMatchObject({
        visible: true,
        title: 'Archive unused items?',
        dirName: 'dir',
        lines: [
          { count: 2, noun: 'completed plan' },
          { count: 1, noun: 'empty sequence' },
        ],
      });
      expect(mockPlanClearCompleted).not.toHaveBeenCalled();
      expect(mockPlanClearEmptySequences).not.toHaveBeenCalled();
    });

    it('on confirm, clears completed plans and then sequences', async () => {
      const mod = await openScreen();
      const order: string[] = [];
      mockPlanClearCompleted.mockImplementation(async () => { order.push('plans'); return 2; });
      mockPlanClearEmptySequences.mockImplementation(async () => { order.push('sequences'); return 1; });
      mod.onPlanCleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));

      await cleanupCallback!();

      expect(order).toEqual(['plans', 'sequences']);
    });
  });
});

// ---------------------------------------------------------------------------
// Keyboard shortcut regression — Ctrl+Shift+N must not be hijacked
// ---------------------------------------------------------------------------
