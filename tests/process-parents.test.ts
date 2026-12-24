import { describe, expect, it, vi } from 'vitest';
import { PtyManager } from '../src/session/pty-manager.js';
import { listProcessParents, ParentProbe } from '../src/session/process-parents.js';

describe('process parents', () => {
  it('finds the parent of this very process', async () => {
    expect(await listProcessParents()).toContain(process.ppid);
  }, 20_000);

  it('answers every caller from a snapshot started after it asked, one snapshot per burst', async () => {
    const finish: Array<(pids: Set<number>) => void> = [];
    const probe = new ParentProbe(() => new Promise(resolve => { finish.push(resolve); }), 0);
    const burst = [probe.read(), probe.read()];
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    const late = probe.read();
    finish[0](new Set([1]));
    expect(await Promise.all(burst)).toEqual([new Set([1]), new Set([1])]);
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[1](new Set([2]));
    expect(await late).toEqual(new Set([2]));
  });

  it('tries once more, then answers "unknown"; an empty list is no answer either', async () => {
    const lists = [new Set<number>(), new Set([1]), new Set<number>(), new Set<number>()];
    const probe = new ParentProbe(async () => lists.shift()!, 0);
    expect(await probe.read()).toEqual(new Set([1]));
    expect(await probe.read()).toBeNull();
    expect(lists).toEqual([]);
  });

  it('calls a shell bare only on proof: not after two failed lists, but on a second one that worked', async () => {
    let failures = 2;
    const probe = new ParentProbe(async () => {
      if (failures-- > 0) throw new Error('timed out');
      return new Set([1]);
    }, 0);
    const pty = { pid: 7, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} };
    const manager = new PtyManager({ spawn: () => pty as any }, probe);
    manager.spawn({ sessionId: 's1', command: 'claude' });
    expect(await manager.isShellBare('s1')).toBe(false);
    failures = 1;
    expect(await manager.isShellBare('s1')).toBe(true);
  });
});
