/**
 * PeerDiscovery — LAN presence via mDNS (`_helm._tcp`), nothing more.
 *
 * SECURITY BOUNDARY: discovery reveals only that a Helm instance is present on
 * the network (machineId + alias + address). It grants NO access whatsoever —
 * access requires a completed SAS pairing. A discovered peer is merely a
 * candidate the user may choose to pair with.
 *
 * ONE BACKEND PER ADAPTER: a multicast socket sends on a single adapter, and left
 * to itself the OS picks it by metric — on a PC with VirtualBox or WSL often a
 * virtual one, so nobody on the real LAN ever heard us. Each adapter therefore
 * gets its own backend, and the adapter list is re-read while we run.
 *
 * The bonjour backend is INJECTED (default = real bonjour-service) so the parse,
 * self-filter, and lifecycle logic is unit-testable against a fake with no real
 * network. Our own machineId is filtered out, so we never present ourselves as a
 * pairing candidate.
 */

import { EventEmitter } from 'node:events';
import { isIPv4 } from 'node:net';
import { Bonjour } from 'bonjour-service';
import { logger } from '../../utils/logger.js';
import { adapterKey, listLanAdapters, type LanAdapter } from './lan-adapters.js';
import { PeerSightings, type PeerSighting } from './peer-sightings.js';

/** The mDNS service type Helm advertises/browses. */
export const HELM_SERVICE_TYPE = 'helm';

/** How often the adapter list is re-read, and a failed adapter retried. */
const ADAPTER_CHECK_MS = 5000;

/** Longest wait for a goodbye to go out before its socket is closed anyway. */
const GOODBYE_LIMIT_MS = 1000;

/** A peer seen on the LAN. Presence only — never an authorisation. */
export interface DiscoveredPeer {
  machineId: string;
  alias: string;
  /** host:port — the best candidate, i.e. `addresses[0]`. */
  address: string;
  /**
   * Every host:port the peer may answer on, best first. A peer with several
   * adapters advertises them all and not every one is routable from here, so the
   * dialler needs the whole list rather than a single guess.
   */
  addresses: string[];
}

export interface AdvertiseOptions {
  machineId: string;
  alias: string;
  port: number;
}

/** The minimal bonjour surface we depend on (real bonjour-service satisfies it). */
export interface BonjourBackend {
  publish(opts: {
    name: string;
    type: string;
    port: number;
    txt?: Record<string, string>;
    protocol?: 'tcp' | 'udp';
    probe?: boolean;
  }): { stop?: (cb?: () => void) => void };
  find(opts: { type: string; protocol?: 'tcp' | 'udp' } | null): BonjourBrowser;
  unpublishAll(cb?: () => void): void;
  destroy(cb?: () => void): void;
}

export interface BonjourBrowser {
  start(): void;
  stop(): void;
  on(event: 'up' | 'down', listener: (service: unknown) => void): unknown;
}

export interface PeerDiscoveryOptions {
  /** Our own machineId — filtered out of results (no self-pairing). */
  machineId: string;
  /** Injected backend factory; defaults to the real bonjour-service. */
  createBackend?: BackendFactory;
  /** Injected adapter list; defaults to this machine's. */
  listAdapters?: () => LanAdapter[];
}

/** `onError` reports a failure after creation; the backend is then unusable. */
export type BackendFactory = (adapter: LanAdapter, onError: (err: Error) => void) => BonjourBackend;

/** A backend at work on one adapter. */
interface OpenAdapter {
  key: string;
  adapter: LanAdapter;
  backend: BonjourBackend;
  browser: BonjourBrowser | null;
}

