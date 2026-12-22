import { describe, it, expect, vi } from 'vitest';
import { useDockWorkspace } from '../../renderer/composables/useDockWorkspace';
import { createDockViewRouting } from '../../renderer/composables/useDockViewRouting';
import { PANE_CHAT, PANE_PLAN_SCREEN, PANE_TERMINAL } from '../../renderer/dock-types';

async function shell() {
  const dock = useDockWorkspace();
  await dock.loadPersisted();
  const bindPlansToActiveSession = vi.fn();
  const routing = createDockViewRouting({
    dock,
    artifacts: { showPanel: vi.fn(), hidePanel: vi.fn() },
    bindPlansToActiveSession,
  });
  return { dock, routing, bindPlansToActiveSession };
}

describe('dock view routing', () => {
  it('restores a closed Plans pane and points it at the session once, not on every focus', async () => {
    const { dock, routing, bindPlansToActiveSession } = await shell();
    routing.closeDockPane(PANE_PLAN_SCREEN);

    routing.activateDockPane(PANE_PLAN_SCREEN);
    expect(dock.isVisible(PANE_PLAN_SCREEN)).toBe(true);
    expect(dock.focusedPaneId.value).toBe(PANE_PLAN_SCREEN);

    // The user may have switched the canvas to another project since.
    routing.activateDockPane(PANE_PLAN_SCREEN);
    expect(bindPlansToActiveSession).toHaveBeenCalledTimes(1);
  });

  it('Back from a Plans tab goes to the terminal', async () => {
    const { dock, routing } = await shell();
    routing.activateDockPane(PANE_PLAN_SCREEN);
    routing.leavePlans();
    expect(dock.isVisible(PANE_TERMINAL)).toBe(true);
  });

  it('Back from Plans in its own dock keeps the Chat beside it', async () => {
    const { dock, routing } = await shell();
    dock.dockToEdge(PANE_PLAN_SCREEN, 'right');
    routing.activateDockPane(PANE_CHAT);
    dock.focusPane(PANE_PLAN_SCREEN);

    routing.leavePlans();

    expect(dock.isVisible(PANE_CHAT)).toBe(true);
    expect(dock.isVisible(PANE_PLAN_SCREEN)).toBe(true);
    expect(dock.focusedPaneId.value).toBe(PANE_CHAT);
  });
});
