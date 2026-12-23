/**
 * Regression: plan statuses must survive a PlanManager restart.
 *
 * Real persistence (APPDATA is redirected to a temp dir by tests/pinia-setup.ts),
 * no persistence mocks — the bug was that loadFromDisk ran every saved status
 * through the legacy migration table, which knew nothing about the current
 * 'coding'/'review' names and silently downgraded them to 'planning' (then
 * recomputeStartable promoted them to 'ready'), losing worker claims with them.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { HelmPlanService } from '../src/mcp/services/helm-plan-service.js';
import { callMcpTool, type McpToolDispatcherDeps } from '../src/mcp/tools/dispatcher.js';
import { unusedPlanAttachmentManager } from './helpers/plan-attachment-manager.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';

describe('PlanManager status persistence round trip', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const newPaths = () => {
    const root = mkdtempSync(join(tmpdir(), 'helm-plan-status-'));
    roots.push(root);
    return getProfilePersistencePaths(root);
  };
  const manager = (paths: ReturnType<typeof newPaths>) => new PlanManager(new ProjectStore(paths.projectsFile), paths);

  it('preserves coding/review statuses and the session claim across a reload', () => {
    const dir = '/tmp/plan-status-roundtrip';
    const paths = newPaths();
    const pm = manager(paths);
    const coding = pm.create(dir, 'Coding item', '');
    const review = pm.create(dir, 'Review item', '');

    expect(pm.setState(coding.id, 'coding')).not.toBeNull();
    expect(pm.setState(review.id, 'review')).not.toBeNull();
    pm.claimPlan(coding.id, 'worker-A');

    const reloaded = manager(paths);

    expect(reloaded.getItem(coding.id)?.status).toBe('coding');
    expect(reloaded.getItem(review.id)?.status).toBe('review');
    expect(reloaded.claimedPlanFor('worker-A')?.id).toBe(coding.id);
  });

  it('upgrades a legacy lead beside new members and keeps the lead and unknown fields on disk', () => {
    const paths = newPaths();
    const initial = manager(paths);
    const plan = initial.create('/tmp/plan-legacy-members', 'Shared plan', '');
    initial.setState(plan.id, 'coding');
    const file = join(paths.plansDir, readdirSync(paths.plansDir).find(name => name.includes(plan.id))!);
    const legacy = { ...JSON.parse(readFileSync(file, 'utf8')), sessionId: 'old-lead', extension: { keep: true } };
    delete legacy.sessionClaims;
    writeFileSync(file, JSON.stringify(legacy));

    const reloaded = manager(paths);
    expect(reloaded.getItem(plan.id)?.sessionClaims).toEqual([
      { sessionId: 'old-lead', claimedAt: legacy.updatedAt },
    ]);
    reloaded.claimPlan(plan.id, 'new-member');
    const final = manager(paths).getItem(plan.id)!;

    expect(final.sessionId).toBe('old-lead');
    expect(final.sessionClaims).toEqual([
      { sessionId: 'old-lead', claimedAt: legacy.updatedAt },
      expect.objectContaining({ sessionId: 'new-member' }),
    ]);
    expect(final.extension).toEqual({ keep: true });
  });

  it('preserves blocked stateInfo across a reload', () => {
    const dir = '/tmp/plan-status-roundtrip-blocked';
    const paths = newPaths();
    const pm = manager(paths);
    const item = pm.create(dir, 'Blocked item', '');
    pm.setState(item.id, 'blocked', 'Waiting on API key');

    const reloaded = manager(paths);
    const loaded = reloaded.getItem(item.id);
    expect(loaded?.status).toBe('blocked');
    expect(loaded?.stateInfo).toBe('Waiting on API key');
  });

  it.each(['idea-1', '', 7, null, { nested: true }])('keeps an old suggestion and drops only its idea link (%j)', (link) => {
    const dir = `/tmp/plan-status-suggested-${randomUUID()}`;
    const paths = newPaths();
    const suggested = manager(paths).createSuggested(dir, 'Suggested item', 'Awaiting triage');
    const file = join(paths.plansDir, readdirSync(paths.plansDir).find(name => name.includes(suggested.id))!);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), sourceIdeaId: link, extension: { keep: true } }));

    const reloaded = manager(paths);
    expect(reloaded.getItem(suggested.id)).toMatchObject({ status: 'suggested', description: 'Awaiting triage' });
    expect(reloaded.getStartableForDirectory(dir)).toEqual([]);

    reloaded.updateWithType(suggested.id, { title: 'Edited' });
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(stored).toMatchObject({ title: 'Edited', extension: { keep: true } });
    expect(stored).not.toHaveProperty('sourceIdeaId');
  });

  const retired = { autoImplement: true, completionRecap: true };

  it('accepts old phone plan writes while ignoring both retired switches', async () => {
    const pm = manager(newPaths());
    const dirPath = '/tmp/old-phone';
    const config = { getWorkingDirectories: () => [{ path: dirPath }] };
    const service = new HelmPlanService(pm, config as never, unusedPlanAttachmentManager());
    const deps = { service } as unknown as McpToolDispatcherDeps;
    const { id } = await callMcpTool(deps, 'plan_create', {
      dirPath, title: 'Phone', description: 'Details', size: 'S', ...retired,
    }, {}) as { id: string };
    expect(pm.getItem(id)).toMatchObject({ title: 'Phone', size: 'S' });
    for (const key of Object.keys(retired)) expect(pm.getItem(id)).not.toHaveProperty(key);
    await callMcpTool(deps, 'plan_update', { uuid: id, title: 'Edited', ...retired }, {});
    expect(pm.getItem(id)).toMatchObject({ title: 'Edited', size: 'S' });
    for (const key of Object.keys(retired)) expect(pm.getItem(id)).not.toHaveProperty(key);
  });

  it('drops only retired plan switches on the next save and preserves unknown data', () => {
    const paths = newPaths();
    const item = manager(paths).create('/tmp/old-plan', 'Old plan', 'Details');
    const file = join(paths.plansDir, readdirSync(paths.plansDir).find(name => name.includes(item.id))!);
    const read = () => JSON.parse(readFileSync(file, 'utf8'));
    const legacy = { ...read(), ...retired, extension: { future: 42 } };
    writeFileSync(file, JSON.stringify(legacy));
    const pm = manager(paths);
    expect(pm.getItem(item.id)).toMatchObject({ title: 'Old plan', extension: legacy.extension });
    expect(pm.getItem(item.id)).not.toHaveProperty('autoImplement');
    expect(pm.getItem(item.id)).not.toHaveProperty('completionRecap');
    pm.update(item.id, { title: 'Edited' });
    expect(read()).toMatchObject({ title: 'Edited', extension: legacy.extension });
    expect(read()).not.toHaveProperty('autoImplement');
    expect(read()).not.toHaveProperty('completionRecap');
  });

  it('still migrates legacy statuses on load', () => {
    const dir = '/tmp/plan-status-legacy';
    const paths = newPaths();
    const pm = manager(paths);
    const item = pm.create(dir, 'Legacy item', '');
    // Simulate a file written by an older build.
    const imported = pm.importItem({
      ...item,
      id: '11111111-2222-3333-4444-555555555555',
      title: 'Legacy doing',
      status: 'doing' as never,
    });
    expect(imported?.status).toBe('coding');

    const question = pm.importItem({
      ...item,
      id: '11111111-2222-3333-4444-555555555556',
      title: 'Legacy question',
      status: 'question' as never,
      stateInfo: undefined,
    });
    expect(question?.status).toBe('blocked');
    expect(question?.stateInfo).toBe('Question pending');
  });
});