export class PeerDiscovery extends EventEmitter {
  private readonly ownMachineId: string;
  private readonly createBackend: BackendFactory;
  private readonly listAdapters: () => LanAdapter[];
  private readonly open = new Map<string, OpenAdapter>();
  private readonly sightings = new PeerSightings();
  /** What listeners were last told per machine, so repeats stay silent. */
  private readonly reported = new Map<string, string>();
  /** Last error per adapter, so a retry that fails the same way logs once. */
  private readonly errors = new Map<string, string>();
  private advert: AdvertiseOptions | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: PeerDiscoveryOptions) {
    super();
    this.ownMachineId = opts.machineId;
    this.createBackend = opts.createBackend ?? defaultBackendFactory;
    this.listAdapters = opts.listAdapters ?? listLanAdapters;
  }

  /**
   * Browse on every adapter and follow adapters that come and go. Idempotent.
   * Throws only when there are adapters and none of them works.
   */
  start(): void {
    if (this.timer) return;
    this.syncAdapters();
    if (this.open.size === 0 && this.errors.size > 0) {
      const reason = [...this.errors.values()][0];
      this.errors.clear();
      throw new Error(`Discovery failed on every network adapter: ${reason}`);
    }
    this.timer = setInterval(() => this.checkAdapters(), ADAPTER_CHECK_MS);
    this.timer.unref?.();
    logger.info(`[PeerDiscovery] Started browsing for _helm._tcp peers on ${this.open.size} adapter(s)`);
  }

  /** Advertise this instance as a `_helm._tcp` service with identity TXT. */
  advertise(opts: AdvertiseOptions): void {
    this.start();
    this.advert = opts;
    for (const entry of [...this.open.values()]) {
      try { this.publishOn(entry.backend, opts); } catch (err) { this.fail(entry, err); }
    }
    logger.info(`[PeerDiscovery] Advertising _helm._tcp as "${opts.alias}" on :${opts.port}`);
  }

  /** Tear down advertising + browsing. Sockets close once their goodbye is out. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.advert = null;
    const closing = [...this.open.values()];
    this.open.clear();
    this.sightings.clear();
    this.reported.clear();
    this.errors.clear();
    for (const entry of closing) closeWithGoodbye(entry);
    logger.info('[PeerDiscovery] Stopped');
  }

  // ------------------------------------------------------------- adapters

  private checkAdapters(): void {
    try {
      this.syncAdapters();
    } catch (err) {
      logger.warn(`[PeerDiscovery] Could not read the network adapters: ${describe(err)}`);
    }
  }

  /** Close adapters that are gone, open new ones, retry failed ones. */
  private syncAdapters(): void {
    const current = new Map(this.listAdapters().map((a) => [adapterKey(a), a]));
    for (const key of [...this.errors.keys()]) if (!current.has(key)) this.errors.delete(key);
    // Open first: a machine seen on both the old and the new adapter stays listed.
    for (const [key, adapter] of current) if (!this.open.has(key)) this.openAdapter(key, adapter);
    for (const entry of [...this.open.values()]) {
      if (current.has(entry.key)) continue;
      logger.info(`[PeerDiscovery] Adapter "${entry.adapter.name}" is gone`);
      this.dropAdapter(entry);
    }
  }

  private openAdapter(key: string, adapter: LanAdapter): void {
    let entry: OpenAdapter | null = null;
    try {
      const backend = this.createBackend(adapter, (err) => { if (entry) this.fail(entry, err); });
      const opened: OpenAdapter = { key, adapter, backend, browser: null };
      entry = opened;
      this.open.set(key, opened);
      const browser = backend.find({ type: HELM_SERVICE_TYPE, protocol: 'tcp' });
      opened.browser = browser;
      browser.on('up', (service) => this.onServiceUp(opened, service));
      browser.on('down', (service) => this.onServiceDown(opened, service));
      browser.start();
      if (this.advert) this.publishOn(backend, this.advert);
    } catch (err) {
      if (entry) this.fail(entry, err);
      else this.noteError(key, adapter, err);
    }
  }

  /** One adapter failed: close it alone. The next check tries it again. */
  private fail(entry: OpenAdapter, err: unknown): void {
    if (this.open.get(entry.key) !== entry) return; // already closed
    this.noteError(entry.key, entry.adapter, err);
    this.dropAdapter(entry);
  }

  private noteError(key: string, adapter: LanAdapter, err: unknown): void {
    const message = describe(err);
    if (this.errors.get(key) === message) return;
    this.errors.set(key, message);
    logger.warn(`[PeerDiscovery] Adapter "${adapter.name}" (${adapter.address}) failed: ${message}`);
  }

  /**
   * No goodbye here: a second adapter may be on the same LAN, and its listeners
   * would drop us although we are still there.
   */
  private dropAdapter(entry: OpenAdapter): void {
    this.open.delete(entry.key);
    closeNow(entry);
    for (const machineId of this.sightings.removeAdapter(entry.key)) this.report(machineId);
  }

  /**
   * `probe: false`: the library's name check would be answered by our own backend
   * on another adapter of the same LAN and stop the service. The name holds our
   * machineId, so it is unique without asking.
   */
  private publishOn(backend: BonjourBackend, opts: AdvertiseOptions): void {
    backend.publish({
      name: `helm-${opts.machineId}`,
      type: HELM_SERVICE_TYPE,
      protocol: 'tcp',
      port: opts.port,
      txt: { machineId: opts.machineId, alias: opts.alias },
      probe: false,
    });
  }

  // ------------------------------------------------------------- sightings

  private onServiceUp(entry: OpenAdapter, service: unknown): void {
    if (this.open.get(entry.key) !== entry) return;
    const sighting = parseService(service);
    if (!sighting || sighting.machineId === this.ownMachineId) return; // never self-pair
    this.sightings.add(entry.key, sighting);
    this.report(sighting.machineId);
  }

  private onServiceDown(entry: OpenAdapter, service: unknown): void {
    if (this.open.get(entry.key) !== entry) return;
    const machineId = readTxtMachineId(service);
    if (!machineId) return;
    this.sightings.remove(entry.key, machineId);
    this.report(machineId);
  }

  /** Tell listeners about a machine, only when its merged entry changed. */
  private report(machineId: string): void {
    const adapters = [...this.open.values()].map((entry) => entry.adapter);
    const peer = this.sightings.merged(machineId, adapters);
    if (!peer) {
      if (this.reported.delete(machineId)) this.emit('peer-lost', { machineId });
      return;
    }
    const snapshot = JSON.stringify(peer);
    if (this.reported.get(machineId) === snapshot) return;
    this.reported.set(machineId, snapshot);
    this.emit('peer-discovered', peer);
  }
}

