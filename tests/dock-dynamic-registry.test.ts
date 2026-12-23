import { describe, expect, it } from 'vitest';
import {
  DOCK_PANES,
  dockPaneRegistry,
  type DockPaneDescriptor,
} from '../renderer/dock-types.js';
import {
  createDefaultLayout,
  listPanes,
  pruneUnregisteredPanes,
  validateLayout,
} from '../renderer/dock-layout.js';
import { afterEach } from 'vitest';

const dynamicPane: DockPaneDescriptor = {
  id: 'sessions:peer-a',
  kind: 'tool',
  title: 'Sessions - Box',
  icon: '🗂',
  closable: true,
  home: 'left',
  dynamic: true,
};

describe('dynamic dock registry and layout slots', () => {
  afterEach(() => dockPaneRegistry.unregister(dynamicPane.id));

  it('keeps an unresolved saved slot until registry reconciliation drops it', () => {
    const layout = createDefaultLayout();
    const root = structuredClone(layout.root);
    const visit = (node: typeof root): void => {
      if (node.type === 'group') {
        if (node.tabs.includes('sessions')) node.tabs.push('sessions:unpaired-peer');
      } else if (node.type === 'dock') visit(node.child);
      else if (node.type === 'split') node.children.forEach(visit);
    };
    visit(root);
    const unresolved = { ...layout, root };

    expect(listPanes(unresolved.root)).toContain('sessions:unpaired-peer');
    expect(listPanes(validateLayout(unresolved).root)).toContain('sessions:unpaired-peer');
    const reconciled = pruneUnregisteredPanes(unresolved, new Set(DOCK_PANES.map(pane => pane.id)));
    expect(listPanes(reconciled.root)).not.toContain('sessions:unpaired-peer');
  });
});
