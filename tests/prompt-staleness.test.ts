import { describe, expect, it } from 'vitest';
import { promptStaleness } from '../src/session/prompt-staleness.js';

const MIN = 60_000;

describe('promptStaleness', () => {
  it('is fresh until the 60 minute default timer, then expired', () => {
    expect(promptStaleness(0, 60 * MIN, undefined)).toBe('fresh');
    expect(promptStaleness(0, 60 * MIN + 1, undefined)).toBe('expired');
  });

  it('a timer of 0 (Off) never goes stale', () => {
    expect(promptStaleness(0, 10 ** 12, { cacheExpireMinutes: 0 })).toBe('fresh');
  });
});
