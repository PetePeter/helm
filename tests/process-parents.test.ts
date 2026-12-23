import { describe, expect, it, vi } from 'vitest';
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

  it('knows of no process when the snapshot fails', async () => {
    const probe = new ParentProbe(async () => { throw new Error('denied'); }, 0);
    expect(await probe.read()).toEqual(new Set());
  });
});
