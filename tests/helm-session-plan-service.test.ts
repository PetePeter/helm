import { afterEach, describe, expect, it } from 'vitest';
import { PlanManager } from '../src/session/plan-manager.js';
import { SessionManager } from '../src/session/manager.js';
import { HelmSessionPlanService } from '../src/mcp/services/helm-session-plan-service.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveSessions } from '../src/session/session-persistence.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function addSession(manager: SessionManager, id: string, name = id): void {
  manager.addSession({ id, name, cliType: 'test', processId: 10, workingDir: '/repo' });
}

describe('HelmSessionPlanService shared claims', () => {
  it('lets a second session join, returns names and preserves the first lead', () => {
    const sessions = new SessionManager();
    addSession(sessions, 'lead', 'Leader');
    addSession(sessions, 'member', 'Worker');
    const plans = new PlanManager();
    const service = new HelmSessionPlanService(sessions, plans, {} as never);
    const plan = plans.create('/repo', 'Shared task', '');

    const first = service.claimPlan('lead', plan.id);
    const second = service.claimPlan('member', plan.id);

    expect(first.members).toEqual([{ id: 'lead', name: 'Leader', lead: true }]);
    expect(second).toMatchObject({
      memberCount: 2,
      members: [
        { id: 'lead', name: 'Leader', lead: true },
        { id: 'member', name: 'Worker', lead: false },
      ],
    });
    expect(sessions.getSession('lead')?.currentPlanId).toBe(plan.id);
    expect(sessions.getSession('member')?.currentPlanId).toBe(plan.id);
  });

  it('replaces a transfer source and restores it on rollback without losing a concurrent join', () => {
    const sessions = new SessionManager();
    addSession(sessions, 'source', 'Source');
    addSession(sessions, 'other', 'Other');
    addSession(sessions, 'successor', 'Successor');
    const plans = new PlanManager();
    const service = new HelmSessionPlanService(sessions, plans, {} as never);
    const plan = plans.create('/repo', 'Shared task', '');
    plans.setState(plan.id, 'coding');
    plans.claimPlan(plan.id, 'other');
    plans.claimPlan(plan.id, 'source');
    sessions.updateSession('source', { currentPlanId: plan.id });

    const transfer = service.transferClaim('source', 'successor');
    plans.releaseClaim(plan.id, 'other');
    plans.claimPlan(plan.id, 'joined-during-handoff');
    transfer?.rollback();

    expect(plan.sessionClaims?.map(claim => claim.sessionId)).toEqual([
      'source', 'joined-during-handoff',
    ]);
    expect(sessions.getSession('source')?.currentPlanId).toBe(plan.id);
  });

  it('removes stale saved members on claim only after a complete session restore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-plan-claim-restore-'));
    tempDirs.push(dir);
    const sessionsFile = join(dir, 'sessions.yaml');
    const sessions = new SessionManager({ userProfileId: 'A', sessionsFile });
    saveSessions([{
      id: 'live', name: 'Live', userProfileId: 'A', cliType: 'test', processId: 10, workingDir: '/repo',
    }], sessionsFile);
    sessions.restoreSessions();
    const plans = new PlanManager();
    const service = new HelmSessionPlanService(sessions, plans, {} as never);
    const plan = plans.create('/repo', 'Shared task', '');
    plans.setState(plan.id, 'coding');
    plan.sessionId = 'missing';
    plan.sessionClaims = [{ sessionId: 'missing', claimedAt: 1 }];

    const result = service.claimPlan('live', plan.id);

    expect(result.members).toEqual([{ id: 'live', name: 'Live', lead: true }]);
    expect(plan.sessionClaims?.map(claim => claim.sessionId)).toEqual(['live']);
  });

  it('lets a first-start session join without pruning saved members before restore', () => {
    const sessions = new SessionManager();
    addSession(sessions, 'live', 'Live');
    const plans = new PlanManager();
    const service = new HelmSessionPlanService(sessions, plans, {} as never);
    const plan = plans.create('/repo', 'Shared task', '');
    plans.setState(plan.id, 'coding');
    plan.sessionId = 'missing';
    plan.sessionClaims = [{ sessionId: 'missing', claimedAt: 1 }];

    const result = service.claimPlan('live', plan.id);

    expect(result).toMatchObject({
      memberCount: 2,
      members: [
        { id: 'missing', lead: true },
        { id: 'live', name: 'Live', lead: false },
      ],
    });
  });
});
