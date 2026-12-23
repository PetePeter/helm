import { describe, it, expect } from 'vitest';
import {
  createDefaultLayout,
  activeTabs,
  applyActiveTabs,
  listPanes,
  listFocusablePanes,
  isDockCollapsed,
  findPaneGroup,
  isPaneHidden,
  movePane,
  dockPaneToEdge,
  canDropPane,
  canDockPaneToEdge,
  canReorderTab,
  reorderTab,
  setActiveTab,
  setDockMode,
  setGroupCollapsed,
  groupCollapseAxis,
  closePane,
  restorePane,
  normalizeNode,
  resizeSplit,
  projectVisibleLayout,
  resizeVisibleSplit,
  validateLayout,
} from '../renderer/dock-layout';
import {
  DOCK_LAYOUT_VERSION,
  DOCK_PANES,
  OUTER_EDGE_RATIO,
  PANE_ARTIFACTS,
  PANE_CHAT,
  PANE_PLAN_DIRECTORIES,
  PANE_PLAN_SCREEN,
  PANE_MEMORIES,
  PANE_TIMESHEET,
  PANE_QUICK_SPAWN,
  PANE_DRAFT,
  PANE_TODOS,
  PANE_WALKTHROUGH,
  PANE_USER_TASKS,
  PANE_SCHEDULER,
  PANE_SESSIONS,
  PANE_TERMINAL,
  type DockNode,
  type DockSide,
  type DockSplitNode,
  type DockWorkspaceLayout,
  type PaneId,
} from '../renderer/dock-types';
import { edgeDockLayout } from './helpers/dock-fixtures';

function group(tabs: string[], activeTab = tabs[0]): DockNode {
  return { type: 'group', tabs, activeTab };
}

function layoutOf(root: DockNode, closed: string[] = []): DockWorkspaceLayout {
  return { version: DOCK_LAYOUT_VERSION, root, closed };
}

/** Which edge dock a pane sits under, or null when it lives in the centre. */
function findDockSideOf(node: DockNode, paneId: string): DockSide | null {
  if (node.type === 'dock') {
    return listPanes(node.child).includes(paneId) ? node.side : null;
  }
  if (node.type === 'split') {
    for (const child of node.children) {
      const side = findDockSideOf(child, paneId);
      if (side) return side;
    }
  }
  return null;
}

describe('default Classic layout', () => {
  const layout = createDefaultLayout();

  it('registers every pane exactly once', () => {
    const panes = listPanes(layout.root);
    expect([...panes, ...layout.closed].sort()).toEqual(DOCK_PANES.map(p => p.id).sort());
    expect(layout.version).toBe(DOCK_LAYOUT_VERSION);
  });

  it('opens sessions and scheduler on the left, views in the centre and the draft below them', () => {
    expect(layout.root).toMatchObject({
      type: 'split',
      direction: 'horizontal',
      children: [
        { type: 'dock', side: 'left', mode: 'pinned', child: { type: 'group', tabs: [PANE_SESSIONS, PANE_SCHEDULER] } },
        {
          type: 'split',
          direction: 'vertical',
          children: [
            { type: 'group', tabs: [PANE_TERMINAL, PANE_CHAT, PANE_ARTIFACTS, PANE_TIMESHEET, PANE_MEMORIES, PANE_PLAN_SCREEN, PANE_USER_TASKS, PANE_WALKTHROUGH], activeTab: PANE_TERMINAL },
            { type: 'group', tabs: [PANE_DRAFT, PANE_TODOS], activeTab: PANE_DRAFT },
          ],
        },
      ],
    });
    expect(layout.closed).toEqual([PANE_QUICK_SPAWN, PANE_PLAN_DIRECTORIES]);
  });

  it('validates as a well-formed layout', () => {
    expect(() => validateLayout(JSON.parse(JSON.stringify(layout)))).not.toThrow();
  });

});

describe('active tab snapshots', () => {
  it('captures each group in tree order and applies a snapshot without mutating the input', () => {
    const layout = createDefaultLayout();

    expect(activeTabs(layout)).toEqual([PANE_SESSIONS, PANE_TERMINAL, PANE_DRAFT]);

    const restored = applyActiveTabs(layout, [PANE_SCHEDULER, PANE_CHAT, PANE_TODOS]);

    expect(activeTabs(restored)).toEqual([PANE_SCHEDULER, PANE_CHAT, PANE_TODOS]);
    expect(activeTabs(layout)).toEqual([PANE_SESSIONS, PANE_TERMINAL, PANE_DRAFT]);
  });

  it('restores a pane after it moves groups and skips closed or unknown panes', () => {
    const layout = createDefaultLayout();
    const moved = movePane(layout, PANE_CHAT, { paneId: PANE_DRAFT, zone: 'center' });
    const restored = applyActiveTabs(moved, [PANE_CHAT]);

    expect(findPaneGroup(restored.root, PANE_CHAT)?.activeTab).toBe(PANE_CHAT);

    const closed = closePane(restored, PANE_DRAFT);
    expect(applyActiveTabs(closed, [PANE_DRAFT, 'unknown-pane' as PaneId])).toBe(closed);
  });

  it('returns the original layout when the snapshot changes no active tabs', () => {
    const layout = createDefaultLayout();

    expect(applyActiveTabs(layout, activeTabs(layout))).toBe(layout);
    expect(applyActiveTabs(layout, ['unknown-pane' as PaneId])).toBe(layout);
  });
});

