/**
 * Machine-first Quick Spawn state and mounted surfaces.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { sessionsState } from '../renderer/screens/sessions-state.js';
import { usePeers, resetPeersStateForTesting } from '../renderer/composables/usePeers.js';
import { useQuickSpawnStore } from '../renderer/stores/quick-spawn.js';

const activePeer = (id: string, alias: string) => ({
  id,
  machineId: `${id}-machine`,
  alias,
  address: `${id}:47474`,
  direction: 'bidirectional' as const,
  inbound: false,
  peerAllowsMe: true,
  enabled: true,
  online: true,
});

function setPeerTools(load: (peerId: string) => Promise<Array<{ id: string; name: string; kind: 'cli' }>>): void {
  Object.defineProperty(window, 'helm', {
    configurable: true,
    value: { peers: { peerCliTypes: load } },
  });
}

let pinia: ReturnType<typeof createPinia>;
const wrappers: Array<{ unmount: () => void }> = [];

beforeEach(() => {
  resetPeersStateForTesting();
  pinia = createPinia();
  setActivePinia(pinia);
  sessionsState.cliTypes = ['local-cli'];
  sessionsState.activeFocus = 'sessions';
  usePeers().configuredPeers.value = [];
  setPeerTools(async () => [{ id: 'peer-cli-id', name: 'Peer CLI', kind: 'cli' }]);
});

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount());
  disposePinia(pinia);
  usePeers().configuredPeers.value = [];
  resetPeersStateForTesting();
  delete (window as Window & { helm?: unknown }).helm;
  document.body.innerHTML = '';
});

describe('quick spawn machine state', () => {
  it('loads the selected peer tools and drops a late answer after leaving that tab', async () => {
    usePeers().configuredPeers.value = [activePeer('a', 'A'), activePeer('b', 'B')];
    let resolveA!: (tools: Array<{ id: string; name: string; kind: 'cli' }>) => void;
    setPeerTools(peerId => peerId === 'a'
      ? new Promise(resolve => { resolveA = resolve; })
      : Promise.resolve([{ id: 'b-tool-id', name: 'B tool', kind: 'cli' }]));
    const store = useQuickSpawnStore();

    const pendingA = store.selectMachine('a');
    expect(store.loading).toBe(true);
    await store.selectMachine('b');
    resolveA([{ id: 'a-tool-id', name: 'A tool', kind: 'cli' }]);
    await pendingA;

    expect(store.machineId).toBe('b');
    expect(store.tools).toEqual([{ cliType: 'b-tool-id', displayName: 'B tool', machineId: 'b' }]);
  });

  it('falls back to This PC when the active peer goes offline', async () => {
    usePeers().configuredPeers.value = [activePeer('b', 'B')];
    const store = useQuickSpawnStore();
    await store.selectMachine('b');

    usePeers().configuredPeers.value = [{ ...activePeer('b', 'B'), online: false }];
    await nextTick();

    expect(store.machineId).toBe('');
    expect(store.tools).toEqual([{ cliType: 'local-cli', displayName: 'local-cli', machineId: '' }]);
  });
});
