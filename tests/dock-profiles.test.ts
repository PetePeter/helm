/**
 * Dock pane profiles — the pane set a workspace is validated against.
 *
 * The profile is the single gate: default construction, validation of persisted
 * trees, and the View menu must all agree, or a foreign pane reaches a renderer
 * that has no component for it. (The terminal pop-out used to have a second,
 * restricted profile; the grid window replaced it and has no dock at all.)
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  DOCK_PANES,
  DOCK_PROFILE_PANES,
  PANE_SESSIONS,
  isProfilePane,
  listProfilePanes,
} from '../renderer/dock-types.js';
import {
  createDefaultLayout,
  listPanes,
  validateLayout,
} from '../renderer/dock-layout.js';
import { loadDockLayout, LEGACY_SIDEBAR_WIDTH_KEY } from '../renderer/dock-persistence.js';
import { listRegisteredPanes } from '../renderer/composables/useDockWorkspace.js';

describe('dock profiles', () => {
  it('derives the main profile from the registry rather than re-listing it', () => {
    expect([...DOCK_PROFILE_PANES.main]).toEqual(DOCK_PANES.map(p => p.id));
  });

  it('answers membership', () => {
    expect(isProfilePane('main', PANE_SESSIONS)).toBe(true);
    expect(isProfilePane('main', 'not-a-pane')).toBe(false);
  });

  it('lists descriptors, not bare ids, in registry order', () => {
    const listed = listProfilePanes('main');
    expect(listed.map(d => d.id)).toEqual(DOCK_PANES.map(p => p.id));
    expect(listed.every(d => typeof d.title === 'string' && typeof d.icon === 'string')).toBe(true);
  });
});

describe('createDefaultLayout', () => {
  it('places every pane of the profile and validates against it', () => {
    const layout = createDefaultLayout();
    expect([...listPanes(layout.root), ...layout.closed].sort()).toEqual(DOCK_PANES.map(p => p.id).sort());
    expect(() => validateLayout(layout, 'main')).not.toThrow();
  });
});

describe('validateLayout', () => {
  it('rejects an unknown pane', () => {
    const raw = { version: 1, root: { type: 'group', tabs: ['nope'], activeTab: 'nope' }, closed: [] };
    expect(() => validateLayout(raw, 'main')).toThrow(/unknown pane/i);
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

  it('exports the legacy key names it reads', () => {
    expect(LEGACY_SIDEBAR_WIDTH_KEY).toBeTruthy();
  });
});

describe('listRegisteredPanes', () => {
  it('lists every pane for the main profile', () => {
    expect(listRegisteredPanes(createDefaultLayout()).map(p => p.id)).toEqual(DOCK_PANES.map(p => p.id));
  });
});