// Dock behaviour on a layout with an autohide right edge dock, independent of the shipped default.
describe('edge dock layout', () => {
  const layout = edgeDockLayout();

  it('keeps a saved scratchpad tab under its new draft id', () => {
    const saved = JSON.parse(JSON.stringify(layout));
    const draftGroup = findPaneGroup(saved.root, PANE_DRAFT)!;
    draftGroup.tabs = draftGroup.tabs.map((tab: string) => (tab === PANE_DRAFT ? 'scratchpad' : tab));
    draftGroup.activeTab = 'scratchpad';

    const loaded = validateLayout(saved);

    expect(listPanes(loaded.root)).toContain(PANE_DRAFT);
    expect(listPanes(loaded.root)).not.toContain('scratchpad');
  });

  it('walks only pinned panes for focus cycling', () => {
    expect(listFocusablePanes(layout.root)).toEqual([
      PANE_SESSIONS,
      PANE_SCHEDULER,
      PANE_QUICK_SPAWN,
      PANE_PLAN_DIRECTORIES,
      PANE_TERMINAL,
      PANE_CHAT,
      PANE_PLAN_SCREEN,
      PANE_MEMORIES,
      PANE_USER_TASKS,
      PANE_WALKTHROUGH,
      PANE_TIMESHEET,
    ]);
  });

  it('treats a revealed autohide dock as focusable and an unrevealed one as collapsed', () => {
    const artifactsDockNode = (layout.root as { children: DockNode[] }).children
      .find(child => child.type === 'dock' && listPanes(child).includes(PANE_ARTIFACTS))!;

    expect(isDockCollapsed(artifactsDockNode)).toBe(true);
    expect(listFocusablePanes(layout.root)).not.toContain(PANE_ARTIFACTS);

    expect(isDockCollapsed(artifactsDockNode, [PANE_ARTIFACTS])).toBe(false);
    expect(listFocusablePanes(layout.root, [PANE_ARTIFACTS])).toContain(PANE_ARTIFACTS);
  });

  it('keeps a dock uncollapsed while it holds the focused pane', () => {
    const artifactsDockNode = (layout.root as { children: DockNode[] }).children
      .find(child => child.type === 'dock' && listPanes(child).includes(PANE_ARTIFACTS))!;

    expect(isDockCollapsed(artifactsDockNode, [], PANE_ARTIFACTS)).toBe(false);
    expect(isDockCollapsed(artifactsDockNode, [], PANE_TERMINAL)).toBe(true);
  });

  it('collapses a hidden dock even when it is revealed or focused', () => {
    const hidden = setDockMode(layout, PANE_ARTIFACTS, 'hidden');
    const hiddenDock = (hidden.root as { children: DockNode[] }).children
      .find(child => child.type === 'dock' && listPanes(child).includes(PANE_ARTIFACTS))!;

    expect(isDockCollapsed(hiddenDock, [PANE_ARTIFACTS], PANE_ARTIFACTS)).toBe(true);
    expect(listFocusablePanes(hidden.root, [PANE_ARTIFACTS])).not.toContain(PANE_ARTIFACTS);
  });
});

function findDock(node: DockNode, paneId: string): Extract<DockNode, { type: 'dock' }> | null {
  if (node.type === 'dock') {
    if (listPanes(node.child).includes(paneId)) return node;
    return null;
  }
  if (node.type === 'split') {
    for (const child of node.children) {
      const hit = findDock(child, paneId);
      if (hit) return hit;
    }
  }
  return null;
}

