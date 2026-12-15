import { describe, expect, it } from 'vitest';
import { promptStaleness, shortCacheMs } from '../src/session/prompt-staleness.js';

const MIN = 60_000;

describe('promptStaleness', () => {
  // One tier: the long cache. The short cache is no longer a stage — there is
  // no early warning between a fresh prompt and the point the session expires.
  it('is fresh until the single 60 minute default tier, then expired', () => {
    expect(promptStaleness(0, 5 * MIN + 1, undefined)).toBe('fresh');
    expect(promptStaleness(0, 60 * MIN, undefined)).toBe('fresh');
    expect(promptStaleness(0, 60 * MIN + 1, undefined)).toBe('expired');
  });

  it('honours the per-CLI tier, and the short cache setting moves nothing', () => {
    expect(promptStaleness(0, 10 * MIN, { cacheWarnMinutes: 2, cacheExpireMinutes: 10 })).toBe('fresh');
    expect(promptStaleness(0, 11 * MIN, { cacheWarnMinutes: 2, cacheExpireMinutes: 10 })).toBe('expired');
    expect(promptStaleness(0, 11 * MIN, { cacheWarnMinutes: 30, cacheExpireMinutes: 10 })).toBe('expired');
  });

  it('a CLI with no prompt cache (local model) never goes stale', () => {
    expect(promptStaleness(0, 10 ** 12, { noPromptCache: true })).toBe('fresh');
  });

  it('a never-prompted session is fresh', () => {
    expect(promptStaleness(undefined, 10 ** 12, undefined)).toBe('fresh');
  });
});

describe('shortCacheMs', () => {
  // Keep-warm (and the row fade) protect the CLI's short cache; it is a window
  // to keep warm, not a staleness stage.
  it('is the CLI short cache window: 5 minutes by default, per-CLI when set', () => {
    expect(shortCacheMs(undefined)).toBe(5 * MIN);
    expect(shortCacheMs({ cacheWarnMinutes: 3 })).toBe(3 * MIN);
  });
});
