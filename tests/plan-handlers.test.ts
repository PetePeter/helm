/**
 * Tests for plan IPC handlers.
 *
 * Verifies plan:* channels route correctly to PlanManager methods
 * and plan:changed events forward to the renderer window.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock electron ipcMain before importing handler
const handlers = new Map<string, Function>();
const electronMockState = vi.hoisted(() => {
  const browserWindowInstances: Array<any> = [];
  const BrowserWindowMock = vi.fn(function BrowserWindow(this: any, options: Record<string, unknown>) {
    this.id = browserWindowInstances.length + 201;
    this.options = options;
    this.loadFile = vi.fn();
    this.on = vi.fn();
    this.webContents = { on: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn() };
    this.isDestroyed = vi.fn(() => false);
    this.isMinimized = vi.fn(() => false);
    this.restore = vi.fn();
    this.show = vi.fn();
    this.focus = vi.fn();
    browserWindowInstances.push(this);
  });
  const getAllWindows = vi.fn(() => []);
  return { browserWindowInstances, BrowserWindowMock, getAllWindows };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      handlers.set(channel, handler);
    }),
  },
  BrowserWindow: Object.assign(electronMockState.BrowserWindowMock, {
    getAllWindows: electronMockState.getAllWindows,
  }),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// PlanManager now self-saves — mock persistence so no disk I/O occurs
vi.mock('../src/session/persistence.js', () => ({
  savePlanFile: vi.fn(),
  deletePlanFile: vi.fn(),
  listPlanFiles: vi.fn(() => []),
  loadPlanFile: vi.fn(() => null),
  loadDependencies: vi.fn(() => []),
  saveDependencies: vi.fn(),
  cleanupOrphanDependencies: vi.fn(() => ({ removed: 0, deps: [] })),
  loadPlanSequences: vi.fn(() => []),
  savePlanSequences: vi.fn(),
}));

import { setupPlanHandlers } from '../src/electron/ipc/plan-handlers.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { WindowManager } from '../src/electron/window-manager.js';

describe('plan IPC handlers', () => {
  let planManager: PlanManager;
  let windowManager: WindowManager;
  let suggestionService: { accept: ReturnType<typeof vi.fn>; reject: ReturnType<typeof vi.fn> };
  let attachmentManager: { deletePlanAttachments: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    handlers.clear();
    electronMockState.browserWindowInstances.length = 0;
    electronMockState.BrowserWindowMock.mockClear();
    electronMockState.getAllWindows.mockClear();
    planManager = new PlanManager();
    windowManager = new WindowManager();
    suggestionService = {
      accept: vi.fn(() => ({ ok: true })),
      reject: vi.fn(() => ({ ok: true, deleted: false })),
    };
    attachmentManager = { deletePlanAttachments: vi.fn() };
    setupPlanHandlers(planManager, windowManager, undefined, undefined, () => suggestionService as never, attachmentManager as never);
  });

  // ─── Registration ─────────────────────────────────────

  // ─── CRUD ──────────────────────────────────────────────

  it('plan:delete archives item and returns true', async () => {
    const created = await handlers.get('plan:create')!({}, '/proj', 'Gone', '');
    const result = await handlers.get('plan:delete')!({}, created.id);
    expect(result).toBe(true);

    const items = await handlers.get('plan:list')!({}, '/proj');
    expect(items).toHaveLength(0);
    expect(planManager.getItem(created.id)?.archivedAt).toEqual(expect.any(Number));
    expect(attachmentManager.deletePlanAttachments).not.toHaveBeenCalled();
  });

  it('routes generic deletion of a suggested plan through the reject service', async () => {
    suggestionService.reject.mockImplementationOnce((id: string) => {
      const deleted = planManager.delete(id);
      return { ok: true, deleted };
    });
    const suggested = planManager.createSuggested('/proj', 'Suggested', 'Awaiting triage');

    const result = await handlers.get('plan:delete')!({}, suggested.id);

    expect(result).toBe(true);
    expect(suggestionService.reject).toHaveBeenCalledWith(suggested.id);
    expect(planManager.getItem(suggested.id)?.archivedAt).toEqual(expect.any(Number));
    expect(attachmentManager.deletePlanAttachments).not.toHaveBeenCalled();
  });

  it('plan:getItem resolves a P-00xx ref, so a task card can open its watched plan', async () => {
    const created = await handlers.get('plan:create')!({}, '/proj', 'Watched', '');
    const found = await handlers.get('plan:getItem')!({}, created.humanId);
    expect(found.id).toBe(created.id);
  });

  // ─── Dependencies ──────────────────────────────────────

  it('plan:addDep returns false for cross-directory items', async () => {
    const a = await handlers.get('plan:create')!({}, '/proj1', 'A', '');
    const b = await handlers.get('plan:create')!({}, '/proj2', 'B', '');

    const result = await handlers.get('plan:addDep')!({}, a.id, b.id);
    expect(result).toBe(false);
  });

  // ─── Lifecycle ─────────────────────────────────────────

  it('plan:complete returns null for non-doing item', async () => {
    const item = await handlers.get('plan:create')!({}, '/proj', 'Task', '');
    // item is startable, not doing
    const result = await handlers.get('plan:complete')!({}, item.id);
    expect(result).toBeNull();
  });

  it('routes accept and reject commands to the shared suggestion service', async () => {
    expect(await handlers.get('plan:acceptSuggestion')!({}, 'suggestion-1')).toEqual({ ok: true });
    expect(await handlers.get('plan:rejectSuggestion')!({}, 'suggestion-2')).toEqual({ ok: true, deleted: false });
    expect(suggestionService.accept).toHaveBeenCalledWith('suggestion-1');
    expect(suggestionService.reject).toHaveBeenCalledWith('suggestion-2');
  });

  it('reuses the planner window recorded by WindowManager for its directory', async () => {
    const dirPath = 'X:\\coding\\gamepad-cli-hub';

    await handlers.get('plan:popOut')!({}, dirPath);
    const reopened = await handlers.get('plan:popOut')!({}, dirPath);

    expect(reopened).toEqual({ success: true, windowId: 201, reused: true });
    expect(electronMockState.BrowserWindowMock).toHaveBeenCalledTimes(1);
  });

  // ─── Queries ───────────────────────────────────────────

  // ─── Cascading startable after completion ──────────────

  it('completing a dependency unblocks dependents', async () => {
    const a = await handlers.get('plan:create')!({}, '/proj', 'A', '');
    const b = await handlers.get('plan:create')!({}, '/proj', 'B', '');
    await handlers.get('plan:addDep')!({}, a.id, b.id);

    // B is planning (blocked by A)
    let bItem = (await handlers.get('plan:list')!({}, '/proj')).find((i: any) => i.id === b.id);
    expect(bItem.status).toBe('planning');

    // Complete A → B becomes ready
    await handlers.get('plan:apply')!({}, a.id);
    await handlers.get('plan:complete')!({}, a.id, 'Completed this task successfully');

    bItem = (await handlers.get('plan:list')!({}, '/proj')).find((i: any) => i.id === b.id);
    expect(bItem.status).toBe('ready');
  });
});
