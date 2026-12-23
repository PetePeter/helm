/**
 * Tests for plan navigation — Plans button on group headers,
 * column navigation extension, plan screen switching,
 * and gamepad D-pad / action-button navigation.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PlanItem } from '../src/types/plan.js';
import type { LayoutResult } from '../renderer/plans/plan-layout.js';

// ---------------------------------------------------------------------------
// Mocks — declared BEFORE vi.mock() calls so hoisted references resolve
// ---------------------------------------------------------------------------

const mockPlanList = vi.fn();
const mockPlanCreate = vi.fn();
const mockPlanDelete = vi.fn();
const mockPlanDeps = vi.fn();

const mockComputeLayout = vi.fn();
const mockShowPlanInEditor = vi.fn();
const mockHideItemEditor = vi.fn();

// Spread the real module: a bare stub breaks any transitive import that needs
// another Vue export (modal-bridge pulls in composables that call `ref`).
vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return {
    ...actual,
    reactive: (obj: any) => obj,
    watch: (_source: unknown, _cb: unknown, _options?: unknown) => (() => void 0),
  };
});

vi.mock('electron', () => ({
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../renderer/plans/plan-layout.js', () => ({
  computeLayout: (...args: unknown[]) => mockComputeLayout(...args),
}));

vi.mock('../renderer/stores/item-editor-registry.js', () => ({
  showPlanInEditor: (...args: unknown[]) => mockShowPlanInEditor(...args),
  hideItemEditor: () => mockHideItemEditor(),
  isItemEditorVisible: () => false,
  handleItemEditorButton: vi.fn(),
}));

vi.mock('../renderer/state.js', () => ({
  state: {
    activeSessionId: 'session-1',
    sessions: [
      { id: 'session-1', name: 'Test Session', cliType: 'claude-code', processId: 1, workingDir: '/test/dir' },
    ],
    planCodingCounts: new Map(),
    planStartableCounts: new Map(),
  },
}));

vi.mock('../renderer/utils.js', () => ({
  escapeHtml: (t: string) => t,
  logEvent: vi.fn(),
  toDirection: (button: string) => {
    const map: Record<string, string> = { DPadUp: 'up', DPadDown: 'down', DPadLeft: 'left', DPadRight: 'right' };
    return map[button] ?? null;
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeItem(overrides: Partial<PlanItem> & { id: string }): PlanItem {
  return {
    dirPath: '/test/dir',
    title: `Item ${overrides.id}`,
    description: `Desc for ${overrides.id}`,
    status: 'planning',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function buildPlanDom(): void {
  document.body.innerHTML = `
    <div id="mainArea" class="panel-right">
      <div class="terminal-container"></div>
    </div>
    <div class="modal-overlay" id="planDeleteConfirmOverlay" aria-hidden="true">
      <div class="modal close-confirm-modal">
        <div class="close-confirm-body" id="planDeleteConfirmBody"></div>
        <div class="modal-footer">
          <button id="planDeleteConfirmCancelBtn">Cancel</button>
          <button id="planDeleteConfirmDeleteBtn">Delete</button>
        </div>
      </div>
    </div>
  `;
}

async function getModule() {
  // Canvas navigation; the list view (the default) has its own tests.
  (await import('../renderer/plans/plan-list-state.js')).planListState.view = 'canvas';
  return await import('../renderer/plans/plan-screen.js');
}

async function getPlanDeleteConfirmModule() {
  return await import('../renderer/stores/modal-bridge.js');
}

/** Flush microtask queue so async fire-and-forget completes. */
async function flush(): Promise<void> {
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
}

// ---------------------------------------------------------------------------
// Original tests — group header Plans button
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Gamepad D-pad navigation on plan canvas
// ---------------------------------------------------------------------------

