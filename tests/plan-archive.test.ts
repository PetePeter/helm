import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanManager } from '../src/session/plan-manager.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { clearCompletedPlans, clearEmptySequences, getPlanCleanupCounts } from '../src/session/plan-cleanup.js';
import { logger } from '../src/utils/logger.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/**
 * P-2600: the Clear actions archive instead of destroying. Archived items leave
 * every planning list and the dependency logic, but stay reachable by id and
 * P-number, keep their P-number reserved, and survive a reload.
 */
const dirPath = '/p2600';
const projectId = 'project-p2600';
const roots: string[] = [];
const projectStore = {
  resolveForPath: () => ({ id: projectId }),
  findByPath: () => ({ id: projectId }),
  getById: () => ({ canonicalPath: dirPath }),
  save: () => {},
} as any;

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'p2600-'));
  roots.push(root);
  const paths = getProfilePersistencePaths(root);
  mkdirSync(paths.plansDir, { recursive: true });
  const planManager = new PlanManager(projectStore, paths);
  const reload = () => {
    const pm = new PlanManager(projectStore, paths);
    return pm;
  };
  return { planManager, reload };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function donePlan(planManager: PlanManager, title: string) {
  const item = planManager.create(dirPath, title, '');
  planManager.setState(item.id, 'coding');
  planManager.completeItem(item.id, 'finished the work');
  return item;
}

beforeEach(() => vi.mocked(logger.info).mockClear());

