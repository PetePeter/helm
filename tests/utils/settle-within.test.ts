import { describe, expect, it } from 'vitest';
import { settleWithin } from '../../src/utils/settle-within.js';

describe('settleWithin', () => {

  it('resolves false when a task outlives the limit, without waiting for it', async () => {
    const started = Date.now();
    const result = await settleWithin([new Promise(() => undefined)], 30);
    expect(result).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
