import { describe, expect, it } from 'vitest';
import { buildFactoryCreate, buildFactoryPatch, defaultManagerTool, draftFromFactory, newFactoryDraft } from '../renderer/factory/factory-settings.js';
import { DEFAULT_MAX_WORKERS, DEFAULT_UAT_EVERY, MAX_FACTORY_WORKERS, MAX_UAT_EVERY } from '../src/types/factory.js';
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

describe('UAT settings in the form', () => {
  const base = factory('f', [], { name: 'A', targetBranch: 'main', maxWorkers: 3, pushToRemote: true });

  it('shows the default cadence, sends only a change, and refuses one out of 0..limit', () => {
    expect(draftFromFactory(base)).toMatchObject({ uatEvery: DEFAULT_UAT_EVERY, uatPrompt: '' });
    expect(buildFactoryPatch(base, { ...draftFromFactory(base), uatEvery: '0', uatPrompt: ' Run npm start ' }).patch).toEqual({ uatEvery: 0, uatPrompt: 'Run npm start' });
    for (const uatEvery of ['', '-1', '1.5', String(MAX_UAT_EVERY + 1)]) {
      expect(buildFactoryPatch(base, { ...draftFromFactory(base), uatEvery }).errors.uatEvery).toBeTruthy();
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

  it('refuses a half-filled or inverted pair', () => {
    for (const row of [{ amber: '1000', red: '' }, { amber: '2000', red: '1000' }, { amber: '0', red: '5' }]) {
      expect(buildFactoryPatch(base, { ...draftFromFactory(base), contextLimits: { worker: { codex: row } } }).errors.contextLimits).toBeTruthy();
    }
  });

  it('New factory sends the factory manager\'s limits with the factory', () => {
    const d = { ...newFactoryDraft({ projectId: 'p1', targetBranch: 'main', cliType: 'claude-code' }), name: 'A', contextLimits: { 'factory-manager': { 'claude-code': { amber: 80000, red: 120000 } } } };
    expect(buildFactoryCreate(d).factory.contextLimits).toEqual({ 'factory-manager': { 'claude-code': { amber: 80000, red: 120000 } } });
  });
});

describe('buildFactoryCreate (New factory)', () => {
  const draft = () => ({ ...newFactoryDraft({ projectId: 'p1', targetBranch: 'main', cliType: 'claude-code' }), name: 'Alpha' });

  it('defaults to the given project, branch and tool, the default worker cap, and push off (on only once a remote is found)', () => {
    expect(newFactoryDraft({ projectId: 'p1', targetBranch: 'main', cliType: 'claude-code' })).toEqual({
      projectId: 'p1', name: '', targetBranch: 'main', maxWorkers: DEFAULT_MAX_WORKERS, pushToRemote: false, keepWarmManagers: true, keepWarmWorkers: false, cliType: 'claude-code', firstInstruction: '',
      toolPools: { 'sequence-manager': [], worker: [], reviewer: [] }, contextLimits: {}, uatEvery: DEFAULT_UAT_EVERY, uatPrompt: '',
    });
  });

  it('defaults the manager tool to the first one that fully enforces the factory manager role', () => {
    const table = {
      luna: { name: 'Luna', roles: { 'factory-manager': { level: 'none' as const, reason: '' } } },
      codex: { name: 'Codex', roles: { 'factory-manager': { level: 'partial' as const, reason: '' } } },
      claude: { name: 'Claude', roles: { 'factory-manager': { level: 'full' as const, reason: '' } } },
      haiku: { name: 'Haiku', roles: { 'factory-manager': { level: 'full' as const, reason: '' } } },
    };
    expect(defaultManagerTool(['luna', 'codex', 'claude', 'haiku'], table)).toBe('claude');
    expect(defaultManagerTool(['luna', 'codex'], table)).toBe('luna');
    expect(defaultManagerTool(['luna'], {})).toBe('luna');
    expect(defaultManagerTool([], table)).toBe('');
  });

  it('builds the factory and its manager, trimmed, with no prompt when the first instruction is blank', () => {
    expect(buildFactoryCreate({ ...draft(), name: ' Alpha ', maxWorkers: '5', firstInstruction: '  ' })).toEqual({
      factory: { projectId: 'p1', name: 'Alpha', targetBranch: 'main', maxWorkers: 5, pushToRemote: false, keepWarmManagers: true },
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

describe('keep-warm toggles in the settings patch (P-2598)', () => {
  it('sends a toggle only when it changed, absent counting as off', async () => {
    const { buildFactoryPatch, draftFromFactory } = await import('../renderer/factory/factory-settings.js');
    const node = { id: 'f', projectId: 'p', name: 'A', targetBranch: 'main', maxWorkers: 3, pushToRemote: true, keepWarmWorkers: true } as never;
    expect(buildFactoryPatch(node, draftFromFactory(node)).patch).toEqual({});
    expect(buildFactoryPatch(node, { ...draftFromFactory(node), keepWarmManagers: true, keepWarmWorkers: false }).patch).toEqual({ keepWarmManagers: true, keepWarmWorkers: false });
  });
});
