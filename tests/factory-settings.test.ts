import { describe, expect, it } from 'vitest';
import { buildFactoryCreate, buildFactoryPatch, draftFromFactory, newFactoryDraft } from '../renderer/factory/factory-settings.js';
import { DEFAULT_MAX_WORKERS, MAX_FACTORY_WORKERS } from '../src/types/factory.js';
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

describe('buildFactoryCreate (New factory)', () => {
  const draft = () => ({ ...newFactoryDraft({ projectId: 'p1', targetBranch: 'main', cliType: 'claude-code' }), name: 'Alpha' });

  it('defaults to the given project, branch and tool, the default worker cap, and push on', () => {
    expect(newFactoryDraft({ projectId: 'p1', targetBranch: 'main', cliType: 'claude-code' })).toEqual({
      projectId: 'p1', name: '', targetBranch: 'main', maxWorkers: DEFAULT_MAX_WORKERS, pushToRemote: true, cliType: 'claude-code', firstInstruction: '',
    });
  });

  it('builds the factory and its manager, trimmed, with no prompt when the first instruction is blank', () => {
    expect(buildFactoryCreate({ ...draft(), name: ' Alpha ', maxWorkers: '5', firstInstruction: '  ' })).toEqual({
      factory: { projectId: 'p1', name: 'Alpha', targetBranch: 'main', maxWorkers: 5, pushToRemote: true },
      manager: { cliType: 'claude-code' },
      errors: {},
    });
    expect(buildFactoryCreate({ ...draft(), firstInstruction: ' Ship U1 ' }).manager).toEqual({ cliType: 'claude-code', initialPrompt: 'Ship U1' });
  });

  it('refuses a missing project or tool with the same field rules as Settings', () => {
    const bad = buildFactoryCreate({ ...draft(), projectId: '', cliType: '', name: '', targetBranch: 'a b', maxWorkers: '0' });
    expect(Object.keys(bad.errors).sort()).toEqual(['cliType', 'maxWorkers', 'name', 'projectId', 'targetBranch']);
  });
});
