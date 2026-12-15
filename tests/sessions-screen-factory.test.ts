/**
 * The sessions screen store feeds the factories store into the Session List
 * groups, applies the All | Factory | Normal filter and answers which cards are
 * factory managers (the gamepad's A opens their Chat).
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { state } from '../renderer/state.js';
import { primaryViewFor, sessionsState, setSessionListFilter } from '../renderer/stores/sessions-screen.js';
import { autoSelectFocusedSession } from '../renderer/screens/sessions-spawn.js';
import { useNavigationStore } from '../renderer/stores/navigation.js';
import { sessionPrimaryView } from '../renderer/factory/factory-list.js';
import { setFactorySource, useFactories } from '../renderer/stores/factories.js';
import { bridgeFactorySource, createFactorySource } from '../renderer/factory/factory-source.js';
import { factory, sampleTree } from './factory-test-data.js';

const status = { factories: [factory('f1', sampleTree())] };

afterEach(() => {
  setSessionListFilter('all');
  useFactories().stop();
  setFactorySource(bridgeFactorySource);
  state.sessions = [];
});

async function withFactory(): Promise<void> {
  setFactorySource(createFactorySource({
    factoryStatus: async () => status,
    factoryUpdate: async () => undefined,
    onFactoryChanged: () => () => {},
  }));
  state.sessions = ['fm', 'sm-a', 'w1', 'n1'].map(id => ({ id, name: id, cliType: 'claude', processId: 1, workingDir: id === 'n1' ? 'X:/other' : 'X:/repo' }));
  await useFactories().refresh();
}

describe('sessions screen factory feed', () => {
  it('groups members under their factory and filters the list', async () => {
    await withFactory();
    expect(sessionsState.groups.map(g => [g.kind, g.sessions.map(s => s.id)])).toEqual([
      ['factory', ['fm', 'sm-a', 'w1']],
      ['directory', ['n1']],
    ]);
    setSessionListFilter('factory');
    expect(sessionsState.groups.map(g => g.kind)).toEqual(['factory']);
    setSessionListFilter('normal');
    expect(sessionsState.groups.flatMap(g => g.sessions.map(s => s.id))).toEqual(['n1']);
  });

  it('one decision: managers lead to Chat, everyone else to the terminal', async () => {
    await withFactory();
    expect(['fm', 'sm-a', 'w1', 'n1'].map(primaryViewFor)).toEqual(['chat', 'chat', 'terminal', 'terminal']);
    expect(sessionPrimaryView([], 'fm')).toBe('terminal');
  });

  it('D-pad auto-select passes over a manager row but still selects a worker', async () => {
    await withFactory();
    const activate = vi.spyOn(useNavigationStore(), 'activateSession').mockReturnValue({ kind: 'unavailable', sessionId: '' } as never);
    const focusOn = (id: string) => {
      sessionsState.sessionsFocusIndex = sessionsState.navList.findIndex(item => item.id === id);
      autoSelectFocusedSession();
    };
    focusOn('sm-a');
    expect(activate).not.toHaveBeenCalled();
    focusOn('w1');
    expect(activate).toHaveBeenCalledWith('w1');
    activate.mockRestore();
  });
});