describe('archive instead of destroy (P-2600)', () => {
  it('Clear completed archives done plans: hidden from lists, found by id and P-number, survives reload', () => {
    const { planManager, reload } = setup();
    const done = donePlan(planManager, 'Done');
    const open = planManager.create(dirPath, 'Open', '');

    expect(clearCompletedPlans(planManager, dirPath)).toBe(1);

    expect(planManager.getForDirectory(dirPath).map(i => i.id)).toEqual([open.id]);
    expect(planManager.exportDirectory(dirPath)!.items.map(i => i.id)).toEqual([open.id]);
    expect(planManager.getItem(done.id)?.archivedAt).toEqual(expect.any(Number));
    const byRef = planManager.resolveItemRef(done.humanId!);
    expect(byRef.status === 'found' && byRef.item.id).toBe(done.id);
    expect(getPlanCleanupCounts(planManager, dirPath).donePlans).toBe(0);

    const after = reload();
    expect(after.getItem(done.id)?.archivedAt).toEqual(expect.any(Number));
    expect(after.getForDirectory(dirPath).map(i => i.id)).toEqual([open.id]);
    expect(after.resolveItemRef(done.humanId!).status).toBe('found');
  });

  it('preserves the completion time and notes across retries and reload until the last follow-up finishes', () => {
    const { planManager: pm, reload } = setup();
    const source = pm.create(dirPath, 'Source', '');
    const first = pm.create(dirPath, 'First', '');
    const last = pm.create(dirPath, 'Last', '');
    for (const follow of [first, last]) pm.addDependency(source.id, follow.id);
    for (const plan of [source, first]) {
      pm.setState(plan.id, 'coding');
      pm.completeItem(plan.id, 'Initial notes');
    }
    const completedAt = source.stateUpdatedAt;
    for (let i = 0; i < 2; i++) pm.appendCompletionNotes(source.id, 'Merge line', 'A\n\nB');
    expect(clearCompletedPlans(pm, dirPath)).toBe(1);
    const after = reload();
    expect(after.getHandovers(last.id)).toMatchObject({
      handovers: [{ completedAt, notes: 'Initial notes\n\nMerge line\n\nA\n\nB' }],
    });
    after.setState(last.id, 'coding');
    after.completeItem(last.id, 'Last finished');
    expect(clearCompletedPlans(after, dirPath)).toBe(2);
  });

  it('never reuses an archived P-number, even after reload', () => {
    const { planManager, reload } = setup();
    const done = donePlan(planManager, 'Done');
    clearCompletedPlans(planManager, dirPath);
    const fresh = reload().create(dirPath, 'Next', '');
    expect(fresh.humanId).not.toBe(done.humanId);
    expect(Number(fresh.humanId!.slice(2))).toBeGreaterThan(Number(done.humanId!.slice(2)));
  });

  it('retains a needed done plan until explicit deletion rewires its unfinished blockers', () => {
    const { planManager } = setup();
    const parent = planManager.create(dirPath, 'Parent', '');
    const middle = planManager.create(dirPath, 'Middle', '');
    const child = planManager.create(dirPath, 'Child', '');
    planManager.setState(middle.id, 'coding');
    planManager.completeItem(middle.id, 'finished the work');
    expect(planManager.addDependency(parent.id, middle.id)).toBe(true);
    expect(planManager.addDependency(middle.id, child.id)).toBe(true);

    clearCompletedPlans(planManager, dirPath);

    expect(middle.archivedAt).toBeUndefined();
    expect(planManager.exportDirectory(dirPath)!.dependencies).toHaveLength(2);
    planManager.delete(middle.id);
    expect(planManager.getStartableForDirectory(dirPath).map(i => i.id)).toEqual([parent.id]);
    expect(planManager.exportDirectory(dirPath)!.dependencies).toEqual([{ fromId: parent.id, toId: child.id }]);
  });

  it('Clear empty sequences archives them; archived plans no longer keep a sequence alive', () => {
    const { planManager, reload } = setup();
    const lane = planManager.createSequence(dirPath, 'Lane');
    const done = donePlan(planManager, 'Done');
    planManager.assignSequence(done.id, lane.id);
    clearCompletedPlans(planManager, dirPath);

    expect(clearEmptySequences(planManager, dirPath)).toBe(1);

    expect(planManager.getSequencesForDirectory(dirPath)).toEqual([]);
    expect(planManager.getSequence(lane.id)?.archivedAt).toEqual(expect.any(Number));
    expect(planManager.assignSequence(planManager.create(dirPath, 'New', '').id, lane.id)).toBeNull();
    expect(reload().getSequence(lane.id)?.archivedAt).toEqual(expect.any(Number));
  });

  it('logs each archive batch with its count and ids', () => {
    const planManager = setup().planManager;
    const done = donePlan(planManager, 'Done');
    const lane = planManager.createSequence(dirPath, 'Lane');
    clearCompletedPlans(planManager, dirPath);
    clearEmptySequences(planManager, dirPath);

    const lines = vi.mocked(logger.info).mock.calls.map(c => String(c[0])).filter(l => l.includes('Archived'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(`1 completed plan(s)`);
    expect(lines[0]).toContain(done.humanId!);
    expect(lines[1]).toContain(`1 empty sequence(s)`);
    expect(lines[1]).toContain(lane.id);
  });

  it('preserves unknown plan and sequence keys when loaded records are archived and saved', () => {
    const root = mkdtempSync(join(tmpdir(), 'p2600-unknown-'));
    roots.push(root);
    const paths = getProfilePersistencePaths(root);
    mkdirSync(paths.plansDir, { recursive: true });
    const item = {
      id: 'future-plan', humanId: 'P-0900', projectId, dirPath, title: 'Future plan', description: '',
      status: 'ready', createdAt: 1, updatedAt: 1, futurePlanField: { keep: true },
    };
    const sequence = {
      id: 'future-sequence', projectId, dirPath, title: 'Future sequence', missionStatement: '', order: 0,
      createdAt: 1, updatedAt: 1, futureSequenceField: ['keep'],
    };
    writeFileSync(join(paths.plansDir, `${encodeURIComponent(dirPath)}@${item.id}.json`), JSON.stringify(item));
    writeFileSync(paths.planSequencesFile, JSON.stringify({ version: 1, sequences: [sequence] }));
    const manager = new PlanManager(projectStore, paths);

    expect(manager.delete(item.id)).toBe(true);
    expect(manager.deleteSequence(sequence.id)).toBe(true);

    const storedPlan = JSON.parse(readFileSync(join(paths.plansDir, `${encodeURIComponent(dirPath)}@${item.id}.json`), 'utf8'));
    const storedSequences = JSON.parse(readFileSync(paths.planSequencesFile, 'utf8')).sequences;
    expect(storedPlan.futurePlanField).toEqual({ keep: true });
    expect(storedPlan.archivedAt).toEqual(expect.any(Number));
    expect(storedSequences[0].futureSequenceField).toEqual(['keep']);
    expect(storedSequences[0].archivedAt).toEqual(expect.any(Number));
    expect(new PlanManager(projectStore, paths).getItem(item.id)).toMatchObject({ archivedAt: expect.any(Number) });
  });
});
