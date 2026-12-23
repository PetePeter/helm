import { describe, expect, it } from 'vitest';
import { buildFactoryCreate, buildFactoryPatch, draftFromFactory, newFactoryDraft } from '../renderer/factory/factory-settings.js';
import { MAX_FACTORY_WORKERS } from '../src/types/factory.js';
import { factory } from './factory-test-data.js';

describe('buildFactoryPatch', () => {
  const base = factory('f', [], { name: 'ux-fix', targetBranch: 'wip/ux', maxWorkers: 3, pushToRemote: true });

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

describe('factory context limits in the form', () => {
  const base = factory('f', [], { name: 'A', targetBranch: 'main', maxWorkers: 3, pushToRemote: true, toolPools: { worker: [{ cliType: 'codex', max: 1 }] } });

  it('blank rows mean the tool\'s own limits and send nothing; an edit sends the whole map; emptying clears it', () => {
    const draft = { ...draftFromFactory(base), contextLimits: { worker: { codex: { amber: '', red: '' } } } };
    expect(buildFactoryPatch(base, draft).patch).toEqual({});
    draft.contextLimits.worker.codex = { amber: '1000', red: '2000' };
    expect(buildFactoryPatch(base, draft).patch).toEqual({ contextLimits: { worker: { codex: { amber: 1000, red: 2000 } } } });
    const withLimits = { ...base, contextLimits: { worker: { codex: { amber: 1000, red: 2000 } } } };
    expect(buildFactoryPatch(withLimits, draftFromFactory(withLimits)).patch).toEqual({});
    expect(buildFactoryPatch(withLimits, { ...draftFromFactory(withLimits), contextLimits: { worker: { codex: { amber: '', red: '' } } } }).patch).toEqual({ contextLimits: {} });
  });

  it('a limit on a tool no longer in the role\'s pool is dropped, so no hidden limit is saved', () => {
    const draft = { ...draftFromFactory(base), toolPools: { 'sequence-manager': [], worker: [{ cliType: 'claude', max: 1 }], reviewer: [] }, contextLimits: { worker: { codex: { amber: '1000', red: '2000' }, claude: { amber: '10', red: '20' } } } };
    expect(buildFactoryPatch(base, draft).patch.contextLimits).toEqual({ worker: { claude: { amber: 10, red: 20 } } });
  });
});

describe('buildFactoryCreate (New factory)', () => {
  const draft = () => ({ ...newFactoryDraft({ projectId: 'p1', targetBranch: 'main', cliType: 'claude-code' }), name: 'Alpha' });

  it('builds the factory and its manager, trimmed, with no prompt when the first instruction is blank', () => {
    expect(buildFactoryCreate({ ...draft(), name: ' Alpha ', maxWorkers: '5', firstInstruction: '  ' })).toEqual({
      factory: { projectId: 'p1', name: 'Alpha', targetBranch: 'main', maxWorkers: 5, pushToRemote: false, keepWarmManagers: true },
      manager: { cliType: 'claude-code' },
      errors: {},
    });
    expect(buildFactoryCreate({ ...draft(), firstInstruction: ' Ship U1 ' }).manager).toEqual({ cliType: 'claude-code', initialPrompt: 'Ship U1' });
  });
});

