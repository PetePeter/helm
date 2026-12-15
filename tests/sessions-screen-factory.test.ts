/**
 * The sessions screen store feeds the factories store into the Session List
 * groups, applies the All | Factory | Normal filter and answers which cards are
 * factory managers (the gamepad's A opens their Chat).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { state } from '../renderer/state.js';
import { factoryRowFor, sessionsState, setSessionListFilter } from '../renderer/stores/sessions-screen.js';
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

  it('knows which cards are managers', async () => {
    await withFactory();
    expect(factoryRowFor('sm-a')?.role.opensChat).toBe(true);
    expect(factoryRowFor('w1')?.role.opensChat).toBe(false);
    expect(factoryRowFor('n1')).toBeUndefined();
  });
});
