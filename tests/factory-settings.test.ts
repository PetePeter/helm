import { describe, expect, it } from 'vitest';
import { buildFactoryPatch, draftFromFactory } from '../renderer/factory/factory-settings.js';
import { MAX_FACTORY_WORKERS } from '../src/types/factory.js';
import { factory } from './factory-test-data.js';

describe('buildFactoryPatch', () => {
  const base = factory('f', [], { name: 'ux-fix', targetBranch: 'wip/ux', maxWorkers: 3, pushToRemote: true });

  it('is empty when nothing changed', () => {
    expect(buildFactoryPatch(base, draftFromFactory(base))).toEqual({ patch: {}, errors: {} });
  });

  it('sends only the changed fields, trimmed, with the worker count as a number', () => {
    const result = buildFactoryPatch(base, { name: '  ux-fix 2 ', targetBranch: 'wip/ux', maxWorkers: '5', pushToRemote: false });
    expect(result).toEqual({ patch: { name: 'ux-fix 2', maxWorkers: 5, pushToRemote: false }, errors: {} });
  });

  it('refuses blanks, branch names with spaces, and worker counts outside 1..limit', () => {
    const bad = buildFactoryPatch(base, { name: ' ', targetBranch: 'two words', maxWorkers: '', pushToRemote: true });
    expect(Object.keys(bad.errors).sort()).toEqual(['maxWorkers', 'name', 'targetBranch']);
    expect(bad.patch).toEqual({});
    expect(buildFactoryPatch(base, { ...draftFromFactory(base), maxWorkers: String(MAX_FACTORY_WORKERS) }).patch).toEqual({ maxWorkers: MAX_FACTORY_WORKERS });
    for (const maxWorkers of ['0', '-2', '2.5', 'abc', String(MAX_FACTORY_WORKERS + 1)]) {
      expect(buildFactoryPatch(base, { ...draftFromFactory(base), maxWorkers }).errors.maxWorkers).toBeTruthy();
    }
  });
});
