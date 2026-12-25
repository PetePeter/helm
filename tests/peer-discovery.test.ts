/**
 * PeerDiscovery unit tests — a FAKE bonjour backend (no real mDNS/network).
 *
 * The backend factory is injected, so we drive service 'up'/'down' events by
 * hand and assert the discovery layer's parsing + self-filtering + lifecycle.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { PeerDiscovery } from '../src/mcp/peer/peer-discovery.js';
import type { LanAdapter } from '../src/mcp/peer/lan-adapters.js';
import { logger } from '../src/utils/logger.js';

/** A minimal fake mirroring the bonjour-service Browser/Service/Bonjour surface. */
class FakeBrowser extends EventEmitter {
  started = false;
  stopped = false;
  start(): void { this.started = true; }
  stop(): void { this.stopped = true; }
}

class FakeBonjour {
  published: any[] = [];
  browsers: FakeBrowser[] = [];
  unpublishedAll = false;
  destroyed = false;

  publish(opts: any): any {
    const service = { ...opts, start: vi.fn(), stop: vi.fn() };
    this.published.push(service);
    return service;
  }
  find(_opts: any): FakeBrowser {
    const b = new FakeBrowser();
    this.browsers.push(b);
    return b;
  }
  /** False = a dead adapter: the goodbye never gets out. */
  goodbyeWorks = true;
  unpublishAll(cb?: () => void): void { this.unpublishedAll = true; if (this.goodbyeWorks) cb?.(); }
  destroy(cb?: () => void): void { this.destroyed = true; cb?.(); }
}

function makeService(machineId: string, alias: string, host = '10.0.0.9', port = 47474) {
  return {
    name: `helm-${machineId}`,
    txt: { machineId, alias },
    host,
    port,
    addresses: [host],
    referer: { address: host, family: 'IPv4', port },
  };
}

function setup(ownMachineId = 'me') {
  const backend = new FakeBonjour();
  const discovery = new PeerDiscovery({
    machineId: ownMachineId,
    createBackend: () => backend as any,
    listAdapters: () => [{ name: 'Wi-Fi', address: '192.168.1.5', prefix: 24 }],
  });
  return { backend, discovery };
}

describe('PeerDiscovery browse', () => {
  it('emits peer-discovered with parsed machineId/alias/address on a service "up"', () => {
    const { backend, discovery } = setup('me');
    const seen: any[] = [];
    discovery.on('peer-discovered', (p) => seen.push(p));
    discovery.start();

    const browser = backend.browsers[0];
    browser.emit('up', makeService('peer-1', 'The Laptop', '10.0.0.9', 47474));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      machineId: 'peer-1',
      alias: 'The Laptop',
      address: '10.0.0.9:47474',
      addresses: ['10.0.0.9:47474'],
    });
  });

  // A multi-homed peer advertises every adapter; only some are routable from here.
  it('keeps every IPv4 address of a multi-homed peer, the one it reached us on first', () => {
    const { backend, discovery } = setup('me');
    const seen: any[] = [];
    discovery.on('peer-discovered', (p) => seen.push(p));
    discovery.start();

    backend.browsers[0].emit('up', {
      ...makeService('peer-1', 'Tower'),
      addresses: ['172.23.128.1', 'fe80::1c2d:3e4f', '192.168.1.20', '10.0.0.9'],
      referer: { address: '192.168.1.20', family: 'IPv4', port: 5353 },
    });

    expect(seen[0].addresses).toEqual(['192.168.1.20:47474', '172.23.128.1:47474', '10.0.0.9:47474']);
    expect(seen[0].address).toBe('192.168.1.20:47474');
  });

  it('IGNORES our own advertised service (no self-pairing)', () => {
    const { backend, discovery } = setup('me');
    const seen: any[] = [];
    discovery.on('peer-discovered', (p) => seen.push(p));
    discovery.start();

    backend.browsers[0].emit('up', makeService('me', 'This Mac'));
    expect(seen).toHaveLength(0);
  });

  it('emits peer-lost with the machineId on a service "down"', () => {
    const { backend, discovery } = setup('me');
    const lost: any[] = [];
    discovery.on('peer-lost', (p) => lost.push(p));
    discovery.start();

    backend.browsers[0].emit('up', makeService('peer-1', 'The Laptop'));
    backend.browsers[0].emit('down', makeService('peer-1', 'The Laptop'));
    expect(lost).toEqual([{ machineId: 'peer-1' }]);
  });
});