describe('movePane', () => {
  it('tabs a pane into the target group on a center drop', () => {
    const layout = layoutOf({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT])],
    });

    const next = movePane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'center' });

    // The emptied group is cleaned up and the single-child split collapses.
    expect(next.root).toEqual({ type: 'group', tabs: [PANE_TERMINAL, PANE_DRAFT], activeTab: PANE_DRAFT });
    expect(layout.root.type).toBe('split'); // input untouched
  });

  it('splits a new group before/after the target for edge drops', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT]));

    const right = movePane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'right' });
    expect(right.root).toEqual({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT])],
    });

    const top = movePane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'top' });
    expect(top.root).toMatchObject({
      type: 'split',
      direction: 'vertical',
      children: [group([PANE_DRAFT]), group([PANE_TERMINAL])],
    });
  });

  it('restores a closed pane by moving it back into the tree', () => {
    const layout = layoutOf(group([PANE_TERMINAL]), [PANE_DRAFT]);

    const next = movePane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'center' });

    expect(next.closed).toEqual([]);
    expect(listPanes(next.root)).toEqual([PANE_TERMINAL, PANE_DRAFT]);
  });

  it('rejects unknown panes, unknown targets and self-drops', () => {
    const layout = edgeDockLayout();
    expect(() => movePane(layout, 'nope', { paneId: PANE_TERMINAL, zone: 'center' })).toThrow(/unknown pane/i);
    expect(() => movePane(layout, PANE_TERMINAL, { paneId: 'nope', zone: 'center' })).toThrow(/unknown pane/i);
    expect(() => movePane(layout, PANE_TERMINAL, { paneId: PANE_TERMINAL, zone: 'center' })).toThrow(/itself/i);
  });

  it('leaves the layout valid after a move out of a nested dock', () => {
    const layout = edgeDockLayout();
    const next = movePane(layout, PANE_ARTIFACTS, { paneId: PANE_TERMINAL, zone: 'center' });
    expect(() => validateLayout(next)).not.toThrow();
    expect(findPaneGroup(next.root, PANE_ARTIFACTS)?.tabs).toContain(PANE_TERMINAL);
  });
});

describe('dockPaneToEdge', () => {
  it('moves the rest of the tree aside and gives the pane the outer-edge share', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT]));

    const left = dockPaneToEdge(layout, PANE_DRAFT, 'left');
    expect(left.root).toEqual({
      type: 'split',
      direction: 'horizontal',
      sizes: [OUTER_EDGE_RATIO, 1 - OUTER_EDGE_RATIO],
      children: [group([PANE_DRAFT]), group([PANE_TERMINAL])],
    });

    const bottom = dockPaneToEdge(layout, PANE_DRAFT, 'bottom');
    expect(bottom.root).toMatchObject({
      type: 'split',
      direction: 'vertical',
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT])],
    });
    expect(layout.root).toEqual(group([PANE_TERMINAL, PANE_DRAFT])); // input untouched
  });

  it('flattens into an existing same-direction root instead of nesting', () => {
    const layout = layoutOf({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT])],
    });

    const next = dockPaneToEdge(layout, PANE_DRAFT, 'right');
    expect(next.root.type).toBe('split');
    expect((next.root as DockSplitNode).children).toHaveLength(2);
    expect(listPanes(next.root)).toEqual([PANE_TERMINAL, PANE_DRAFT]);
  });

  it('restores a closed pane straight to an edge', () => {
    const layout = layoutOf(group([PANE_TERMINAL]), [PANE_DRAFT]);
    const next = dockPaneToEdge(layout, PANE_DRAFT, 'top');
    expect(next.closed).toEqual([]);
    expect(listPanes(next.root)).toEqual([PANE_DRAFT, PANE_TERMINAL]);
  });

  it('rejects unknown panes, unknown sides and the last remaining pane', () => {
    const layout = layoutOf(group([PANE_TERMINAL]));
    expect(() => dockPaneToEdge(layout, 'nope', 'left')).toThrow(/unknown pane/i);
    expect(() => dockPaneToEdge(layout, PANE_TERMINAL, 'middle' as never)).toThrow(/unknown dock side/i);
    expect(() => dockPaneToEdge(layout, PANE_TERMINAL, 'left')).toThrow(/last remaining pane/i);
  });
});

describe('drop validity', () => {
  const layout = layoutOf({
    type: 'split',
    direction: 'horizontal',
    sizes: [0.5, 0.5],
    children: [group([PANE_TERMINAL, PANE_DRAFT]), group([PANE_ARTIFACTS])],
  });

  it('accepts a real move and rejects impossible or no-op drops', () => {
    expect(canDropPane(layout, PANE_DRAFT, { paneId: PANE_ARTIFACTS, zone: 'center' })).toBe(true);
    expect(canDropPane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'right' })).toBe(true);
    // Already tabbed with the target — re-tabbing changes nothing.
    expect(canDropPane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'center' })).toBe(false);
    expect(canDropPane(layout, PANE_DRAFT, { paneId: PANE_DRAFT, zone: 'center' })).toBe(false);
    expect(canDropPane(layout, 'nope', { paneId: PANE_TERMINAL, zone: 'center' })).toBe(false);
    expect(canDropPane(layout, PANE_DRAFT, { paneId: PANE_TERMINAL, zone: 'middle' as never })).toBe(false);
    expect(canDropPane(layout, PANE_SCHEDULER, { paneId: PANE_TERMINAL, zone: 'center' })).toBe(false);
  });

  it('rejects splitting a solitary group away from itself', () => {
    const solo = layoutOf(group([PANE_TERMINAL]));
    expect(canDropPane(solo, PANE_TERMINAL, { paneId: PANE_TERMINAL, zone: 'right' })).toBe(false);
    expect(canDockPaneToEdge(solo, PANE_TERMINAL, 'left')).toBe(false);
    expect(canDockPaneToEdge(layout, PANE_DRAFT, 'left')).toBe(true);
    expect(canDockPaneToEdge(layout, PANE_DRAFT, 'middle' as never)).toBe(false);
  });
});

