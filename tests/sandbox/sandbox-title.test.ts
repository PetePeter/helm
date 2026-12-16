import { describe, expect, it } from 'vitest';
import { withSandboxPrefix } from '../../renderer/sandbox-title.js';

describe('withSandboxPrefix', () => {
  it('prefixes a title a window set later (the grid retitles itself)', () => {
    expect(withSandboxPrefix('Helm · Grid 1 · 4 sessions', '[SANDBOX default]')).toBe('[SANDBOX default] Helm · Grid 1 · 4 sessions');
  });

  it('does not stack the prefix when re-applied', () => {
    const once = withSandboxPrefix('Helm', '[SANDBOX ux]');
    expect(withSandboxPrefix(once, '[SANDBOX ux]')).toBe(once);
  });
});
