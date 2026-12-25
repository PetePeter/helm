/**
 * The first start of fleet on two fresh machines (P-3375): no certificate exists
 * yet, and the listener, the outgoing pairing and the compared code must still all
 * use the same one. Two real FleetControllers, real certs, real mTLS on loopback.
 * Only the logger and the mDNS backend are faked.
 *
 * Each machine gets its own module graph, because the config paths are resolved
 * once, at import.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FleetControllerDeps } from '../src/mcp/peer/fleet-controller.js';

const mdns = vi.hoisted(() => ({ published: 0 }));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('bonjour-service', async () => {
  const { EventEmitter } = await import('node:events');
  return { Bonjour: class {
    server = { mdns: new EventEmitter() };
    publish() { mdns.published++; return {}; }
    find() { return { start() {}, stop() {}, on() {} }; }
    unpublishAll(sent?: () => void) { sent?.(); }
    destroy() {}
  } };
});

// Real RSA keys are slow to make on a busy PC.
vi.setConfig({ testTimeout: 30_000 });

const disposers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
  mdns.published = 0;
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

/** A machine that has never run fleet: an empty config folder and a free port. */
async function freshMachine(alias: string, deps: Partial<FleetControllerDeps> = {}) {
  const base = mkdtempSync(join(tmpdir(), 'helm-first-start-'));
  disposers.push(() => rmSync(base, { recursive: true, force: true }));
  for (const name of ['APPDATA', 'XDG_CONFIG_HOME', 'HOME']) vi.stubEnv(name, base);
  vi.resetModules();
  const { FleetController } = await import('../src/mcp/peer/fleet-controller.js');
  const { PinnedCertStore } = await import('../src/mcp/peer/pinned-cert-store.js');
  const { SecretStore } = await import('../src/mcp/peer/secret-store.js');
  const { PeerConfigManager } = await import('../src/session/peer-config-manager.js');
  const { SELF_SIGNED_CERT_FILE: certFile, MACHINE_IDENTITY_FILE: identityFile } = await import('../src/session/persistence-paths.js');
  expect(certFile.startsWith(base)).toBe(true);
  expect(existsSync(certFile)).toBe(false);

  const config = { enabled: true, host: '127.0.0.1', port: await freePort() };
  const events: Array<{ channel: string; payload: any }> = [];
  const pins = new PinnedCertStore(() => {});
  const secrets = new SecretStore(() => {});
  const peers = new PeerConfigManager(() => {});
  const controller = new FleetController({
    getConfig: () => config,
    onCall: async () => 'unused',
    pinnedCertStore: pins,
    secretStore: secrets,
    peerConfigManager: peers,
    setLinkManager: () => {},
    alias,
    broadcast: (channel, payload) => { events.push({ channel, payload }); },
    ...deps,
  });
  disposers.push(() => controller.stop());

  const next = (channel: string): Promise<any> => vi.waitFor(() => {
    const event = events.find((e) => e.channel === channel);
    if (!event) throw new Error(`${alias}: no ${channel}; saw ${JSON.stringify(events)}`);
    return event.payload;
  }, { timeout: 15_000 });

  return { config, controller, pins, secrets, peers, next, certFile, identityFile, address: `127.0.0.1:${config.port}` };
}

type Machine = Awaited<ReturnType<typeof freshMachine>>;

async function dial(from: Machine, to: Machine) {
  const coordinator = from.controller.currentPairingRuntime()!.coordinator;
  const { sessionId } = coordinator.start({ machineId: '', alias: '', address: to.address, certFp: '' });
  const [mine, theirs] = await Promise.all([from.next('peer:sas'), to.next('peer:sas')]);
  return { sessionId: sessionId!, codes: [mine.sas, theirs.sas] as [string, string] };
}

function acceptOnBoth(sessionId: string, ...machines: Machine[]): void {
  for (const m of machines) m.controller.currentPairingRuntime()!.coordinator.confirm(sessionId, true);
}

describe('the first start of fleet on two fresh machines', () => {
  it('shows the same code on both and pairs', async () => {
    const a = await freshMachine('A');
    const b = await freshMachine('B');
    await Promise.all([a.controller.start(), b.controller.start()]);

    const { sessionId, codes } = await dial(a, b);
    expect(codes[0]).toMatch(/^\d{6}$/);
    expect(codes[1]).toBe(codes[0]);

    acceptOnBoth(sessionId, a, b);
    await Promise.all([a.next('peer:paired'), b.next('peer:paired')]);
    expect(a.peers.list()).toHaveLength(1);
    expect(b.peers.list()).toHaveLength(1);
  });

  it('still refuses when the caller was shown another certificate, and saves nothing', async () => {
    const a = await freshMachine('A', {
      connectPairing: async (opts) => {
        const { connectPairingSocket } = await import('../src/mcp/peer/pairing-socket.js');
        const socket = await connectPairingSocket(opts);
        // What a machine in the middle looks like from here: not B's certificate.
        Object.defineProperty(socket, 'peerCertFp', { value: Array(32).fill('AA').join(':') });
        return socket;
      },
    });
    const b = await freshMachine('B');
    await Promise.all([a.controller.start(), b.controller.start()]);

    const { sessionId, codes } = await dial(a, b);
    expect(codes[1]).not.toBe(codes[0]);

    // Even two careless users who both press Confirm must not get a pairing.
    acceptOnBoth(sessionId, a, b);
    await Promise.all([a.next('peer:failed'), b.next('peer:failed')]);
    for (const m of [a, b]) {
      expect(m.peers.list()).toEqual([]);
      expect(m.pins.exportAll()).toEqual([]);
      expect(m.secrets.exportAll()).toEqual({});
    }
  });

  it.each(['the toggle', 'app shutdown'])('stays down when %s turns it off while the certificate is being made', async (how) => {
    const startTransport = vi.fn<NonNullable<FleetControllerDeps['startTransport']>>(async (...args) => {
      const { startFleetIfEnabled } = await import('../src/mcp/peer/fleet-startup.js');
      return startFleetIfEnabled(...args);
    });
    const a = await freshMachine('A', { startTransport });

    const starting = a.controller.start();
    // The identity is written right before the certificate is asked for.
    while (!existsSync(a.identityFile)) await Promise.resolve();
    expect(existsSync(a.certFile)).toBe(false);
    let off: Promise<void>;
    if (how === 'the toggle') {
      a.config.enabled = false;
      off = a.controller.applyConfig();
    } else {
      off = a.controller.stop();
    }
    await Promise.all([starting, off]);

    expect(startTransport).not.toHaveBeenCalled();
    expect(mdns.published).toBe(0);
    expect(a.controller.isRunning()).toBe(false);
    expect(await isListening(a.config.port)).toBe(false);
  });

  it('reports a certificate that cannot be made, brings nothing up, and works on the next try', async () => {
    const a = await freshMachine('A');
    // A folder where the certificate file belongs makes the write fail.
    mkdirSync(join(a.certFile, 'in-the-way'), { recursive: true });

    await expect(a.controller.start()).rejects.toThrow();
    expect(a.controller.status()).toMatchObject({ running: false, error: expect.any(String) });
    expect(mdns.published).toBe(0);
    expect(await isListening(a.config.port)).toBe(false);

    rmSync(a.certFile, { recursive: true });
    await a.controller.applyConfig();
    expect(a.controller.status()).toMatchObject({ running: true, error: null });
    expect(await isListening(a.config.port)).toBe(true);
  });
});
