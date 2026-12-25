/**
 * The network adapters fleet discovery works on: every IPv4 address of this
 * machine except loopback. Virtual adapters are kept on purpose — a peer may run
 * in a VM — and a useless one costs only a few packets.
 */

import { BlockList } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export interface LanAdapter {
  name: string;
  address: string;
  /** CIDR prefix length, e.g. 24. */
  prefix: number;
}

/** The OS lists only adapters that are up, so there is no state to check here. */
export function listLanAdapters(
  interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): LanAdapter[] {
  const adapters: LanAdapter[] = [];
  for (const [name, entries] of Object.entries(interfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      const prefix = Number(entry.cidr?.split('/')[1] ?? 32);
      adapters.push({ name, address: entry.address, prefix });
    }
  }
  return adapters;
}

/** Changes whenever the adapter must be opened anew (other address or network). */
export function adapterKey(adapter: LanAdapter): string {
  return `${adapter.name}|${adapter.address}/${adapter.prefix}`;
}

/** True when `host` (IPv4) is on the network this adapter is attached to. */
export function isOnAdapterNetwork(adapter: LanAdapter, host: string): boolean {
  const network = new BlockList();
  network.addSubnet(adapter.address, adapter.prefix, 'ipv4');
  return network.check(host, 'ipv4');
}
