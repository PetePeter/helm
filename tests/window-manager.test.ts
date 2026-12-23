import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { WindowManager } from '../src/electron/window-manager.js';

function makeWindow(id: number, webContentsId: number) {
  return {
    id,
    webContents: { id: webContentsId },
    isDestroyed: vi.fn(() => false),
  } as any;
}

describe('WindowManager terminal renderer ownership', () => {
  let manager: WindowManager;
  let main: any;
  let child: any;

  beforeEach(() => {
    manager = new WindowManager();
    main = makeWindow(1, 11);
    child = makeWindow(2, 22);
    manager.setMainWindow(main);
    manager.registerWindow(child.id, child);
    manager.assignSessionToWindow('session-1', child.id);
  });

  it('recognizes only the mapped renderer as owner', () => {
    expect(manager.isSessionOwnedByWebContents('session-1', 22)).toBe(true);
    expect(manager.isSessionOwnedByWebContents('session-1', 11)).toBe(false);
  });

  it('hands the session to main the moment it is unassigned, so the grid can no longer write to it', () => {
    manager.unassignSession('session-1');
    expect(manager.getWindowForSession('session-1')).toBe(main);
    expect(manager.isSessionOwnedByWebContents('session-1', 22)).toBe(false);
    expect(manager.isSessionOwnedByWebContents('session-1', 11)).toBe(true);
  });

  it('falls back to main when the owning window is destroyed', () => {
    child.isDestroyed.mockReturnValue(true);
    expect(manager.getWindowForSession('session-1')).toBe(main);
  });

  it('tracks planner windows by directory and forgets them when they close', () => {
    const planner = makeWindow(3, 33);
    manager.registerPlannerWindow('X:/project', planner);

    expect(manager.getPlannerWindow('X:/project')).toBe(planner);
    expect(manager.getPlannerWindows()).toEqual([planner]);

    manager.unregisterWindow(planner.id);

    expect(manager.getPlannerWindow('X:/project')).toBeUndefined();
    expect(manager.getPlannerWindows()).toEqual([]);
  });

  it('skips and forgets destroyed planner windows', () => {
    const planner = makeWindow(3, 33);
    manager.registerPlannerWindow('X:/project', planner);
    planner.isDestroyed.mockReturnValue(true);

    expect(manager.getPlannerWindows()).toEqual([]);
    expect(manager.getPlannerWindow('X:/project')).toBeUndefined();
  });
});
