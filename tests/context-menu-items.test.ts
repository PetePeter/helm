import { describe, expect, it } from 'vitest';
import {
  buildContextMenuGroups,
  type ContextMenuContext,
} from '../renderer/modals/context-menu-items.js';

const base: ContextMenuContext = {
  mode: 'terminal',
  targetSessionId: 'session-1',
  hasSelection: false,
  isInGrid: false,
  canSpawn: true,
  currentGroupName: null,
  session: { locked: false, frozen: false, keepWarm: false, hidden: false, hooked: true },
};

const groups = (overrides: Partial<ContextMenuContext>) =>
  buildContextMenuGroups({ ...base, ...overrides });

const findItem = (items: ReturnType<typeof buildContextMenuGroups>, id: string) =>
  items.flatMap(group => group.items).find(item => item.id === id)!;

describe('buildContextMenuGroups', () => {
  it('offers keep-warm only to a hooked session, but always lets it be switched off', () => {
    expect(findItem(groups({ session: { ...base.session, hooked: false } }), 'toggle-keep-warm').enabled).toBe(false);
    expect(findItem(groups({ session: { ...base.session, hooked: false, keepWarm: true } }), 'toggle-keep-warm').enabled).toBe(true);
  });

  it('disables session-targeted actions when the selected target no longer exists', () => {
    const missing = groups({ targetSessionId: null });
    for (const id of ['quick-compact', 'clone-session', 'switch-cli', 'rename-session', 'move-to-group']) {
      expect(findItem(missing, id).enabled).toBe(false);
    }
    expect(findItem(missing, 'new-session').enabled).toBe(true);
  });
});
