/**
 * Plan listing filters — filterPlanItems preset + HelmPlanService integration.
 * TDD: tests written first, implementation follows.
 *
 * Filter presets:
 *  - all:       every item, incl. done
 *  - active:    every non-done item (default)
 *  - startable: non-done items whose precursors are all done (or have none)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/session/persistence.js', () => ({
  savePlanFile: vi.fn(),
  deletePlanFile: vi.fn(),
  listPlanFiles: vi.fn(() => []),
  loadPlanFile: vi.fn(() => null),
  loadDependencies: vi.fn(() => []),
  saveDependencies: vi.fn(),
  cleanupOrphanDependencies: vi.fn(() => ({ removed: 0, deps: [] })),
  loadPlanSequences: vi.fn(() => []),
  savePlanSequences: vi.fn(),
}));

import { filterPlanItems } from '../src/types/plan.js';
import type { PlanItem, PlanDependency, PlanStatus } from '../src/types/plan.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { HelmPlanService } from '../src/mcp/services/helm-plan-service.js';
import { normalizeProjectPath } from '../src/session/project-identity.js';

function item(id: string, status: PlanStatus): PlanItem {
  return {
    id,
    dirPath: '/d',
    title: id,
    description: '',
    status,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('filterPlanItems', () => {
  const planning = item('a', 'planning');
  const coding = item('c', 'coding');
  const blocked = item('e', 'blocked');
  const done = item('f', 'done');

  describe("'startable'", () => {

    it('includes an item whose precursors are all done', () => {
      const deps: PlanDependency[] = [{ fromId: 'f', toId: 'a' }]; // done → planning
      const result = filterPlanItems([planning, done], deps, 'startable');
      expect(result.map(i => i.id)).toEqual(['a']);
    });

    it('excludes an item with an incomplete precursor', () => {
      const deps: PlanDependency[] = [{ fromId: 'c', toId: 'a' }]; // coding → planning
      const result = filterPlanItems([planning, coding], deps, 'startable');
      // 'a' is blocked by unfinished 'c'; 'c' itself has no precursors → startable.
      expect(result.map(i => i.id)).toEqual(['c']);
    });

    it('includes a blocked-state item once its precursors complete', () => {
      const deps: PlanDependency[] = [{ fromId: 'f', toId: 'e' }]; // done → blocked
      const result = filterPlanItems([blocked, done], deps, 'startable');
      expect(result.map(i => i.id)).toEqual(['e']);
    });
  });
});

describe('HelmPlanService plan listing filters', () => {
  let pm: PlanManager;
  let service: HelmPlanService;
  // Create plans under the same normalized key the service resolves to.
  const dir = normalizeProjectPath('/proj');

  beforeEach(() => {
    pm = new PlanManager();
    service = new HelmPlanService(pm, {} as never, {} as never);
  });

  it("listPlans with filter 'startable' returns the frontier only", () => {
    const first = pm.create(dir, 'First', 'desc');
    const second = pm.create(dir, 'Second', 'desc');
    const claimed = pm.create(dir, 'Claimed', 'desc');
    pm.addDependency(first.id, second.id); // second blocked by first
    pm.claimPlan(claimed.id, 'worker');

    const ids = service.listPlans(dir, 'startable').map(i => i.id);
    expect(ids).toContain(first.id);
    expect(ids).not.toContain(second.id);
    expect(ids).not.toContain(claimed.id);
  });

  it('plansSummary honours the filter and still resolves blockedBy humanIds', () => {
    const first = pm.create(dir, 'First', 'desc');
    const second = pm.create(dir, 'Second', 'desc');
    pm.addDependency(first.id, second.id);

    const summary = service.plansSummary(dir, 'all');
    const secondSummary = summary.find(s => s.id === second.id)!;
    expect(secondSummary.blockedBy).toContain(first.humanId ?? first.id);
  });

  it('plan_get returns every member and identifies the lead', () => {
    const claimed = pm.create(dir, 'Shared', 'desc');
    pm.claimPlan(claimed.id, 's-lead');
    pm.claimPlan(claimed.id, 's-member');

    const fullService = new HelmPlanService(pm, {} as never, { list: () => [] } as never);
    const plan = fullService.getPlan(claimed.id, id => ({ 's-lead': 'Leader', 's-member': 'Worker' }[id]));

    expect(plan?.sessionId).toBe('s-lead');
    expect(plan?.members).toEqual([
      { id: 's-lead', name: 'Leader', lead: true },
      { id: 's-member', name: 'Worker', lead: false },
    ]);
    expect(plan?.memberCount).toBe(2);
  });

  it('plansSummary keeps the claim but drops the name of a session that is gone', () => {
    const claimed = pm.create(dir, 'Claimed', 'desc');
    pm.claimPlan(claimed.id, 's-gone');

    const row = service.plansSummary(dir, 'active', () => undefined).find(s => s.id === claimed.id)!;
    expect(row.sessionId).toBe('s-gone');
    expect(row).not.toHaveProperty('sessionName');
  });

  it('updateWithType merges a task patch so a waitingOn update keeps the builder', () => {
    const item = pm.create(dir, 'build G', 'desc');
    pm.updateWithType(item.id, { task: { builderSessionId: 's-2', watchPlanId: 'P-0007' } });
    pm.updateWithType(item.id, { task: { waitingOn: 'tests', watchPlanId: '' } });
    expect(pm.getItem(item.id)!.task).toEqual({ builderSessionId: 's-2', waitingOn: 'tests' });
  });

  it('updateWithType clears the task block when given null', () => {
    const item = pm.create(dir, 'build G', 'desc');
    pm.updateWithType(item.id, { task: { waitingOn: 'x' } });
    pm.updateWithType(item.id, { task: null });
    expect(pm.getItem(item.id)).not.toHaveProperty('task');
  });
});
