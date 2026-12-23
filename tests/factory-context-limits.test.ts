import { describe, expect, it } from 'vitest';
import { resolveContextLimits } from '../src/session/context-limits';

describe('factory context limits', () => {
  it('a factory limit beats the CLI type\'s manual limit and the window rule; an invalid one is ignored', () => {
    const cli = { contextLimits: { amber: 100_000, red: 150_000 } };
    expect(resolveContextLimits(cli, 200_000, { amber: 50_000, red: 80_000 })).toEqual({ amber: 50_000, red: 80_000 });
    expect(resolveContextLimits(cli, 200_000, { amber: 90, red: 10 })).toEqual({ amber: 100_000, red: 150_000 });
    expect(resolveContextLimits(null, 200_000, undefined)).toEqual({ amber: 150_000, red: 180_000 });
  });
});