describe('tab operations', () => {
  it('reorders a tab within its group', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT, PANE_PLAN_SCREEN], PANE_TERMINAL));
    const next = reorderTab(layout, PANE_PLAN_SCREEN, 0);
    expect(findPaneGroup(next.root, PANE_TERMINAL)?.tabs)
      .toEqual([PANE_PLAN_SCREEN, PANE_TERMINAL, PANE_DRAFT]);
    expect(findPaneGroup(next.root, PANE_TERMINAL)?.activeTab).toBe(PANE_TERMINAL);
  });

  it('clamps a reorder index instead of dropping the tab', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT]));
    expect(findPaneGroup(reorderTab(layout, PANE_TERMINAL, 99).root, PANE_TERMINAL)?.tabs)
      .toEqual([PANE_DRAFT, PANE_TERMINAL]);
    expect(canReorderTab(layout, PANE_TERMINAL, 99)).toBe(true);
    expect(canReorderTab(layout, PANE_TERMINAL, 0)).toBe(false);
    expect(canReorderTab(layout, 'missing', 0)).toBe(false);
  });

  it('activates a tab only within its own group', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT], PANE_TERMINAL));
    expect(findPaneGroup(setActiveTab(layout, PANE_DRAFT).root, PANE_DRAFT)?.activeTab).toBe(PANE_DRAFT);
    expect(() => setActiveTab(layout, PANE_ARTIFACTS)).toThrow(/unknown pane/i);
  });
});

