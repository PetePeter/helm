/** factory_add_sequence: hand a sequence to a factory; it counts at once, after its members close, and across a restart. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { makeFactoryHarness, spawnSm } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function setup() {
  const h = makeFactoryHarness({ git: true });
  const factory = h.factories.create({ projectId: h.project.id, name: 'Toycalc', targetBranch: 'main', pushToRemote: false, maxWorkers: 8 });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
  const sequence = h.planManager.createSequence(h.workDir, 'Calc');
  h.planManager.assignSequence(h.planManager.create(h.workDir, 'Add', 'x').id, sequence.id);
  return { h, factory, fm, sequence };
}

describe('factory_add_sequence', () => {
  it('an outsider hands a sequence over: counted 0/1 at once, the FM is told, re-adding is a no-op', async () => {
    const { h, factory, fm, sequence } = setup();
    const outsider = h.service.spawnCli('claude-code', h.workDir, 'Planner');

    await expect(h.service.factoryAddSequence(outsider.id, factory.id, sequence.id)).resolves.toMatchObject({ added: true });
    expect(h.service.factorySummary()[0]).toMatchObject({ sequencesDone: 0, sequencesTotal: 1 });
    expect(h.delivered.filter(d => d.sessionId === fm.id).map(d => d.text).join('\n')).toContain(`New sequence "Calc" (${sequence.id}) queued by Planner`);

    await expect(h.service.factoryAddSequence(undefined, factory.id, sequence.id)).resolves.toMatchObject({ added: false });
    expect(h.factories.get(factory.id)?.sequenceIds).toEqual([sequence.id]);
  });

  it('refuses a member of another factory, and a sequence of another project or unknown', async () => {
    const { h, factory, sequence } = setup();
    const other = h.factories.create({ projectId: h.project.id, name: 'Other', targetBranch: 'main', pushToRemote: false, maxWorkers: 8 });
    const otherFm = h.service.spawnCli('claude-code', h.workDir, 'Other FM', { roleId: 'factory-manager', factoryId: other.id });

    await expect(h.service.factoryAddSequence(otherFm.id, factory.id, sequence.id)).rejects.toThrow(/may not hand sequences/);
    await expect(h.service.factoryAddSequence(undefined, factory.id, 'nope')).rejects.toThrow(/Sequence not found/);
    expect(h.factories.get(factory.id)?.sequenceIds).toBeUndefined();
  });

  it('refuses to add an archived sequence to a factory', async () => {
    const { h, factory, sequence } = setup();
    expect(h.planManager.deleteSequence(sequence.id)).toBe(true);

    await expect(h.service.factoryAddSequence(undefined, factory.id, sequence.id)).rejects.toThrow(/archived/);

    expect(h.factories.get(factory.id)?.sequenceIds).toBeUndefined();
  });

  it('a spawned worker\'s sequence stays counted after the worker closes (UAT4: 1/1, not 0/0)', async () => {
    const { h, factory, fm, sequence } = setup();
    const plan = h.planManager.getForProject(h.project.id).find(p => p.sequenceId === sequence.id)!;
    const sm = await spawnSm(h, fm.id, 'Calc');
    const worker = await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' });
    expect(h.factories.get(factory.id)?.sequenceIds).toEqual([sequence.id]);

    expect(h.planManager.completeItem(plan.id, 'finished the work')?.status).toBe('done');
    h.sessionManager.removeSession(worker.sessionId, { force: true });
    h.sessionManager.removeSession(sm.sessionId, { force: true });
    expect(h.service.factorySummary()[0]).toMatchObject({ sequencesDone: 1, sequencesTotal: 1 });

    const dir = mkdtempSync(join(tmpdir(), 'helm-seqs-'));
    const file = join(dir, 'factories.yaml');
    saveFactories(h.factories.list(), file);
    expect(loadFactories(file)[0].sequenceIds).toEqual([sequence.id]);
    rmSync(dir, { recursive: true, force: true });
  });
});
