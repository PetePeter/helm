/**
 * PeerSightings — which machine was seen on which adapter, merged to one entry
 * per machine.
 *
 * WHY per adapter: two machines can share several networks. A goodbye (or an
 * unplugged cable) on one says nothing about the others, so a machine is gone
 * only when no adapter sees it any more.
 */

import { isIPv4 } from 'node:net';
import { isOnAdapterNetwork, type LanAdapter } from './lan-adapters.js';
import type { DiscoveredPeer } from './peer-discovery.js';

/** One announcement, as heard on one adapter. */
export interface PeerSighting {
  machineId: string;
  alias: string;
  port: number;
  /** Where the announcement came from, if known: proven to reach us. */
  sender: string | null;
  /** Every host the peer may answer on, sender first. */
  hosts: string[];
}

export class PeerSightings {
  /** machineId → adapter key → sighting, in the order the adapters saw it. */
  private readonly byMachine = new Map<string, Map<string, PeerSighting>>();

  add(adapter: string, sighting: PeerSighting): void {
    const seen = this.byMachine.get(sighting.machineId) ?? new Map<string, PeerSighting>();
    seen.set(adapter, sighting);
    this.byMachine.set(sighting.machineId, seen);
  }

  remove(adapter: string, machineId: string): void {
    const seen = this.byMachine.get(machineId);
    seen?.delete(adapter);
    if (seen?.size === 0) this.byMachine.delete(machineId);
  }

  /** Forget everything one adapter saw; returns the machines it had seen. */
  removeAdapter(adapter: string): string[] {
    const affected = [...this.byMachine].filter(([, seen]) => seen.has(adapter)).map(([id]) => id);
    for (const machineId of affected) this.remove(adapter, machineId);
    return affected;
  }

  clear(): void {
    this.byMachine.clear();
  }

  /** The one entry to show for a machine, or null when no adapter sees it. */
  merged(machineId: string, adapters: LanAdapter[]): DiscoveredPeer | null {
    const sightings = [...(this.byMachine.get(machineId)?.values() ?? [])];
    if (sightings.length === 0) return null;
    const senders = new Set(sightings.map((s) => s.sender));
    const candidates = sightings.flatMap((s) => s.hosts.map((host) => ({
      address: `${host}:${s.port}`,
      rank: rankHost(host, senders.has(host), adapters),
    })));
    // sort() is stable, so equal ranks keep the order in which they were seen and
    // a second sighting never pushes a working first address aside.
    candidates.sort((a, b) => a.rank - b.rank);
    const addresses = [...new Set(candidates.map((c) => c.address))];
    return { machineId, alias: sightings[sightings.length - 1].alias, address: addresses[0], addresses };
  }
}

/**
 * Lower dials first. An address that is also OURS goes last: VirtualBox gives
 * every PC the same host-only address, and dialling it reaches ourselves. It is
 * not dropped, because two Helms on one PC do share their addresses.
 */
function rankHost(host: string, isSender: boolean, adapters: LanAdapter[]): number {
  if (adapters.some((a) => a.address === host)) return 3;
  const shared = isIPv4(host) && adapters.some((a) => isOnAdapterNetwork(a, host));
  if (shared) return isSender ? 0 : 1;
  return 2;
}