describe('close and restore', () => {
  it('closes a pane, picks a new active tab, and records it as recoverable', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT], PANE_DRAFT));
    const next = closePane(layout, PANE_DRAFT);
    expect(next.closed).toEqual([PANE_DRAFT]);
    expect(next.root).toEqual(group([PANE_TERMINAL], PANE_TERMINAL));
  });

  it('selects the next tab, then the previous tab, when closing the active tab', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT, PANE_PLAN_SCREEN], PANE_DRAFT));
    expect(findPaneGroup(closePane(layout, PANE_DRAFT).root, PANE_TERMINAL)?.activeTab).toBe(PANE_PLAN_SCREEN);
    const lastActive = layoutOf(group([PANE_TERMINAL, PANE_DRAFT], PANE_DRAFT));
    expect(findPaneGroup(closePane(lastActive, PANE_DRAFT).root, PANE_TERMINAL)?.activeTab).toBe(PANE_TERMINAL);
  });

  it('can close the final pane into the canonical empty root', () => {
    const closed = DOCK_PANES.filter(pane => pane.id !== PANE_TERMINAL).map(pane => pane.id);
    const next = closePane(layoutOf(group([PANE_TERMINAL]), closed), PANE_TERMINAL);
    expect(next.root).toEqual({ type: 'empty' });
    expect(next.closed).toEqual([...closed, PANE_TERMINAL]);
    expect(() => validateLayout(next)).not.toThrow();
  });

  it('restores the first pane into an all-closed workspace', () => {
    const layout = layoutOf({ type: 'empty' }, DOCK_PANES.map(pane => pane.id));
    const next = restorePane(layout, PANE_TERMINAL);
    expect(next.root).toEqual(group([PANE_TERMINAL], PANE_TERMINAL));
    expect(next.closed).toEqual(DOCK_PANES.filter(pane => pane.id !== PANE_TERMINAL).map(pane => pane.id));
    expect(() => validateLayout(next)).not.toThrow();
  });

  it('restores a closed pane into the live dock on its home side', () => {
    const layout = closePane(edgeDockLayout(), PANE_SCHEDULER);
    const restored = restorePane(layout, PANE_SCHEDULER);
    expect(restored.closed).toEqual([]);
    expect(findDockSideOf(restored.root, PANE_SCHEDULER)).toBe('left');
    expect(() => validateLayout(restored)).not.toThrow();
  });

  // The regression that made tool windows feel unrecoverable: closing every
  // pane of a dock deletes the dock, and restore used to fall back to the first
  // live pane — dropping the tool window into the centre group behind Terminal.
  it('recreates the home edge dock when every pane of it was closed', () => {
    const emptied = [PANE_SESSIONS, PANE_SCHEDULER, PANE_QUICK_SPAWN, PANE_PLAN_DIRECTORIES]
      .reduce(closePane, edgeDockLayout());
    expect(findDockSideOf(emptied.root, PANE_SESSIONS)).toBeNull();

    const restored = restorePane(emptied, PANE_SESSIONS);
    expect(findDockSideOf(restored.root, PANE_SESSIONS)).toBe('left');
    expect(findPaneGroup(restored.root, PANE_TERMINAL)?.tabs).not.toContain(PANE_SESSIONS);
    expect(() => validateLayout(restored)).not.toThrow();
  });

  it('restores each tool window to its own home side', () => {
    const closed = closePane(closePane(edgeDockLayout(), PANE_ARTIFACTS), PANE_SCHEDULER);
    const restored = restorePane(restorePane(closed, PANE_ARTIFACTS), PANE_SCHEDULER);
    expect(findDockSideOf(restored.root, PANE_ARTIFACTS)).toBe('right');
    expect(findDockSideOf(restored.root, PANE_SCHEDULER)).toBe('left');
  });

  it('restores a centre-homed view into the centre group, never a dock', () => {
    const layout = closePane(edgeDockLayout(), PANE_TIMESHEET);
    const restored = restorePane(layout, PANE_TIMESHEET);
    expect(findDockSideOf(restored.root, PANE_TIMESHEET)).toBeNull();
    expect(findPaneGroup(restored.root, PANE_TIMESHEET)?.tabs).toContain(PANE_TERMINAL);
  });

  it('refuses to restore or move a pane that is not closed', () => {
    const layout = edgeDockLayout();
    expect(() => restorePane(layout, PANE_ARTIFACTS)).toThrow(/not closed/i);
    expect(() => movePane(layoutOf(group([PANE_TERMINAL])), PANE_DRAFT, {
      paneId: PANE_TERMINAL,
      zone: 'center',
    })).toThrow(/neither docked nor closed/i);
  });

  it('restores into a caller-supplied target when given one', () => {
    const layout = closePane(edgeDockLayout(), PANE_ARTIFACTS);
    const restored = restorePane(layout, PANE_ARTIFACTS, { paneId: PANE_TERMINAL, zone: 'bottom' });
    expect(findPaneGroup(restored.root, PANE_ARTIFACTS)?.tabs).toEqual([PANE_ARTIFACTS]);
    expect(restored.closed).toEqual([]);
  });

  it('rejects an explicit restore target that is not live', () => {
    const layout = closePane(closePane(edgeDockLayout(), PANE_ARTIFACTS), PANE_DRAFT);
    expect(() => restorePane(layout, PANE_ARTIFACTS, { paneId: PANE_DRAFT, zone: 'center' })).toThrow(/not docked/i);
    expect(() => restorePane(layout, PANE_ARTIFACTS, { paneId: 'nope', zone: 'center' })).toThrow(/unknown pane/i);
  });

  it('rejects restoring a pane that is not closed', () => {
    expect(() => restorePane(edgeDockLayout(), PANE_ARTIFACTS)).toThrow(/not closed/i);
  });
});

describe('dock mode', () => {
  it('sets the mode of the dock containing a pane', () => {
    const next = setDockMode(edgeDockLayout(), PANE_ARTIFACTS, 'pinned');
    expect(findDock(next.root, PANE_ARTIFACTS)?.mode).toBe('pinned');
  });

  it('throws when the pane is not inside a dock node', () => {
    expect(() => setDockMode(edgeDockLayout(), PANE_TERMINAL, 'hidden')).toThrow(/not docked/i);
  });

  it('keeps the left dock pinned — it resizes but never collapses', () => {
    const next = setDockMode(edgeDockLayout(), PANE_SESSIONS, 'autohide');
    expect(findDock(next.root, PANE_SESSIONS)?.mode).toBe('pinned');
  });

  it('repairs a persisted layout whose left dock was saved collapsed', () => {
    const saved = JSON.parse(JSON.stringify(edgeDockLayout()));
    findDock(saved.root, PANE_SESSIONS)!.mode = 'autohide';
    expect(findDock(validateLayout(saved).root, PANE_SESSIONS)?.mode).toBe('pinned');
  });
});

