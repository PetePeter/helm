/**
 * RuntimeGroupManager unit tests — real class, fake injected persist callback.
 * No mock/verify theatre: assertions read observable state via the public API.
 */

import { describe, it, expect, vi } from 'vitest';
import { RuntimeGroupManager } from '../src/session/runtime-group-manager.js';
import { type RuntimeGroup } from '../src/types/runtime-group.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('RuntimeGroupManager', () => {
  it('M1 one-group-max: adding a session to a second group evicts it from the first', () => {
    const mgr = new RuntimeGroupManager();
    const a = mgr.create('A');
    const b = mgr.create('B');

    mgr.addSession(a.id, 's1');
    mgr.addSession(b.id, 's1');

    expect(mgr.get(a.id)!.sessionIds).toEqual([]);
    expect(mgr.get(b.id)!.sessionIds).toEqual(['s1']);
    expect(mgr.groupForSession('s1')!.id).toBe(b.id);
  });

  it('M3 removeSessionEverywhere: strips membership and is a safe no-op on repeat', () => {
    const mgr = new RuntimeGroupManager();
    const a = mgr.create('A');
    mgr.addSession(a.id, 's1');

    mgr.removeSessionEverywhere('s1');
    expect(mgr.groupForSession('s1')).toBeNull();

    // Repeat call must not throw and must not change state.
    expect(() => mgr.removeSessionEverywhere('s1')).not.toThrow();
    expect(mgr.groupForSession('s1')).toBeNull();
  });

  it('M5 importAll sanitizes: only structurally valid groups survive', () => {
    const mgr = new RuntimeGroupManager();
    const valid: RuntimeGroup = {
      id: 'g1', name: 'Valid', sessionIds: ['s1'],
      collapsed: false, createdAt: 1, updatedAt: 2,
    };

    mgr.importAll([
      valid,
      { garbage: true } as unknown as RuntimeGroup,
      { id: 'x', name: 'y', sessionIds: 'notarray' } as unknown as RuntimeGroup,
    ]);

    const list = mgr.list();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('g1');
    expect(list[0].sessionIds).toEqual(['s1']);
  });
});
