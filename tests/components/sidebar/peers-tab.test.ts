/**
 * PeersTab component tests — real component + real usePeers composable, with the
 * IPC clients mocked at the module boundary (fakes, not mocks-with-verify where
 * avoidable). Covers rendering paired peers (dot colour + direction + enable
 * toggle), the discover section (excluding already-paired), the "may call me"
 * access toggle + combined direction label, enable toggle, and unpair.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

// --- Fake IPC surface --------------------------------------------------------
const role = vi.hoisted(() => ({ isAdmin: true }));

const state = {
  fleetEnabled: true,
  peers: [] as any[],
  discovered: [] as any[],
  audit: [] as any[],
  fed: { enabled: true, host: '0.0.0.0', port: 47474 },
};

const peerFleetEnabled = vi.fn(async () => state.fleetEnabled);
const peerList = vi.fn(async () => state.peers);
const peerListDiscovered = vi.fn(async () => state.discovered);
const peerGetAudit = vi.fn(async () => state.audit);
const peerSetInbound = vi.fn(async () => ({ ok: true }));
const peerSetEnabled = vi.fn(async () => ({ ok: true }));
const peerUnpair = vi.fn(async () => ({ ok: true }));
const peerSessions = vi.fn(async () => [{ id: 'h1', name: 'builder', cliType: 'Claude Code' }]);
const peerAttach = vi.fn(async () => ({ ok: true, sessionId: 'remote-1' }));
const peerStartPairing = vi.fn(async () => ({ ok: true, sessionId: 's-1' }));
const peerConfirmPairing = vi.fn(async () => ({ ok: true }));
const peerCancelPairing = vi.fn(async () => ({ ok: true }));
const configSetFleetConfig = vi.fn(async (updates: any) => { state.fed = { ...state.fed, ...updates }; return { success: true }; });
const configGetFleetConfig = vi.fn(async () => ({ ...state.fed }));

// Captured event callbacks so tests can drive events (composable subscribes once).
const handlers: Record<string, ((data?: any) => void) | undefined> = {};
function capture(name: string) {
  return (cb: (data?: any) => void) => { handlers[name] = cb; return () => { handlers[name] = undefined; }; };
}

vi.mock('../../../renderer/ipc/clients.js', () => ({
  profileClient: {
    profileActive: async () => ({ id: '1', name: 'Admin', hasPin: false, isAdmin: role.isAdmin }),
  },
  peersClient: {
    peerFleetEnabled: (...a: any[]) => peerFleetEnabled(...a),
    peerList: (...a: any[]) => peerList(...a),
    peerListDiscovered: (...a: any[]) => peerListDiscovered(...a),
    peerGetAudit: (...a: any[]) => peerGetAudit(...a),
    peerSetInbound: (...a: any[]) => peerSetInbound(...a),
    peerSetEnabled: (...a: any[]) => peerSetEnabled(...a),
    peerUnpair: (...a: any[]) => peerUnpair(...a),
    peerSessions: (...a: any[]) => peerSessions(...a),
    peerAttach: (...a: any[]) => peerAttach(...a),
    peerStartPairing: (...a: any[]) => peerStartPairing(...a),
    peerConfirmPairing: (...a: any[]) => peerConfirmPairing(...a),
    peerCancelPairing: (...a: any[]) => peerCancelPairing(...a),
  },
  configClient: {
    configSetFleetConfig: (...a: any[]) => configSetFleetConfig(...a),
    configGetFleetConfig: (...a: any[]) => configGetFleetConfig(...a),
  },
  eventsClient: {
    onPeerConfigChanged: capture('config'),
    onPeerLinkStatus: capture('link'),
    onPeerAuditChanged: capture('audit'),
    onPeerDiscovered: capture('discovered'),
    onPeerLost: capture('lost'),
    onPeerSas: capture('sas'),
    onPeerPaired: capture('paired'),
    onPeerFailed: capture('failed'),
  },
}));

import PeersTab from '../../../renderer/components/settings/pages/PeersTab.vue';
import { resetPeersStateForTesting } from '../../../renderer/composables/usePeers.js';

function onlinePeer(over: Partial<any> = {}) {
  return {
    id: 'p1', machineId: 'mac-1', alias: 'the Mac', address: '10.0.0.5:47474',
    direction: 'bidirectional', inbound: true, enabled: true, online: true, ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  role.isAdmin = true;
  resetPeersStateForTesting();
  state.fleetEnabled = true;
  state.peers = [];
  state.discovered = [];
  state.audit = [];
  state.fed = { enabled: true, host: '0.0.0.0', port: 47474 };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PeersTab', () => {
  it.each([
    [true, true, '↔ both'],
    [true, false, '← them → me'],
    [false, true, '→ me → them'],
    [false, false, 'off'],
    [false, undefined, 'off (peer not heard yet)'],
  ])('access label: inbound=%s peerAllowsMe=%s → %s', async (inbound, peerAllowsMe, label) => {
    state.peers = [onlinePeer({ inbound, peerAllowsMe })];
    const w = mount(PeersTab);
    await flushPromises();
    expect(w.find('.peer-access').text()).toBe(label);
  });

  it('"May call me" toggle saves my own grant only', async () => {
    state.peers = [onlinePeer({ inbound: false })];
    const w = mount(PeersTab);
    await flushPromises();

    const toggle = w.find('.peer-inbound-input');
    (toggle.element as HTMLInputElement).checked = true;
    await toggle.trigger('change');
    await flushPromises();
    expect(peerSetInbound).toHaveBeenCalledWith('p1', true);
  });

  it('unpair calls peerUnpair with the peer id', async () => {
    state.peers = [onlinePeer()];
    const w = mount(PeersTab);
    await flushPromises();

    await w.find('.peer-unpair').trigger('click');
    await flushPromises();
    expect(peerUnpair).toHaveBeenCalledWith('p1');
  });

  it('shows the error when the peer refuses the attach', async () => {
    state.peers = [onlinePeer()];
    peerAttach.mockResolvedValueOnce({ ok: false, error: 'Tool not permitted' } as any);
    const w = mount(PeersTab);
    await flushPromises();
    await w.find('.peer-attach-toggle').trigger('click');
    await flushPromises();
    await w.find('.peer-session-attach').trigger('click');
    await flushPromises();
    expect(w.find('.peer-attach-error').text()).toContain('Tool not permitted');
  });

  it('disables peer, pairing, attach, and fleet controls with an Admin only hint for non-admins', async () => {
    role.isAdmin = false;
    state.peers = [onlinePeer()];
    state.discovered = [{ machineId: 'mac-2', alias: 'the PC', address: '10.0.0.6:47474' }];
    const w = mount(PeersTab);
    await flushPromises();

    expect(w.find('.peer-inbound-input').element).toHaveProperty('disabled', true);
    expect(w.find('.peer-enable-input').element).toHaveProperty('disabled', true);
    expect(w.find('.peer-attach-toggle').element).toHaveProperty('disabled', true);
    expect(w.find('.peer-unpair').element).toHaveProperty('disabled', true);
    expect(w.find('.peer-pair-btn').element).toHaveProperty('disabled', true);
    expect(w.find('.peers-audit-btn').element).toHaveProperty('disabled', true);
    expect(w.find('.fleet-config-panel input[type="checkbox"]').element).toHaveProperty('disabled', true);
    expect(w.text()).toContain('Admin only');
  });
});