describe('tab group collapse', () => {
  it('collapses and restores a group without touching split sizes', () => {
    const base = edgeDockLayout();
    const folded = setGroupCollapsed(base, PANE_SCHEDULER, true);
    expect(findPaneGroup(folded.root, PANE_QUICK_SPAWN)?.collapsed).toBe(true);
    expect(findPaneGroup(folded.root, PANE_SESSIONS)?.collapsed).toBeFalsy();

    const restored = setGroupCollapsed(folded, PANE_PLAN_DIRECTORIES, false);
    expect(restored.root).toEqual(base.root);
  });

  it('collapses the main group too', () => {
    const folded = setGroupCollapsed(edgeDockLayout(), PANE_TERMINAL, true);
    expect(findPaneGroup(folded.root, PANE_CHAT)?.collapsed).toBe(true);
  });

  it('is a no-op when the group is the whole workspace', () => {
    const base: DockWorkspaceLayout = { version: DOCK_LAYOUT_VERSION, root: { type: 'group', tabs: [PANE_TERMINAL], activeTab: PANE_TERMINAL }, closed: [] };
    expect(setGroupCollapsed(base, PANE_TERMINAL, true)).toBe(base);
  });

  it('refuses a group no split encloses (dock-only root)', () => {
    const base: DockWorkspaceLayout = {
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'dock', side: 'left', mode: 'pinned', child: { type: 'group', tabs: [PANE_TERMINAL], activeTab: PANE_TERMINAL } } as never,
      closed: [PANE_CHAT],
    };
    expect(groupCollapseAxis(base.root, PANE_TERMINAL)).toBeNull();
    expect(setGroupCollapsed(base, PANE_TERMINAL, true)).toBe(base);
    expect(groupCollapseAxis(edgeDockLayout().root, PANE_TERMINAL)).toBeTruthy();
  });

  it('keeps the flag through tab activation and reorder', () => {
    let layout = setGroupCollapsed(edgeDockLayout(), PANE_TERMINAL, true);
    layout = reorderTab(setActiveTab(layout, PANE_CHAT), PANE_CHAT, 0);
    expect(findPaneGroup(layout.root, PANE_CHAT)?.collapsed).toBe(true);
  });

  it('survives a save/load round trip', () => {
    const folded = setGroupCollapsed(edgeDockLayout(), PANE_ARTIFACTS, true);
    const loaded = validateLayout(JSON.parse(JSON.stringify(folded)));
    expect(findPaneGroup(loaded.root, PANE_ARTIFACTS)?.collapsed).toBe(true);
  });

  it('loads layouts saved before the flag existed as expanded', () => {
    const loaded = validateLayout(JSON.parse(JSON.stringify(edgeDockLayout())));
    expect(findPaneGroup(loaded.root, PANE_ARTIFACTS)?.collapsed).toBeFalsy();
  });

  it('drops a collapsed group out of focus cycling', () => {
    const folded = setGroupCollapsed(edgeDockLayout(), PANE_SESSIONS, true);
    expect(listFocusablePanes(folded.root)).not.toContain(PANE_SESSIONS);
  });
});

describe('split resizing', () => {
  it('updates a split at a recursive path without changing its children', () => {
    const layout = layoutOf({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.4, 0.6],
      children: [
        group([PANE_TERMINAL]),
        {
          type: 'split',
          direction: 'vertical',
          sizes: [0.25, 0.75],
          children: [group([PANE_DRAFT]), group([PANE_PLAN_SCREEN])],
        },
      ],
    }, DOCK_PANES.filter(pane => ![PANE_TERMINAL, PANE_DRAFT, PANE_PLAN_SCREEN].includes(pane.id)).map(pane => pane.id));

    const next = resizeSplit(layout, [1], [0.7, 0.3]);

    expect(next.root).toMatchObject({
      type: 'split',
      children: [group([PANE_TERMINAL]), {
        type: 'split',
        direction: 'vertical',
        sizes: [0.7, 0.3],
      }],
    });
    expect(layout.root).toMatchObject({ type: 'split', sizes: [0.4, 0.6] });
  });

  it('repairs invalid resize ratios to positive values summing to one', () => {
    const layout = layoutOf({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT])],
    }, DOCK_PANES.filter(pane => ![PANE_TERMINAL, PANE_DRAFT].includes(pane.id)).map(pane => pane.id));

    const sizes = resizeSplit(layout, [], [0, Number.NaN]).root;
    expect(sizes).toMatchObject({ type: 'split' });
    if (sizes.type === 'split') {
      expect(sizes.sizes.every(size => size > 0)).toBe(true);
      expect(sizes.sizes.reduce((sum, size) => sum + size, 0)).toBeCloseTo(1);
    }
  });
});

