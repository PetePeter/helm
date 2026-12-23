/**
 * fleet-session-id — the `fleet:<peerId>:<realSessionId>` wrapper that makes a
 * remote session id addressable from another machine. Pure functions, no fakes.
 */

import { describe, it, expect } from 'vitest';
import {
  isFleetSessionId,
  parseFleetSessionId,
} from '../src/mcp/peer/fleet-session-id.js';
import { PROXY_SESSION_PREFIX } from '../src/mcp/peer/proxy-identity.js';

describe('isFleetSessionId', () => {
  it('does not collide with the peer-proxy identity prefix', () => {
    expect(isFleetSessionId(`${PROXY_SESSION_PREFIX}mac`)).toBe(false);
  });
});

describe('parseFleetSessionId', () => {
  it('splits on the first two colons only — a colon in the session id survives', () => {
    expect(parseFleetSessionId('fleet:mac:weird:id')).toEqual({
      peerId: 'mac',
      realSessionId: 'weird:id',
    });
  });

  it('returns undefined for a malformed fleet id (missing peer or session part)', () => {
    expect(parseFleetSessionId('fleet:')).toBeUndefined();
    expect(parseFleetSessionId('fleet:mac')).toBeUndefined();
    expect(parseFleetSessionId('fleet:mac:')).toBeUndefined();
    expect(parseFleetSessionId('fleet::uuid')).toBeUndefined();
  });
});
