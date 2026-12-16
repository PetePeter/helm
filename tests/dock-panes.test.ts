/**
 * Dock panes — the pane set a workspace is built from and validated against.
 *
 * Default construction, validation of persisted trees, shortcuts and the View
 * menu must all agree on which panes exist, or a foreign pane reaches a
 * renderer that has no component for it.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  DOCK_PANES,
  PANE_SESSIONS,
  isKnownPane,
  listDockPanes,
  listStaticPanes,
} from '../renderer/dock-types.js';
import {
  createDefaultLayout,
  listPanes,
  validateLayout,
} from '../renderer/dock-layout.js';
import { loadDockLayout, LEGACY_SIDEBAR_WIDTH_KEY } from '../renderer/dock-persistence.js';
import { listRegisteredPanes } from '../renderer/composables/useDockWorkspace.js';

describe('dock panes', () => {
  it('lists the static panes from the registry rather than re-listing them', () => {
    expect(listStaticPanes().map(p => p.id)).toEqual(DOCK_PANES.map(p => p.id));
  });

  it('answers membership', () => {
    expect(isKnownPane(PANE_SESSIONS)).toBe(true);
    expect(isKnownPane('not-a-pane')).toBe(false);
  });

  it('lists descriptors, not bare ids, in registry order', () => {
    const listed = listDockPanes();
    expect(listed.map(d => d.id)).toEqual(DOCK_PANES.map(p => p.id));
    expect(listed.every(d => typeof d.title === 'string' && typeof d.icon === 'string')).toBe(true);
  });
});

describe('createDefaultLayout', () => {
  it('places every pane and validates', () => {
    const layout = createDefaultLayout();
    expect([...listPanes(layout.root), ...layout.closed].sort()).toEqual(DOCK_PANES.map(p => p.id).sort());
    expect(() => validateLayout(layout)).not.toThrow();
  });
});

describe('validateLayout', () => {
  it('rejects an unknown pane', () => {
    const raw = { version: 1, root: { type: 'group', tabs: ['nope'], activeTab: 'nope' }, closed: [] };
    expect(() => validateLayout(raw)).toThrow(/unknown pane/i);
  });

  it('rejects a layout that is missing a registered pane', () => {
    const layout = createDefaultLayout();
    const stripped = { ...layout, root: { type: 'group', tabs: [DOCK_PANES[0].id], activeTab: DOCK_PANES[0].id }, closed: [] };
    expect(() => validateLayout(stripped)).toThrow(/missing pane/i);
  });
});

describe('loadDockLayout', () => {
  const legacyStorage = { sidebarWidth: 400 };

  it('migrates legacy browser preferences', () => {
    const result = loadDockLayout(undefined, { legacy: legacyStorage, viewportWidth: 1600 });
    expect(result.source).toBe('migrated');
    expect(result.migrated).toBe(true);
  });

  it('keeps a valid persisted layout', () => {
    expect(loadDockLayout(createDefaultLayout()).source).toBe('persisted');
  });

  it('falls back to the default for a layout that does not validate', () => {
    expect(loadDockLayout({ version: 1, root: { type: 'group', tabs: ['nope'], activeTab: 'nope' }, closed: [] }).source).toBe('fallback');
  });

  it('exports the legacy key names it reads', () => {
    expect(LEGACY_SIDEBAR_WIDTH_KEY).toBeTruthy();
  });
});

describe('listRegisteredPanes', () => {
  it('lists every pane for the View menu, marking closed ones', () => {
    expect(listRegisteredPanes(createDefaultLayout()).map(p => p.id)).toEqual(DOCK_PANES.map(p => p.id));
  });
});
