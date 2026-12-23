/**
 * Pane registry coverage — the id→component mapping must stay in lockstep with
 * the descriptors in dock-types. A pane registered in one and not the other is
 * either an unreachable view or a crash in the layout renderer.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { getPaneComponent } from '../renderer/dock-pane-registry.js';
import { DOCK_PANES } from '../renderer/dock-types.js';

describe('dock pane registry', () => {
  it('maps every registered descriptor to a component', () => {
    for (const descriptor of DOCK_PANES) {
      expect(getPaneComponent(descriptor.id), `missing component for "${descriptor.id}"`).toBeTruthy();
    }
  });
});

