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
import { loadDockLayout } from '../renderer/dock-persistence.js';

describe('loadDockLayout', () => {
  const legacyStorage = { sidebarWidth: 400 };

  it('migrates legacy browser preferences', () => {
    const result = loadDockLayout(undefined, { legacy: legacyStorage, viewportWidth: 1600 });
    expect(result.source).toBe('migrated');
    expect(result.migrated).toBe(true);
  });

  it('falls back to the default for a layout that does not validate', () => {
    expect(loadDockLayout({ version: 1, root: { type: 'group', tabs: ['nope'], activeTab: 'nope' }, closed: [] }).source).toBe('fallback');
  });
});