const VIRTUAL: LanAdapter = { name: 'VirtualBox', address: '192.168.56.1', prefix: 24 };
const WIFI: LanAdapter = { name: 'Wi-Fi', address: '192.168.1.5', prefix: 24 };
const ETHERNET: LanAdapter = { name: 'Ethernet', address: '10.0.0.5', prefix: 24 };
const CHECK_MS = 5000;

/** Several adapters, each with its own fake backend; `adapters` can be changed. */
function multiSetup(...initial: LanAdapter[]) {
  const state = {
    adapters: initial,
    /** Every backend ever made, per adapter name, newest last. */
    made: {} as Record<string, FakeBonjour[]>,
    onError: {} as Record<string, (err: Error) => void>,
    broken: new Set<string>(),
  };
  const discovery = new PeerDiscovery({
    machineId: 'me',
    listAdapters: () => state.adapters,
    createBackend: (adapter, onError) => {
      if (state.broken.has(adapter.name)) throw new Error(`no multicast on ${adapter.name}`);
      const backend = new FakeBonjour();
      (state.made[adapter.name] ??= []).push(backend);
      state.onError[adapter.name] = onError;
      return backend as any;
    },
  });
  const events: Array<[string, any]> = [];
  discovery.on('peer-discovered', (p) => events.push(['found', p]));
  discovery.on('peer-lost', (p) => events.push(['lost', p.machineId]));
  const backend = (name: string) => state.made[name][state.made[name].length - 1];
  const hear = (name: string, event: 'up' | 'down', host: string) =>
    backend(name).browsers[0].emit(event, makeService('peer-1', 'Laptop', host));
  return { state, discovery, events, backend, hear };
}