function closeNow(entry: OpenAdapter): void {
  try { entry.browser?.stop(); } catch { /* ignore */ }
  try { entry.backend.destroy(); } catch { /* ignore */ }
}

/**
 * Closing right after unpublishAll() would discard the goodbye still queued in
 * the socket. The limit keeps a dead adapter from holding its socket open.
 */
function closeWithGoodbye(entry: OpenAdapter): void {
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(limit);
    closeNow(entry);
  };
  const limit = setTimeout(close, GOODBYE_LIMIT_MS);
  limit.unref?.();
  try { entry.backend.unpublishAll(close); } catch { close(); }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Extract machineId/alias/address from a bonjour Service; null if incomplete. */
function parseService(service: unknown): PeerSighting | null {
  if (!service || typeof service !== 'object') return null;
  const s = service as Record<string, any>;
  const txt = (s.txt && typeof s.txt === 'object') ? s.txt as Record<string, unknown> : {};
  const machineId = typeof txt.machineId === 'string' ? txt.machineId : '';
  if (!machineId) return null;
  const alias = typeof txt.alias === 'string' ? txt.alias : machineId;

  const hosts = pickHosts(s);
  const port = typeof s.port === 'number' ? s.port : Number(s.port) || 0;
  if (hosts.length === 0 || !port) return null;

  const sender = typeof s.referer?.address === 'string' ? s.referer.address : null;
  return { machineId, alias, port, sender, hosts };
}

/**
 * Candidate hosts, best first. The referer is where the announcement actually
 * came FROM, so it is the one address proven to reach us; the rest are whatever
 * else the peer advertises. IPv6 is dropped — link-local needs a scope suffix
 * that does not survive as a bare host. The mDNS hostname is the last resort.
 */
function pickHosts(s: Record<string, any>): string[] {
  const advertised: unknown[] = [s.referer?.address, ...(Array.isArray(s.addresses) ? s.addresses : [])];
  const ipv4 = advertised.filter((host): host is string => typeof host === 'string' && isIPv4(host));
  if (ipv4.length > 0) return [...new Set(ipv4)];
  return typeof s.host === 'string' && s.host ? [s.host] : [];
}

function readTxtMachineId(service: unknown): string {
  if (!service || typeof service !== 'object') return '';
  const txt = (service as any).txt;
  return txt && typeof txt.machineId === 'string' ? txt.machineId : '';
}

/**
 * Construct the real bonjour-service backend (tests inject a fake instead).
 * Imported STATICALLY: the main process is bundled as ESM, where esbuild rewrites
 * a bare CommonJS import into a shim that throws at runtime. bonjour-service is pure JS
 * (no native build), so a static import is safe on Windows, macOS and Linux alike.
 */
function defaultBackendFactory(adapter: LanAdapter, reportError: (err: Error) => void): BonjourBackend {
  // The library reports errors in the middle of its own handlers and then goes on
  // using the socket. Our answer is to close it, so let the handler finish first.
  const onError = (err: Error): void => queueMicrotask(() => reportError(err));
  // `interface` picks the sending adapter. The socket still binds to every address:
  // on macOS one bound to the adapter's address receives no multicast.
  const options = { interface: adapter.address, bind: '0.0.0.0' };
  const bonjour = new Bonjour(options as ConstructorParameters<typeof Bonjour>[0], onError);
  // bonjour-service leaves these unhandled, where an 'error' would end the process.
  const { mdns } = (bonjour as unknown as { server: { mdns: EventEmitter } }).server;
  mdns.on('error', onError);
  mdns.on('warning', (err: NodeJS.ErrnoException) => {
    // Without these two the adapter is deaf or sends elsewhere. Other warnings are
    // mostly malformed packets from the network.
    if (err.syscall === 'addMembership' || err.syscall === 'setMulticastInterface') onError(err);
  });
  return bonjour as unknown as BonjourBackend;
}
