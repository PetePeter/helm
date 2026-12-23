import { describe, it, expect } from 'vitest';
import {
  createDefaultLayout,
  activeTabs,
  applyActiveTabs,
  listPanes,
  findPaneGroup,
  movePane,
  dockPaneToEdge,
  canDropPane,
  canDockPaneToEdge,
  canReorderTab,
  reorderTab,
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
  PANE_ARTIFACTS,
  PANE_CHAT,
  PANE_PLAN_DIRECTORIES,
  PANE_PLAN_SCREEN,
  PANE_QUICK_SPAWN,
  PANE_DRAFT,
  PANE_TODOS,
  PANE_SCHEDULER,
  PANE_SESSIONS,
  PANE_TERMINAL,
  type DockNode,
  type DockSide,
  type DockSplitNode,
  type DockWorkspaceLayout,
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

describe('active tab snapshots', () => {
  it('captures each group in tree order and applies a snapshot without mutating the input', () => {
    const layout = createDefaultLayout();

    expect(activeTabs(layout)).toEqual([PANE_SESSIONS, PANE_TERMINAL, PANE_DRAFT]);

    const restored = applyActiveTabs(layout, [PANE_SCHEDULER, PANE_CHAT, PANE_TODOS]);

    expect(activeTabs(restored)).toEqual([PANE_SCHEDULER, PANE_CHAT, PANE_TODOS]);
    expect(activeTabs(layout)).toEqual([PANE_SESSIONS, PANE_TERMINAL, PANE_DRAFT]);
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

  it('rejects splitting a solitary group away from itself', () => {
    const solo = layoutOf(group([PANE_TERMINAL]));
    expect(canDropPane(solo, PANE_TERMINAL, { paneId: PANE_TERMINAL, zone: 'right' })).toBe(false);
    expect(canDockPaneToEdge(solo, PANE_TERMINAL, 'left')).toBe(false);
    expect(canDockPaneToEdge(layout, PANE_DRAFT, 'left')).toBe(true);
    expect(canDockPaneToEdge(layout, PANE_DRAFT, 'middle' as never)).toBe(false);
  });
});

describe('tab operations', () => {
  it('clamps a reorder index instead of dropping the tab', () => {
    const layout = layoutOf(group([PANE_TERMINAL, PANE_DRAFT]));
    expect(findPaneGroup(reorderTab(layout, PANE_TERMINAL, 99).root, PANE_TERMINAL)?.tabs)
      .toEqual([PANE_DRAFT, PANE_TERMINAL]);
    expect(canReorderTab(layout, PANE_TERMINAL, 99)).toBe(true);
    expect(canReorderTab(layout, PANE_TERMINAL, 0)).toBe(false);
    expect(canReorderTab(layout, 'missing', 0)).toBe(false);
  });
});

describe('close and restore', () => {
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

  it('refuses to restore or move a pane that is not closed', () => {
    const layout = edgeDockLayout();
    expect(() => restorePane(layout, PANE_ARTIFACTS)).toThrow(/not closed/i);
    expect(() => movePane(layoutOf(group([PANE_TERMINAL])), PANE_DRAFT, {
      paneId: PANE_TERMINAL,
      zone: 'center',
    })).toThrow(/neither docked nor closed/i);
  });

  it('rejects an explicit restore target that is not live', () => {
    const layout = closePane(closePane(edgeDockLayout(), PANE_ARTIFACTS), PANE_DRAFT);
    expect(() => restorePane(layout, PANE_ARTIFACTS, { paneId: PANE_DRAFT, zone: 'center' })).toThrow(/not docked/i);
    expect(() => restorePane(layout, PANE_ARTIFACTS, { paneId: 'nope', zone: 'center' })).toThrow(/unknown pane/i);
  });
});

describe('dock mode', () => {
  it('repairs a persisted layout whose left dock was saved collapsed', () => {
    const saved = JSON.parse(JSON.stringify(edgeDockLayout()));
    findDock(saved.root, PANE_SESSIONS)!.mode = 'autohide';
    expect(findDock(validateLayout(saved).root, PANE_SESSIONS)?.mode).toBe('pinned');
  });
});

describe('tab group collapse', () => {
  it('loads layouts saved before the flag existed as expanded', () => {
    const loaded = validateLayout(JSON.parse(JSON.stringify(edgeDockLayout())));
    expect(findPaneGroup(loaded.root, PANE_ARTIFACTS)?.collapsed).toBeFalsy();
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
});

describe('validateLayout', () => {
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
});
