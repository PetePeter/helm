import { describe, expect, it } from 'vitest';
import { factoryContextLimitsFor, resolveContextLimits } from '../src/session/context-limits';

const factory = { contextLimits: { worker: { claude: { amber: 50_000, red: 80_000 } }, 'sequence-manager': { claude: { amber: 90_000, red: 140_000 } } } };

describe('factory context limits', () => {
  it('the same tool gets the limits of the member\'s role', () => {
    expect(factoryContextLimitsFor(factory, { factoryRoleId: 'worker', cliType: 'claude' })).toEqual({ amber: 50_000, red: 80_000 });
    expect(factoryContextLimitsFor(factory, { factoryRoleId: 'sequence-manager', cliType: 'claude' })).toEqual({ amber: 90_000, red: 140_000 });
    expect(factoryContextLimitsFor(factory, { factoryRoleId: 'worker', cliType: 'codex' })).toBeUndefined();
    expect(factoryContextLimitsFor(factory, { cliType: 'claude' })).toBeUndefined();
    expect(factoryContextLimitsFor(null, { factoryRoleId: 'worker', cliType: 'claude' })).toBeUndefined();
  });

  it('a factory limit beats the CLI type\'s manual limit and the window rule; an invalid one is ignored', () => {
    const cli = { contextLimits: { amber: 100_000, red: 150_000 } };
    expect(resolveContextLimits(cli, 200_000, { amber: 50_000, red: 80_000 })).toEqual({ amber: 50_000, red: 80_000 });
    expect(resolveContextLimits(cli, 200_000, { amber: 90, red: 10 })).toEqual({ amber: 100_000, red: 150_000 });
    expect(resolveContextLimits(null, 200_000, undefined)).toEqual({ amber: 150_000, red: 180_000 });
  });
});

describe('renderer: a member ring finds its factory role', () => {
  it('nested members get their role\'s limits; non-members get none', async () => {
    const { memberContextLimitsIn } = await import('../renderer/factory/member-context-limits');
    const node = {
      id: 'f1', contextLimits: { worker: { claude: { amber: 1, red: 2 } } },
      members: [{ sessionId: 'fm', roleId: 'factory-manager', children: [{ sessionId: 'w1', roleId: 'worker', children: [] }] }],
    } as any;
    expect(memberContextLimitsIn([node], 'w1', 'claude')).toEqual({ amber: 1, red: 2 });
    expect(memberContextLimitsIn([node], 'fm', 'claude')).toBeUndefined();
    expect(memberContextLimitsIn([node], 'stranger', 'claude')).toBeUndefined();
  });
});
