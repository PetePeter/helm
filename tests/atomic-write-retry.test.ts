/**
 * Windows briefly refuses a rename while an indexer or scanner holds the target.
 * The async write already retried; the blocking write used at quit did not, so a
 * scanner lock at that moment dropped the pending change.
 */
import { describe, expect, it } from 'vitest';
import { renameWithRetry, renameWithRetrySync } from '../src/session/persistence-utils.js';

const refused = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code });

describe('renameWithRetrySync', () => {
  it('retries a rename that is refused while the target is locked, then succeeds', () => {
    let calls = 0;
    renameWithRetrySync('a', 'b', () => {
      if (++calls <= 2) throw refused(calls === 1 ? 'EPERM' : 'EBUSY');
    });
    expect(calls).toBe(3);
  });

  it('gives up after a bounded number of attempts and surfaces the error', () => {
    let calls = 0;
    expect(() => renameWithRetrySync('a', 'b', () => { calls++; throw refused('EACCES'); })).toThrow(/EACCES/);
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(10);
  });

  it('does not retry an error that is not a lock', () => {
    let calls = 0;
    expect(() => renameWithRetrySync('a', 'b', () => { calls++; throw refused('ENOENT'); })).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });
});

describe('renameWithRetry', () => {
  it('behaves the same way asynchronously', async () => {
    let calls = 0;
    await renameWithRetry('a', 'b', async () => { if (++calls === 1) throw refused('EBUSY'); });
    expect(calls).toBe(2);
    await expect(renameWithRetry('a', 'b', async () => { throw refused('ENOENT'); })).rejects.toThrow(/ENOENT/);
  });
});
