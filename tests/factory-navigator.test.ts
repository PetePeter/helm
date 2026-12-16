import { afterEach, describe, expect, it } from 'vitest';
import {
  createFactoryNavigator,
  getFactoryNavigator,
  installFactoryNavigator,
  openFactoryPane,
  openNewFactory,
  type FactoryNavigator,
} from '../renderer/factory/factory-navigator.js';
import { PANE_FACTORY } from '../renderer/factory/factory-pane.js';
import { PANE_CHAT, PANE_TERMINAL } from '../renderer/dock-types.js';
import { useFactories } from '../renderer/stores/factories.js';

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

  it('opens chat without ever touching the terminal pane or the full navigation', async () => {
    const { calls, navigator } = recorder();
    await navigator.openSession('fm', 'chat');
    expect(calls).toEqual(['activate:fm', 'sync:fm', `pane:${PANE_CHAT}`]);
  });

  it('shows the factory tab through the shell', async () => {
    const { calls, navigator } = recorder();
    await navigator.showFactoryPane();
    expect(calls).toEqual([`pane:${PANE_FACTORY}`]);
  });
});

describe('openFactoryPane', () => {
  it('selects the factory and asks the installed navigator to show the pane', async () => {
    const shown: string[] = [];
    const navigator: FactoryNavigator = {
      openSession: async () => {},
      showFactoryPane: async () => { shown.push(useFactories().selectedId ?? 'none'); },
    };
    uninstall = installFactoryNavigator(navigator);
    await openFactoryPane('f2');
    expect(shown).toEqual(['f2']);
  });

  it('still records the selection when the shell has not installed a navigator yet', async () => {
    expect(getFactoryNavigator()).toBeNull();
    await openFactoryPane('f3');
    expect(useFactories().selectedId).toBe('f3');
  });

  it('only the installer can uninstall its own navigator', () => {
    const first: FactoryNavigator = { openSession: async () => {}, showFactoryPane: async () => {} };
    const second: FactoryNavigator = { openSession: async () => {}, showFactoryPane: async () => {} };
    const uninstallFirst = installFactoryNavigator(first);
    uninstall = installFactoryNavigator(second);
    uninstallFirst();
    expect(getFactoryNavigator()).toBe(second);
  });
});

describe('openNewFactory', () => {
  it('opens create mode on the project before the pane is shown, so the tab exists to show', async () => {
    const seen: Array<string | null | undefined> = [];
    uninstall = installFactoryNavigator({ openSession: async () => {}, showFactoryPane: async () => { seen.push(useFactories().createFor?.projectId); } });
    await openNewFactory('p9');
    expect(seen).toEqual(['p9']);
    useFactories().closeCreate();
  });
});
