/** Address order of a merged peer: what gets dialled first decides if pairing works. */

import { describe, it, expect } from 'vitest';
import { PeerSightings } from '../src/mcp/peer/peer-sightings.js';
import type { LanAdapter } from '../src/mcp/peer/lan-adapters.js';

const VIRTUAL: LanAdapter = { name: 'VirtualBox', address: '192.168.56.1', prefix: 24 };
const WIFI: LanAdapter = { name: 'Wi-Fi', address: '192.168.1.5', prefix: 24 };

function mergedHosts(sender: string, hosts: string[], adapters: LanAdapter[]): string[] {
  const sightings = new PeerSightings();
  sightings.add('a', { machineId: 'p', alias: 'P', port: 1, sender, hosts });
  return sightings.merged('p', adapters)!.addresses.map((a) => a.replace(':1', ''));
}

describe('PeerSightings address order', () => {
  it('puts the sender first, then shared networks, then the rest, then our own address', () => {
    expect(mergedHosts(
      '192.168.1.20',
      ['192.168.56.1', '172.23.0.1', '192.168.1.21', '192.168.1.20'],
      [VIRTUAL, WIFI],
    )).toEqual(['192.168.1.20', '192.168.1.21', '172.23.0.1', '192.168.56.1']);
  });

  it('keeps our own address when it is all there is (two Helms on one PC)', () => {
    expect(mergedHosts('192.168.1.5', ['192.168.1.5'], [WIFI])).toEqual(['192.168.1.5']);
  });

  it('uses the real network size, not a fixed /24', () => {
    const wide: LanAdapter = { name: 'LAN', address: '10.0.0.5', prefix: 16 };
    expect(mergedHosts('', ['172.23.0.1', '10.0.9.9'], [wide])).toEqual(['10.0.9.9', '172.23.0.1']);
  });
});
