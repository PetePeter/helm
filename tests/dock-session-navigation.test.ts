import { describe, expect, it, vi } from 'vitest';
import { selectSessionFromDock } from '../renderer/dock-session-navigation.js';

describe('dock session navigation', () => {
  it('keeps the active Chat pane while changing sessions', () => {
    const activateSession = vi.fn(() => ({ kind: 'local-terminal' as const, sessionId: 'two' }));
    const syncSidebarToSession = vi.fn();
    const navigateToSession = vi.fn();

    const result = selectSessionFromDock('two', {
      isChatPaneActive: () => true,
      activateSession,
      syncSidebarToSession,
      navigateToSession,
      isInGrid: () => false,
      returnFromGrid: vi.fn(),
    });

    expect(result).toEqual({ kind: 'local-terminal', sessionId: 'two' });
    expect(activateSession).toHaveBeenCalledWith('two');
    expect(syncSidebarToSession).toHaveBeenCalledWith('two');
    expect(navigateToSession).not.toHaveBeenCalled();
  });

  it('uses normal navigation when Chat is not active', () => {
    const activateSession = vi.fn();
    const syncSidebarToSession = vi.fn();
    const navigateToSession = vi.fn(() => Promise.resolve({ kind: 'local-terminal' as const, sessionId: 'two' }));

    const result = selectSessionFromDock('two', {
      isChatPaneActive: () => false,
      activateSession,
      syncSidebarToSession,
      navigateToSession,
      isInGrid: () => false,
      returnFromGrid: vi.fn(),
    });

    expect(result).toBeInstanceOf(Promise);
    expect(navigateToSession).toHaveBeenCalledWith('two');
    expect(activateSession).not.toHaveBeenCalled();
    expect(syncSidebarToSession).not.toHaveBeenCalled();
  });

  describe('a session held by a grid', () => {
    function setup(returned: boolean) {
      const order: string[] = [];
      const returnFromGrid = vi.fn(async () => { order.push('returned'); return returned; });
      const activateSession = vi.fn(() => { order.push('activated'); return { kind: 'local-terminal' as const, sessionId: 'two' }; });
      const syncSidebarToSession = vi.fn();
      const navigation = {
        isChatPaneActive: () => true,
        activateSession,
        syncSidebarToSession,
        navigateToSession: vi.fn(),
        isInGrid: (id: string) => id === 'two',
        returnFromGrid,
      };
      return { order, returnFromGrid, activateSession, syncSidebarToSession, navigation };
    }

    it('is pulled back to main first, then selected, with Chat still the active pane (as the list does)', async () => {
      const t = setup(true);

      const result = await selectSessionFromDock('two', t.navigation);

      expect(t.returnFromGrid).toHaveBeenCalledWith('two');
      expect(t.order).toEqual(['returned', 'activated']);
      expect(result).toEqual({ kind: 'local-terminal', sessionId: 'two' });
      expect(t.syncSidebarToSession).toHaveBeenCalledWith('two');
      expect(t.navigation.navigateToSession).not.toHaveBeenCalled();
    });

    it('is left where it is, and reported unavailable, when main refuses to return it', async () => {
      const t = setup(false);

      const result = await selectSessionFromDock('two', t.navigation);

      expect(result).toEqual({ kind: 'unavailable', sessionId: 'two' });
      expect(t.activateSession).not.toHaveBeenCalled();
    });

    it('does not touch a session that is already in main', async () => {
      const t = setup(true);
      await selectSessionFromDock('one', t.navigation);
      expect(t.returnFromGrid).not.toHaveBeenCalled();
      expect(t.activateSession).toHaveBeenCalledWith('one');
    });
  });
});
