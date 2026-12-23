import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { SuggestedPlanService } from '../src/session/suggested-plan-service.js';

describe('SuggestedPlanService', () => {
  let root: string;
  let plans: PlanManager;
  let service: SuggestedPlanService;
  let dirPath: string;

  beforeEach(() => {
    root = makeTempRoot('helm-suggested-plan-');
    dirPath = join(root, 'project');
    plans = new PlanManager(new ProjectStore(join(root, 'projects.json')));
    service = new SuggestedPlanService(plans);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const suggest = () => service.createSuggested({ dirPath, title: 'Build it', description: 'Do it.' });

  it('creates a suggestion without putting it on the startable frontier', () => {
    const plan = suggest();

    expect(plan.status).toBe('suggested');
    expect(plans.getStartableForDirectory(dirPath)).toEqual([]);
    expect(plans.claimPlan(plan.id, 'session-a')).toBe(false);
    expect(plans.applyItem(plan.id)).toBeNull();
    expect(plans.setState(plan.id, 'planning')).toBeNull();
  });

  it('accepts through planning and recomputes an unblocked plan to ready, once', () => {
    const plan = suggest();

    expect(service.accept(plan.id)).toEqual({ ok: true });
    expect(plans.getItem(plan.id)?.status).toBe('ready');
    expect(() => service.accept(plan.id)).toThrow(/not a suggested plan/i);
    expect(() => service.reject(plan.id)).toThrow(/not a suggested plan/i);
    expect(plans.getItem(plan.id)?.status).toBe('ready');
  });

  it('rejects by archiving the plan with a trimmed reason; retries change nothing', () => {
    const plan = suggest();

    expect(service.reject(plan.id, '  not now  ')).toEqual({ ok: true, deleted: true });
    const rejected = { ...plans.getItem(plan.id)! };
    expect(rejected).toMatchObject({
      status: 'suggested', archivedAt: expect.any(Number), rejectedAt: expect.any(Number), rejectionReason: 'not now',
    });
    expect(service.reject(plan.id, 'ignored retry')).toEqual({ ok: true, deleted: false });
    expect(plans.getItem(plan.id)).toEqual(rejected);
  });

  it('cannot accept an archived suggestion, but can still mark it rejected', () => {
    const plan = suggest();
    plans.delete(plan.id);

    expect(() => service.accept(plan.id)).toThrow(/archived/i);
    expect(plans.getItem(plan.id)?.status).toBe('suggested');
    expect(service.reject(plan.id, '  later  ')).toEqual({ ok: true, deleted: true });
    expect(plans.getItem(plan.id)).toMatchObject({ rejectedAt: expect.any(Number), rejectionReason: 'later' });
  });
});
