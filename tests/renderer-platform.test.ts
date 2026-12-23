/**
 * Renderer platform-detection tests.
 *
 * @vitest-environment jsdom
 */

import { describe, expect, it, afterEach, vi } from 'vitest';
import { getPlatform, hasCaseInsensitivePaths } from '../renderer/utils/platform.js';

afterEach(() => {
  delete (window as any).helmPlatform;
  vi.unstubAllGlobals();
});

describe('getPlatform', () => {

  it('does NOT read process.platform', () => {
    // process.platform is defined under vitest but never in the real renderer;
    // relying on it is what made the macOS bug invisible to the old tests.
    (window as any).helmPlatform = 'linux';
    expect(getPlatform()).toBe('linux');
    expect(getPlatform()).not.toBe(process.platform);
  });
});

describe('hasCaseInsensitivePaths', () => {
  it.each([
    ['win32', true],
    ['darwin', true],
    ['linux', false],
  ])('%s → %s', (platform, expected) => {
    (window as any).helmPlatform = platform;
    expect(hasCaseInsensitivePaths()).toBe(expected);
  });
});
