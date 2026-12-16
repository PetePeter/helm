/** factory_summary: the phone's per-factory reduction, from a real factory with real plans and sequences. */
import { describe, expect, it, vi } from 'vitest';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

describe('factory_summary', () => {
  it('counts the members\' sequences done/total, names the FM, and lists open asks', async () => {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'Toycalc', targetBranch: 'main', pushToRemote: false, maxWorkers: 8 });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const sm = await h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: 'S', cliTypeId: 'claude-code' });

    const open = h.planManager.create(h.workDir, 'Open', 'x');
    const queuedSibling = h.planManager.create(h.workDir, 'Queued sibling', 'x');
    const done = h.planManager.create(h.workDir, 'Done', 'x');
    const unrelated = h.planManager.create(h.workDir, 'Unrelated', 'x');
    const seqA = h.planManager.createSequence(h.workDir, 'A');
    const seqB = h.planManager.createSequence(h.workDir, 'B');
    const seqC = h.planManager.createSequence(h.workDir, 'C');
    h.planManager.assignSequence(open.id, seqA.id);
    h.planManager.assignSequence(queuedSibling.id, seqA.id);
    h.planManager.assignSequence(done.id, seqB.id);
    h.planManager.assignSequence(unrelated.id, seqC.id);
    await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: open.humanId!, cliTypeId: 'claude-code' });
    await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: done.humanId!, cliTypeId: 'claude-code' });
    expect(h.planManager.completeItem(done.id, 'finished the work')?.status).toBe('done');

    await h.service.factoryAsk(sm.sessionId, { question: 'allow negative b?', why: 'spec gap' });

    const [summary] = h.service.factorySummary();
    expect(summary).toMatchObject({
      factoryId: factory.id, name: 'Toycalc', fmSessionId: fm.id, sequencesDone: 1, sequencesTotal: 2,
    });
    expect(summary.sequences).toEqual(expect.arrayContaining([
      { id: seqA.id, title: 'A', done: 0, total: 2 },
      { id: seqB.id, title: 'B', done: 1, total: 1 },
    ]));
    expect(summary.sequences).toHaveLength(2);

    const worker = summary.members.find(m => m.planId === open.humanId)!;
    expect(worker).toMatchObject({ roleId: 'worker', planTitle: 'Open' });
    expect(worker.etaAt).toBeUndefined();
    h.sessionManager.updateSession(worker.sessionId, { eta: { at: 2_000, setAt: 1_500, startedAt: 1_000 } });
    expect(h.service.factorySummary()[0].members.find(m => m.sessionId === worker.sessionId))
      .toMatchObject({ etaStartedAt: 1_000, etaAt: 2_000 });
    // The SM's workers hold plans of A and B; its branch S-s names neither, so the first member plan's sequence wins.
    expect(summary.members.find(m => m.roleId === 'sequence-manager')?.sequenceId).toBe(seqA.id);
    expect(summary.members.map(m => m.roleId)).toEqual(expect.arrayContaining(['factory-manager', 'sequence-manager', 'worker']));

    expect(summary.asks).toEqual([
      { askId: sm.sessionId, fromSessionId: sm.sessionId, fromRole: 'sequence-manager', text: 'allow negative b?', at: expect.any(Number) },
    ]);
  });
});