describe('registered-pane layout projection', () => {
  it('maps a visible resize back while preserving a hidden middle child share', () => {
    const layout = layoutOf({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.2, 0.3, 0.5],
      children: [group(['left']), group(['missing']), group(['right'])],
    });

    const projection = projectVisibleLayout(layout, new Set(['left', 'right']));
    expect(projection.layout.root).toMatchObject({
      type: 'split',
      children: [group(['left']), group(['right'])],
    });
    if (projection.layout.root.type === 'split') {
      expect(projection.layout.root.sizes[0]).toBeCloseTo(2 / 7);
      expect(projection.layout.root.sizes[1]).toBeCloseTo(5 / 7);
    }
    const resized = resizeVisibleSplit(layout, projection, [], [0.6, 0.4]);
    expect(resized?.sourcePath).toEqual([]);
    expect(resized?.sizes[0]).toBeCloseTo(0.42);
    expect(resized?.sizes[1]).toBeCloseTo(0.3);
    expect(resized?.sizes[2]).toBeCloseTo(0.28);
  });

  it('collapses a split with one visible child and removes a fully hidden dock', () => {
    const splitProjection = projectVisibleLayout(layoutOf({
      type: 'split',
      direction: 'vertical',
      sizes: [0.25, 0.75],
      children: [group(['kept']), group(['pending'])],
    }), new Set(['kept']));
    expect(splitProjection.layout.root).toEqual(group(['kept']));
    expect(splitProjection.resizePaths.size).toBe(0);

    const dockProjection = projectVisibleLayout(layoutOf({
      type: 'dock', side: 'right', mode: 'pinned', child: group(['pending']),
    }), new Set());
    expect(dockProjection.layout.root).toEqual({ type: 'empty' });
  });
});

describe('normalizeNode', () => {
  it('drops empty groups and collapses single-child splits', () => {
    const node: DockNode = {
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [group([]), group([PANE_TERMINAL])],
    };
    expect(normalizeNode(node)).toEqual(group([PANE_TERMINAL]));
  });

  it('flattens nested splits of the same direction and rescales their ratios', () => {
    const node: DockSplitNode = {
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [
        group([PANE_TERMINAL]),
        {
          type: 'split',
          direction: 'horizontal',
          sizes: [0.5, 0.5],
          children: [group([PANE_DRAFT]), group([PANE_PLAN_SCREEN])],
        },
      ],
    };
    const flat = normalizeNode(node) as DockSplitNode;
    expect(flat.children).toEqual([group([PANE_TERMINAL]), group([PANE_DRAFT]), group([PANE_PLAN_SCREEN])]);
    expect(flat.sizes).toEqual([0.5, 0.25, 0.25]);
  });

  it('renormalizes sizes that are missing, negative, or do not sum to 1', () => {
    const node: DockSplitNode = {
      type: 'split',
      direction: 'vertical',
      sizes: [3, -1],
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT])],
    };
    const out = normalizeNode(node) as DockSplitNode;
    expect(out.sizes.every(size => size > 0)).toBe(true);
    expect(out.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });

  it('repairs an activeTab that is not in the group', () => {
    expect(normalizeNode(group([PANE_TERMINAL], PANE_DRAFT))).toEqual(group([PANE_TERMINAL], PANE_TERMINAL));
  });

  it('returns null when the whole subtree is empty', () => {
    expect(normalizeNode({ type: 'dock', side: 'left', mode: 'pinned', child: group([]) })).toBeNull();
  });

  it('repairs every malformed ratio to a positive normalized value', () => {
    const node: DockSplitNode = {
      type: 'split',
      direction: 'horizontal',
      sizes: [Number.NaN, 0, -1],
      children: [group([PANE_TERMINAL]), group([PANE_DRAFT]), group([PANE_PLAN_SCREEN])],
    };
    const out = normalizeNode(node) as DockSplitNode;
    expect(out.sizes.every(size => size > 0)).toBe(true);
    expect(out.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });

  it('detects panes hidden by an ancestor dock', () => {
    const node: DockNode = { type: 'dock', side: 'left', mode: 'hidden', child: group([PANE_TERMINAL]) };
    expect(isPaneHidden(node, PANE_TERMINAL)).toBe(true);
    expect(isPaneHidden(node, PANE_DRAFT)).toBe(false);
  });

  it('excludes both autohide and hidden descendants from the focus walk', () => {
    const node: DockNode = {
      type: 'split',
      direction: 'horizontal',
      sizes: [1 / 3, 1 / 3, 1 / 3],
      children: [
        group([PANE_TERMINAL]),
        { type: 'dock', side: 'right', mode: 'autohide', child: group([PANE_ARTIFACTS]) },
        { type: 'dock', side: 'left', mode: 'hidden', child: group([PANE_DRAFT]) },
      ],
    };
    expect(listFocusablePanes(node)).toEqual([PANE_TERMINAL]);
  });
});

