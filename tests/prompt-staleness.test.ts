import { describe, expect, it } from 'vitest';
import { expireAfterMs, promptStaleness } from '../src/session/prompt-staleness.js';

const MIN = 60_000;

describe('expireAfterMs — the one cache timer', () => {
  it('absent is the 60 minute default, N is N minutes, 0 is Off (never)', () => {
    expect(expireAfterMs(undefined)).toBe(60 * MIN);
    expect(expireAfterMs({})).toBe(60 * MIN);
    expect(expireAfterMs({ cacheExpireMinutes: 90 })).toBe(90 * MIN);
    expect(expireAfterMs({ cacheExpireMinutes: 0 })).toBe(Infinity);
  });
});

describe('promptStaleness', () => {
  it('is fresh until the 60 minute default timer, then expired', () => {
    expect(promptStaleness(0, 60 * MIN, undefined)).toBe('fresh');
    expect(promptStaleness(0, 60 * MIN + 1, undefined)).toBe('expired');
  });

  it('honours a custom timer', () => {
    expect(promptStaleness(0, 10 * MIN, { cacheExpireMinutes: 10 })).toBe('fresh');
    expect(promptStaleness(0, 10 * MIN + 1, { cacheExpireMinutes: 10 })).toBe('expired');
  });

  it('a timer of 0 (Off) never goes stale', () => {
    expect(promptStaleness(0, 10 ** 12, { cacheExpireMinutes: 0 })).toBe('fresh');
  });

  it('a never-prompted session is fresh', () => {
    expect(promptStaleness(undefined, 10 ** 12, undefined)).toBe('fresh');
  });
});