describe('Project Planner canvas gamepad navigation', () => {
  let mod: Awaited<ReturnType<typeof getModule>>;

  // Two layers: layer 0 has 1 node, layer 1 has 3 nodes
  const items = [
    makeItem({ id: 'a' }),
    makeItem({ id: 'b' }),
    makeItem({ id: 'c' }),
    makeItem({ id: 'd' }),
  ];

  const multiLayerLayout: LayoutResult = {
    nodes: [
      { id: 'a', x: 60, y: 60, layer: 0, order: 0 },
      { id: 'b', x: 340, y: 60, layer: 1, order: 0 },
      { id: 'c', x: 340, y: 200, layer: 1, order: 1 },
      { id: 'd', x: 340, y: 340, layer: 1, order: 2 },
    ],
    width: 600,
    height: 480,
  };

  beforeEach(async () => {
    buildPlanDom();
    mockPlanList.mockReset();
    mockPlanCreate.mockReset();
    mockPlanDelete.mockReset();
    mockPlanDeps.mockReset();
    mockComputeLayout.mockReset();
    mockShowPlanInEditor.mockReset();
    mockHideItemEditor.mockReset();

    (window as any).gamepadCli = {
      planList: mockPlanList,
      planCreate: mockPlanCreate,
      planDelete: mockPlanDelete,
      planDeps: mockPlanDeps,
      planUpdate: vi.fn(),
      planAddDep: vi.fn(),
      planRemoveDep: vi.fn(),
      planComplete: vi.fn(),
      planApply: vi.fn(),
      planAttachmentHasAny: vi.fn().mockResolvedValue({}),
    };

    mod = await getModule();
    mod.setPlanEditorOpener(mockShowPlanInEditor);
    // Ensure hidden state
    mod.hidePlanScreen();
  });

  /** Show the plan screen with the given items and layout. */
  async function openCanvas(
    itemsToShow: PlanItem[] = items,
    layout: LayoutResult = multiLayerLayout,
  ): Promise<void> {
    mockPlanList.mockResolvedValue(itemsToShow);
    mockPlanDeps.mockResolvedValue([]);
    mockComputeLayout.mockReturnValue(layout);
    await mod.showPlanScreen('/test/dir');
  }

  // -----------------------------------------------------------------------
  // D-pad navigation
  // -----------------------------------------------------------------------

  describe('handlePlanScreenDpad', () => {

    it('moves right to next layer (closest Y)', async () => {
      await openCanvas();
      // Auto-selected 'a' (layer 0, y=60)
      expect(mod.getSelectedPlanId()).toBe('a');

      mod.handlePlanScreenDpad('right');
      // Layer 1 nodes: b(y=60), c(y=200), d(y=340). Closest to y=60 is b
      expect(mod.getSelectedPlanId()).toBe('b');
    });

    it('no-ops at layer boundary (rightmost)', async () => {
      await openCanvas();
      mod.handlePlanScreenDpad('right'); // → layer 1
      expect(mod.getSelectedPlanId()).toBe('b');

      const result = mod.handlePlanScreenDpad('right');
      expect(result).toBe(true); // consumed
      expect(mod.getSelectedPlanId()).toBe('b'); // unchanged — no layer 2
    });

    it('picks closest Y when layers have different node counts', async () => {
      // Layer 0: 1 node at y=200, Layer 1: 3 nodes at y=60, y=200, y=340
      const asymmetricLayout: LayoutResult = {
        nodes: [
          { id: 'a', x: 60, y: 200, layer: 0, order: 0 },
          { id: 'b', x: 340, y: 60, layer: 1, order: 0 },
          { id: 'c', x: 340, y: 200, layer: 1, order: 1 },
          { id: 'd', x: 340, y: 340, layer: 1, order: 2 },
        ],
        width: 600,
        height: 480,
      };
      await openCanvas(items, asymmetricLayout);
      expect(mod.getSelectedPlanId()).toBe('a'); // y=200

      mod.handlePlanScreenDpad('right');
      // Closest to y=200 is c (y=200), not b (y=60) or d (y=340)
      expect(mod.getSelectedPlanId()).toBe('c');
    });
  });

  // -----------------------------------------------------------------------
  // Action button handling
  // -----------------------------------------------------------------------

  describe('handlePlanScreenAction', () => {

    it('A selects first node when none selected', async () => {
      // Open with empty selection then manually clear
      const singleLayout: LayoutResult = {
        nodes: [{ id: 'a', x: 60, y: 60, layer: 0, order: 0 }],
        width: 400,
        height: 200,
      };
      await openCanvas([makeItem({ id: 'a' })], singleLayout);
      // showPlanScreen auto-selects, so A should use the selected node
      expect(mod.getSelectedPlanId()).toBe('a');
      mockShowPlanInEditor.mockClear();

      const result = mod.handlePlanScreenAction('A');
      expect(result).toBe(true);
      expect(mockShowPlanInEditor).toHaveBeenCalled();
    });

    it('X opens delete confirmation before deleting', async () => {
      await openCanvas();
      expect(mod.getSelectedPlanId()).toBe('a');

      mockPlanDelete.mockResolvedValue(undefined);
      // After delete, refreshCanvas will be called — set up mocks for it
      mockPlanList.mockResolvedValue([]);
      mockPlanDeps.mockResolvedValue([]);
      mockComputeLayout.mockReturnValue({ nodes: [], width: 0, height: 0 });

      const result = mod.handlePlanScreenAction('X');
      expect(result).toBe(true);
      expect(mockPlanDelete).not.toHaveBeenCalled();

      const { getPlanDeleteCallback } = await import('../renderer/stores/modal-bridge.js');
      const cb = getPlanDeleteCallback();
      expect(cb).not.toBeNull();
      cb!();
      await flush();

      expect(mockPlanDelete).toHaveBeenCalledWith('a');
    });
  });

  // -----------------------------------------------------------------------
  // Auto-select on canvas open
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // Cache lifecycle
  // -----------------------------------------------------------------------
});
