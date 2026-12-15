import { describe, expect, it } from 'vitest';
import { settleWithin } from '../../src/utils/settle-within.js';

describe('settleWithin', () => {
  it('resolves true as soon as every task has settled, failures included', async () => {
    const result = await settleWithin([Promise.resolve(1), Promise.reject(new Error('boom')), new Promise(r => setTimeout(r, 10))], 5_000);
    expect(result).toBe(true);
  });

  it('resolves false when a task outlives the limit, without waiting for it', async () => {
    const started = Date.now();
    const result = await settleWithin([new Promise(() => undefined)], 30);
    expect(result).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('resolves true at once for no tasks', async () => {
    expect(await settleWithin([], 1_000)).toBe(true);
  });
});