describe('validateLayout', () => {
  it('accepts a round-tripped layout', () => {
    const parsed = validateLayout(JSON.parse(JSON.stringify(edgeDockLayout())));
    expect(listPanes(parsed.root)).toEqual(listPanes(edgeDockLayout().root));
  });

  it('accepts the canonical all-closed root', () => {
    const closed = DOCK_PANES.map(pane => pane.id);
    expect(validateLayout({ version: DOCK_LAYOUT_VERSION, root: { type: 'empty' }, closed })).toEqual({
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'empty' },
      closed,
    });
  });

  it('rejects an empty root unless every registered pane is closed', () => {
    expect(() => validateLayout({
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'empty' },
      closed: DOCK_PANES.slice(1).map(pane => pane.id),
    })).toThrow(/missing pane/i);
  });

  it.each([
    ['not an object', null],
    ['wrong version', { version: 99, root: group([PANE_TERMINAL]), closed: [] }],
    ['missing root', { version: DOCK_LAYOUT_VERSION, closed: [] }],
    ['unknown node type', { version: DOCK_LAYOUT_VERSION, root: { type: 'floating' }, closed: [] }],
    ['bad split arity', {
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'split', direction: 'horizontal', sizes: [1], children: [group([PANE_TERMINAL]), group([PANE_DRAFT])] },
      closed: [],
    }],
    ['bad dock side', {
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'dock', side: 'sideways', mode: 'pinned', child: group([PANE_TERMINAL]) },
      closed: [],
    }],
    ['negative split ratio', {
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'split', direction: 'horizontal', sizes: [-0.1, 1.1], children: [group([PANE_TERMINAL]), group([PANE_DRAFT])] },
      closed: DOCK_PANES.filter(p => ![PANE_TERMINAL, PANE_DRAFT].includes(p.id)).map(p => p.id),
    }],
    ['split ratios do not sum to one', {
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'split', direction: 'horizontal', sizes: [0.4, 0.4], children: [group([PANE_TERMINAL]), group([PANE_DRAFT])] },
      closed: DOCK_PANES.filter(p => ![PANE_TERMINAL, PANE_DRAFT].includes(p.id)).map(p => p.id),
    }],
  ])('rejects a malformed layout: %s', (_label, bad) => {
    expect(() => validateLayout(bad)).toThrow();
  });

  it('rejects duplicate panes across the tree and the closed list', () => {
    expect(() => validateLayout(layoutOf({
      type: 'split',
      direction: 'horizontal',
      sizes: [0.5, 0.5],
      children: [group([PANE_TERMINAL]), group([PANE_TERMINAL])],
    }))).toThrow(/duplicate/i);

    expect(() => validateLayout(layoutOf(group([PANE_TERMINAL]), [PANE_TERMINAL]))).toThrow(/duplicate/i);
  });

  it('prunes the retired Mess pane from a saved layout and preserves the remaining tabs', () => {
    const open = [PANE_TERMINAL, PANE_CHAT, 'mess'];
    const saved = {
      version: DOCK_LAYOUT_VERSION,
      root: group(open, 'mess'),
      closed: DOCK_PANES.filter(pane => !open.includes(pane.id)).map(pane => pane.id),
    };

    const loaded = validateLayout(saved);

    expect(loaded.root).toEqual(group([PANE_TERMINAL, PANE_CHAT], PANE_TERMINAL));
    expect(loaded.closed).not.toContain('mess');
  });

  it('rejects unknown pane ids', () => {
    expect(() => validateLayout(layoutOf(group(['mystery-pane'])))).toThrow(/unknown pane/i);
  });

  it('rejects a layout that omits a registered pane entirely', () => {
    expect(() => validateLayout(layoutOf(group([PANE_TERMINAL])))).toThrow(/missing pane/i);
  });

  it('clones parsed arrays instead of aliasing untrusted input', () => {
    const raw = JSON.parse(JSON.stringify(edgeDockLayout())) as any;
    const parsed = validateLayout(raw);
    const parsedTerminalTabs = findPaneGroup(parsed.root, PANE_TERMINAL)?.tabs;
    raw.closed.push(PANE_DRAFT);
    raw.root.children[1].tabs.push(PANE_ARTIFACTS);
    raw.root.children[1].tabs.splice(0, 1);
    expect(parsed.closed).toEqual([]);
    expect(findPaneGroup(parsed.root, PANE_TERMINAL)?.tabs).toEqual(parsedTerminalTabs);
  });

  it('returns detached group snapshots', () => {
    const layout = edgeDockLayout();
    const snapshot = findPaneGroup(layout.root, PANE_TERMINAL);
    snapshot?.tabs.push(PANE_ARTIFACTS);
    expect(findPaneGroup(layout.root, PANE_TERMINAL)?.tabs).not.toContain(PANE_ARTIFACTS);
  });
});
