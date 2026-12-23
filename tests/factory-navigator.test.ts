import { afterEach, describe, expect, it } from 'vitest';
import {
  createFactoryNavigator,
} from '../renderer/factory/factory-navigator.js';
import { PANE_TERMINAL } from '../renderer/dock-types.js';

function recorder() {
  const calls: string[] = [];
  const navigator = createFactoryNavigator({
    navigateToSession: async id => { calls.push(`navigate:${id}`); },
    activateSession: id => { calls.push(`activate:${id}`); },
    syncSidebarToSession: id => { calls.push(`sync:${id}`); },
    activatePane: async paneId => { calls.push(`pane:${paneId}`); },
  });
  return { calls, navigator };
}

let uninstall: (() => void) | undefined;
afterEach(() => { uninstall?.(); uninstall = undefined; });

describe('createFactoryNavigator', () => {
  it('opens a terminal by switching the session first and the pane last', async () => {
    const { calls, navigator } = recorder();
    await navigator.openSession('w1', 'terminal');
    expect(calls).toEqual(['navigate:w1', `pane:${PANE_TERMINAL}`]);
  });
});

