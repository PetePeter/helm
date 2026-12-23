/**
 * Renderer utils — shared helper function tests.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { getCliDisplayName } from '../renderer/utils.js';
import { state } from '../renderer/state.js';

const CLAUDE_ID = '5e1f5c1e-6c2f-4d54-9a3f-1c7d9b2a4e10';

describe('getCliDisplayName', () => {
  beforeEach(() => {
    state.cliToolsCache = {};
  });

  it('never prints a raw uuid when the reference does not resolve', () => {
    const label = getCliDisplayName(CLAUDE_ID);
    expect(label).not.toContain(CLAUDE_ID);
    expect(label).toBe('Unknown CLI');
  });
});