describe('PeerDiscovery on several adapters', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.mocked(logger.warn).mockClear(); });
  afterEach(() => { vi.useRealTimers(); });

  it('finds a peer that answers on the second adapter only', () => {
    const { discovery, events, hear } = multiSetup(VIRTUAL, WIFI);
    discovery.start();
    hear('Wi-Fi', 'up', '192.168.1.20');
    expect(events).toEqual([['found', expect.objectContaining({ address: '192.168.1.20:47474' })]]);
    discovery.stop();
  });

  // The library's name probe would be answered by our own other adapter.
  it('announces on every adapter without a name probe', () => {
    const { discovery, backend } = multiSetup(VIRTUAL, WIFI);
    discovery.start();
    discovery.advertise({ machineId: 'me', alias: 'Desk', port: 47474 });
    for (const name of ['VirtualBox', 'Wi-Fi']) {
      expect(backend(name).published).toEqual([expect.objectContaining({ name: 'helm-me', port: 47474, probe: false })]);
    }
    discovery.stop();
  });

  it('merges one machine seen on two adapters and loses it only when both say goodbye', () => {
    const { discovery, events, hear } = multiSetup(WIFI, ETHERNET);
    discovery.start();
    hear('Wi-Fi', 'up', '192.168.1.20');
    hear('Ethernet', 'up', '10.0.0.20');
    expect(events[1][1].addresses).toEqual(['192.168.1.20:47474', '10.0.0.20:47474']);

    hear('Wi-Fi', 'down', '192.168.1.20');
    expect(events[2]).toEqual(['found', expect.objectContaining({ addresses: ['10.0.0.20:47474'] })]);
    hear('Ethernet', 'down', '10.0.0.20');
    expect(events[3]).toEqual(['lost', 'peer-1']);
    discovery.stop();
  });

  // The first address is what a paired machine's saved address follows, so a change
  // of it re-dials the link.
  it('does not flip the first address while two adapters keep reporting', () => {
    const { discovery, events, hear } = multiSetup(WIFI, ETHERNET);
    discovery.start();
    for (let round = 0; round < 3; round++) {
      hear('Ethernet', 'up', '10.0.0.20');
      hear('Wi-Fi', 'up', '192.168.1.20');
    }
    expect(events.map(([, peer]) => peer.address)).toEqual(['10.0.0.20:47474', '10.0.0.20:47474']);
    discovery.stop();
  });

  it('searches and announces on an adapter that appears later', () => {
    const { state, discovery, events, backend, hear } = multiSetup();
    discovery.start(); // no network yet is not an error
    discovery.advertise({ machineId: 'me', alias: 'Desk', port: 47474 });
    state.adapters = [WIFI];
    vi.advanceTimersByTime(CHECK_MS);
    expect(backend('Wi-Fi').published).toHaveLength(1);
    hear('Wi-Fi', 'up', '192.168.1.20');
    expect(events).toHaveLength(1);
    discovery.stop();
  });

  it('closes an adapter that is gone, without a goodbye, and loses its peers', () => {
    const { state, discovery, events, backend, hear } = multiSetup(WIFI, ETHERNET);
    discovery.start();
    hear('Wi-Fi', 'up', '192.168.1.20');
    state.adapters = [ETHERNET];
    vi.advanceTimersByTime(CHECK_MS);
    expect(backend('Wi-Fi').destroyed).toBe(true);
    // A goodbye could reach peers on a LAN the other adapter is also on.
    expect(backend('Wi-Fi').unpublishedAll).toBe(false);
    expect(backend('Ethernet').destroyed).toBe(false);
    expect(events[1]).toEqual(['lost', 'peer-1']);
    discovery.stop();
  });

  it('opens an adapter anew when its address changes', () => {
    const { state, discovery, backend } = multiSetup(WIFI);
    discovery.start();
    const before = backend('Wi-Fi');
    state.adapters = [{ ...WIFI, address: '192.168.7.5' }];
    vi.advanceTimersByTime(CHECK_MS);
    expect(before.destroyed).toBe(true);
    expect(state.made['Wi-Fi']).toHaveLength(2);
    discovery.stop();
  });

  it('keeps going when one adapter fails to start, logs it once and retries it', () => {
    const { state, discovery, events, hear } = multiSetup(VIRTUAL, WIFI);
    state.broken.add('VirtualBox');
    discovery.start();
    hear('Wi-Fi', 'up', '192.168.1.20');
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(CHECK_MS * 3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0][0]).toContain('no multicast on VirtualBox');

    state.broken.clear();
    vi.advanceTimersByTime(CHECK_MS);
    expect(state.made['VirtualBox']).toHaveLength(1);
    discovery.stop();
  });

  it('closes only the adapter that errors while running, then retries it', () => {
    const { state, discovery, backend } = multiSetup(VIRTUAL, WIFI);
    discovery.start();
    const failed = backend('VirtualBox');
    state.onError['VirtualBox'](new Error('network is unreachable'));
    expect(failed.destroyed).toBe(true);
    expect(backend('Wi-Fi').destroyed).toBe(false);
    vi.advanceTimersByTime(CHECK_MS);
    expect(state.made['VirtualBox']).toHaveLength(2);
    expect(state.made['Wi-Fi']).toHaveLength(1);
    discovery.stop();
  });

  it('throws from start when every adapter fails, so the app can show why', () => {
    const { state, discovery } = multiSetup(VIRTUAL, WIFI);
    state.broken.add('VirtualBox').add('Wi-Fi');
    expect(() => discovery.start()).toThrow('no multicast on VirtualBox');
  });

  it('stop closes each socket after its goodbye, and a dead one after a second', () => {
    const { discovery, state, backend } = multiSetup(VIRTUAL, WIFI);
    discovery.start();
    backend('VirtualBox').goodbyeWorks = false;
    discovery.stop();
    expect(backend('Wi-Fi').unpublishedAll).toBe(true);
    expect(backend('Wi-Fi').destroyed).toBe(true);
    expect(backend('VirtualBox').destroyed).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(backend('VirtualBox').destroyed).toBe(true);
    vi.advanceTimersByTime(CHECK_MS * 2);
    expect(state.made['Wi-Fi']).toHaveLength(1); // the adapter check has ended too
  });
});

/** The real library and a real socket: the order of its events is the point here. */
describe('PeerDiscovery with the real backend', () => {
  // The library reports a failed join in the middle of its own 'listening' handler
  // and then goes on using the socket. Closing it right there threw an uncaught error.
  it('survives an adapter whose address is gone before its socket opens', async () => {
    vi.mocked(logger.warn).mockClear();
    const uncaught: Error[] = [];
    const collect = (err: Error): void => { uncaught.push(err); };
    const others = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', collect);
    const discovery = new PeerDiscovery({
      machineId: 'me',
      listAdapters: () => [{ name: 'Gone', address: '203.0.113.1', prefix: 24 }], // reserved, never ours
    });
    try {
      discovery.start();
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1), { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      discovery.stop();
      process.off('uncaughtException', collect);
      for (const listener of others) process.on('uncaughtException', listener);
    }
  });
});
