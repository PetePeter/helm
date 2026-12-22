import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanManager } from '../src/session/plan-manager.js';
import { ContextManager } from '../src/session/context-manager.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { clearCompletedPlans, clearEmptySequences, clearUnreferencedContexts, getPlanCleanupCounts } from '../src/session/plan-cleanup.js';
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
const projectStore = {
  resolveForPath: () => ({ id: projectId }),
  findByPath: () => ({ id: projectId }),
  getById: () => ({ canonicalPath: dirPath }),
  save: () => {},
} as any;

function setup() {
  const paths = getProfilePersistencePaths(mkdtempSync(join(tmpdir(), 'p2600-')));
  mkdirSync(paths.plansDir, { recursive: true });
  const planManager = new PlanManager(projectStore, paths);
  const contextManager = new ContextManager(planManager, paths);
  const reload = () => {
    const pm = new PlanManager(projectStore, paths);
    return { planManager: pm, contextManager: new ContextManager(pm, paths) };
  };
  return { planManager, contextManager, reload };
}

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

    expect(clearCompletedPlans(planManager, undefined, dirPath)).toBe(1);

    expect(planManager.getForDirectory(dirPath).map(i => i.id)).toEqual([open.id]);
    expect(planManager.exportDirectory(dirPath)!.items.map(i => i.id)).toEqual([open.id]);
    expect(planManager.getItem(done.id)?.archivedAt).toEqual(expect.any(Number));
    const byRef = planManager.resolveItemRef(done.humanId!);
    expect(byRef.status === 'found' && byRef.item.id).toBe(done.id);
    expect(getPlanCleanupCounts(planManager, undefined, dirPath).donePlans).toBe(0);

    const after = reload().planManager;
    expect(after.getItem(done.id)?.archivedAt).toEqual(expect.any(Number));
    expect(after.getForDirectory(dirPath).map(i => i.id)).toEqual([open.id]);
  });

  it('preserves the completion time, notes and bindings across retries and reload until the last follow-up finishes', () => {
    const { planManager: pm, contextManager, reload } = setup();
    const source = pm.create(dirPath, 'Source', '');
    const first = pm.create(dirPath, 'First', '');
    const last = pm.create(dirPath, 'Last', '');
    for (const follow of [first, last]) pm.addDependency(source.id, follow.id);
    const context = contextManager.create(projectId, { title: 'Keep' });
    contextManager.bind(context.id, 'plan', source.id);
    for (const plan of [source, first]) {
      pm.setState(plan.id, 'coding');
      pm.completeItem(plan.id, 'Initial notes');
    }
    const completedAt = source.stateUpdatedAt;
    for (let i = 0; i < 2; i++) pm.appendCompletionNotes(source.id, 'Merge line', 'A\n\nB');
    expect(clearCompletedPlans(pm, contextManager, dirPath)).toBe(1);
    expect(contextManager.getBindingsForContext(context.id)).toHaveLength(1);
    const after = reload();
    expect(after.planManager.getHandovers(last.id)).toMatchObject({
      handovers: [{ completedAt, notes: 'Initial notes\n\nMerge line\n\nA\n\nB' }],
    });
    after.planManager.setState(last.id, 'coding');
    after.planManager.completeItem(last.id, 'Last finished');
    expect(clearCompletedPlans(after.planManager, after.contextManager, dirPath)).toBe(2);
    expect(after.contextManager.getBindingsForContext(context.id)).toHaveLength(0);
  });

  it('never reuses an archived P-number, even after reload', () => {
    const { planManager, reload } = setup();
    const done = donePlan(planManager, 'Done');
    clearCompletedPlans(planManager, undefined, dirPath);
    const fresh = reload().planManager.create(dirPath, 'Next', '');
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

    clearCompletedPlans(planManager, undefined, dirPath);

    expect(middle.archivedAt).toBeUndefined();
    expect(planManager.exportDirectory(dirPath)!.dependencies).toHaveLength(2);
    planManager.delete(middle.id);
    expect(planManager.getStartableForDirectory(dirPath).map(i => i.id)).toEqual([parent.id]);
    expect(planManager.exportDirectory(dirPath)!.dependencies).toEqual([{ fromId: parent.id, toId: child.id }]);
  });

  it('Clear empty sequences archives them; archived plans no longer keep a sequence alive', () => {
    const { planManager, contextManager, reload } = setup();
    const lane = planManager.createSequence(dirPath, 'Lane');
    const done = donePlan(planManager, 'Done');
    planManager.assignSequence(done.id, lane.id);
    clearCompletedPlans(planManager, contextManager, dirPath);

    expect(clearEmptySequences(planManager, contextManager, dirPath)).toBe(1);

    expect(planManager.getSequencesForDirectory(dirPath)).toEqual([]);
    expect(planManager.getSequence(lane.id)?.archivedAt).toEqual(expect.any(Number));
    expect(planManager.assignSequence(planManager.create(dirPath, 'New', '').id, lane.id)).toBeNull();
    expect(reload().planManager.getSequence(lane.id)?.archivedAt).toEqual(expect.any(Number));
  });

  it('Clear unreferenced contexts archives them: hidden from the project list, still gettable, survives reload', () => {
    const { planManager, contextManager, reload } = setup();
    const lane = planManager.createSequence(dirPath, 'Lane');
    const loose = contextManager.create(projectId, { title: 'Loose' });
    const onLane = contextManager.create(projectId, { title: 'On lane' });
    contextManager.bind(onLane.id, 'sequence', lane.id);
    clearEmptySequences(planManager, contextManager, dirPath);

    expect(clearUnreferencedContexts(planManager, contextManager, dirPath)).toBe(2);

    expect(contextManager.listForProject(projectId)).toEqual([]);
    expect(contextManager.get(loose.id)?.archivedAt).toEqual(expect.any(Number));
    expect(contextManager.bind(loose.id, 'sequence', planManager.createSequence(dirPath, 'L2').id)).toBe(false);
    expect(reload().contextManager.get(onLane.id)?.archivedAt).toEqual(expect.any(Number));
  });

  it('logs each archive batch with its count and ids', () => {
    const { planManager, contextManager } = setup();
    const done = donePlan(planManager, 'Done');
    const lane = planManager.createSequence(dirPath, 'Lane');
    const loose = contextManager.create(projectId, { title: 'Loose' });
    clearCompletedPlans(planManager, contextManager, dirPath);
    clearEmptySequences(planManager, contextManager, dirPath);
    clearUnreferencedContexts(planManager, contextManager, dirPath);

    const lines = vi.mocked(logger.info).mock.calls.map(c => String(c[0])).filter(l => l.includes('Archived'));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(`1 completed plan(s)`);
    expect(lines[0]).toContain(done.humanId!);
    expect(lines[1]).toContain(`1 empty sequence(s)`);
    expect(lines[1]).toContain(lane.id);
    expect(lines[2]).toContain(`1 unreferenced context(s)`);
    expect(lines[2]).toContain(loose.id);
  });
});
