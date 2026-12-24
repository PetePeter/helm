/** A worker asks its manager for a huddle: the request waits on the factory until it is answered or moot. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { MemoryManager } from '../../src/session/memory-manager.js';
import { PlanManager } from '../../src/session/plan-manager.js';
import { NotePool } from '../../src/session/plan-notes/note-pool.js';
import { makeFactoryHarness, spawnSm, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// A message is read back from the terminal before it counts as delivered; there is no terminal here.
beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
afterEach(() => { vi.unstubAllEnvs(); });

type Harness = ReturnType<typeof makeFactoryHarness>;
const ASK = { why: 'Three possible causes to check', workers: 2, questions: ['Does it also happen on Bluetooth?', 'Is the battery saver involved?'] };

function withMemory(h: Harness) {
  const membersOfPlan = (planId: string) => (h.planManager.getItem(planId)?.sessionClaims ?? []).map(claim => claim.sessionId);
  const memory = new MemoryManager({
    resolveSessionProject: id => h.sessions.get(id)?.projectId ?? null,
    resolveSessionPlan: id => h.planManager.claimedPlanFor(id)?.id ?? null,
    membersOfPlan,
  });
  h.service.setMemoryManager(memory, null as never);
  const call = (sessionId: string, tool: string, args: Record<string, unknown>) =>
    callMcpTool({ service: h.service } as McpToolDispatcherDeps, tool, args, { sessionId });
  const waiting = (factoryId: string) => h.service.factoryStatus({ factoryId }).factories[0]!.huddleRequests;
  return { memory, pool: new NotePool(memory, membersOfPlan, id => h.sessions.get(id)?.name), call, waiting };
}

/** FM, SM and a lead worker, without a repository: only joining needs one. */
async function floor() {
  const h = makeFactoryHarness();
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
  const sm = await spawnSm(h, fm.id, 'Checkout');
  const plan = h.planManager.create(h.workDir, 'Phone link drops', 'x');
  const addWorker = (id: string, extra: Record<string, unknown> = {}) => {
    h.sessionManager.addSession({
      id, name: `Name of ${id}`, cliType: 'claude-code', workingDir: h.workDir, factoryId: factory.id, factoryRoleId: 'worker',
      factoryBranch: `${plan.humanId}-link`, createdBySessionId: sm.sessionId, reportsTo: sm.sessionId, ...extra,
    });
    h.planManager.claimPlan(plan.id, id);
    h.planManager.setState(plan.id, 'coding');
    return id;
  };
  const worker = addWorker('w1');
  h.delivered.length = 0;
  return { h, factory, fm, sm, plan, worker, addWorker, ...withMemory(h) };
}

/** Requests are looked at again once the change that touched them has run to its end. */
const settled = () => new Promise(resolve => setImmediate(resolve));

describe('asking for a huddle', () => {
  it('reaches only the manager, starts nothing, and puts the questions in the plan\'s pool', async () => {
    const { h, factory, sm, plan, worker, call, waiting, pool } = await floor();
    const before = h.sessions.size;

    expect(await call(worker, 'factory_huddle_request', ASK)).toMatchObject({ ok: true, managerTold: true });

    expect(h.sessions.size).toBe(before);
    expect([...new Set(h.delivered.map(message => message.sessionId))]).toEqual([sm.sessionId]);
    const text = h.delivered.map(message => message.text).join('');
    for (const part of [plan.humanId!, ASK.why, ...ASK.questions, 'joinHuddle', 'factory_huddle_decline']) expect(text).toContain(part);
    const open = pool.poolOf(plan.id);
    for (const part of ['partNoteId', ...open.map(note => note.id)]) expect(text).toContain(part);
    expect(open.map(note => [note.kind, note.tldr, note.sessionId])).toEqual(ASK.questions.map(question => ['question', question, worker]));
    expect(waiting(factory.id)).toEqual([expect.objectContaining({
      planId: plan.id, plan: plan.humanId, sessionId: worker, askedBy: 'Name of w1', why: ASK.why, workers: 2, noteIds: open.map(note => note.id),
    })]);
  });

  it('stays on the factory when the manager cannot be told', async () => {
    const { h, factory, worker, call, waiting } = await floor();
    h.ptyManager.deliverText.mockRejectedValue(new Error('pipe closed'));
    expect(await call(worker, 'factory_huddle_request', ASK)).toMatchObject({ ok: true, managerTold: false });
    expect(waiting(factory.id)).toHaveLength(1);
  });

  it('refuses whoever is not the lead, a full huddle and a second request, and leaves no notes behind', async () => {
    const { h, sm, plan, worker, addWorker, call, pool } = await floor();
    const ask = (id: string, extra = {}) => call(id, 'factory_huddle_request', { ...ASK, ...extra });
    h.sessionManager.addSession({ id: 'outside', name: 'Outside', cliType: 'claude-code', workingDir: h.workDir });
    await expect(ask('outside')).rejects.toThrow(/factory worker/);
    await expect(ask(sm.sessionId)).rejects.toThrow(/factory worker/);
    await expect(ask(worker, { workers: 3 })).rejects.toThrow(/2 more/);
    await expect(ask(worker, { questions: ['fine', ' '] })).rejects.toThrow(/question/);
    const joined = addWorker('w2', { factoryBranch: `${plan.humanId}-link-h2`, factoryLeadBranch: `${plan.humanId}-link` });
    await expect(ask(joined)).rejects.toThrow(/lead/);
    await expect(ask(worker)).rejects.toThrow(/1 more/);
    expect(pool.poolOf(plan.id)).toEqual([]);

    await ask(worker, { workers: 1 });
    await expect(ask(worker, { workers: 1 })).rejects.toThrow(/already/);
    expect(pool.poolOf(plan.id)).toHaveLength(2);
  });

  it('is closed to peers and phones', () => {
    expect(HARD_DENY_TOOLS.has('factory_huddle_request') && HARD_DENY_TOOLS.has('factory_huddle_decline')).toBe(true);
  });
});

describe('how a request ends', () => {
  it('is declined by the worker\'s own manager, for one of the allowed reasons, and the worker hears why', async () => {
    const { h, factory, fm, plan, sm, worker, call, waiting, pool } = await floor();
    await call(worker, 'factory_huddle_request', ASK);
    h.delivered.length = 0;
    const answer = { planId: plan.humanId, because: 'same-files', detail: 'Both parts edit link.ts' };
    const other = await spawnSm(h, fm.id, 'Other');
    await expect(call(other.sessionId, 'factory_huddle_decline', answer)).rejects.toThrow(/manager/);
    await expect(call(worker, 'factory_huddle_decline', answer)).rejects.toThrow(/manager/);
    await expect(call(sm.sessionId, 'factory_huddle_decline', { ...answer, because: 'not needed' })).rejects.toThrow(/because must be one of/);
    expect(waiting(factory.id)).toHaveLength(1);
    h.delivered.length = 0;

    await call(sm.sessionId, 'factory_huddle_decline', answer);

    expect(waiting(factory.id)).toBeUndefined();
    expect(h.delivered[0]).toMatchObject({ sessionId: worker, text: expect.stringContaining('Both parts edit link.ts') });
    // Still worth answering, by the worker itself.
    expect(pool.poolOf(plan.id)).toHaveLength(2);
    await expect(call(sm.sessionId, 'factory_huddle_decline', answer)).rejects.toThrow(/no open huddle request/i);
  });

  it('survives a restart; one broken entry costs neither the factory nor the others', async () => {
    const { h, factory, worker, call } = await floor();
    await call(worker, 'factory_huddle_request', ASK);
    const [request] = h.factories.get(factory.id)!.huddleRequests!;
    const dir = mkdtempSync(join(tmpdir(), 'helm-huddle-'));
    try {
      const file = join(dir, 'factories.yaml');
      saveFactories([{ ...h.factories.get(factory.id)!, huddleRequests: [request!, { ...request!, workers: 'two' } as never] }], file);
      expect(loadFactories(file)[0]?.huddleRequests).toEqual([request]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each<[string, (h: Harness, planId: string, worker: string) => void]>([
    ['the plan is done', (h, planId) => { h.planManager.completeItem(planId, 'All done here'); }],
    ['the plan is deleted', (h, planId) => { h.planManager.delete(planId); }],
    ['the worker is gone', (h, _planId, worker) => { h.sessionManager.removeSession(worker, { force: true }); }],
    ['the worker left the plan', (h, planId, worker) => { h.planManager.releaseClaim(planId, worker); }],
  ])('ends when %s', async (_name, end) => {
    const { h, factory, plan, worker, call, waiting } = await floor();
    await call(worker, 'factory_huddle_request', ASK);
    h.planManager.update(plan.id, { title: 'Phone link drops after sleep' });
    await settled();
    expect(waiting(factory.id)).toHaveLength(1);
    end(h, plan.id, worker);
    await settled();
    expect(waiting(factory.id)).toBeUndefined();
  });

  it('follows its worker to another CLI', async () => {
    const { h, factory, plan, worker, call, waiting } = await floor();
    await call(worker, 'factory_huddle_request', ASK);
    // The order of session_switch_cli: the claim moves first, and the old session closes last.
    h.sessionManager.addSession({ ...h.sessions.get(worker)!, id: 'w1-codex' });
    h.planManager.releaseClaim(plan.id, worker);
    h.planManager.claimPlan(plan.id, 'w1-codex');
    h.factories.movePending(worker, 'w1-codex');
    h.sessionManager.removeSession(worker, { force: true });
    await settled();
    expect(waiting(factory.id)).toEqual([expect.objectContaining({ sessionId: 'w1-codex' })]);
  });

  it('waits while no slot is free, and ends once everyone asked for has joined', { timeout: 60_000 }, async () => {
    const { h, factory, plan, sm, worker } = await trunkTeam();
    const { call, waiting } = withMemory(h);
    h.factories.update(factory.id, { maxWorkers: 1 });
    await call(worker.sessionId, 'factory_huddle_request', ASK);
    const help = () => call(sm.sessionId, 'factory_spawn', { planId: plan.humanId, roleId: 'worker', cliTypeId: 'claude-code', joinHuddle: true });

    await expect(help()).rejects.toThrow(/1 of 1 workers/);
    expect(waiting(factory.id)).toMatchObject([{ workers: 2 }]);
    h.factories.update(factory.id, { maxWorkers: 2 });
    await help();
    await expect(help()).rejects.toThrow(/2 of 2 workers/);
    expect(waiting(factory.id)).toMatchObject([{ workers: 1, sessionId: worker.sessionId }]);
    h.factories.update(factory.id, { maxWorkers: 3 });
    await help();
    expect(waiting(factory.id)).toBeUndefined();
  });

  it('leaves who asked and why with the huddle for as long as it lasts', { timeout: 120_000 }, async () => {
    const { h, factory, plan, sm, worker } = await trunkTeam();
    const { call } = withMemory(h);
    h.factories.update(factory.id, { maxWorkers: 3 });
    const huddles = () => h.service.factoryStatus({ factoryId: factory.id }).factories[0]!.huddles;
    const join = async () => (await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code', joinHuddle: true })).sessionId;
    const lead = h.sessions.get(worker.sessionId)!.name;
    const running = { planId: plan.id, plan: plan.humanId, title: plan.title, lead };
    expect(huddles()).toBeUndefined();

    await call(worker.sessionId, 'factory_huddle_request', { ...ASK, workers: 1 });
    const helper = await join();
    expect(huddles()).toEqual([{ ...running, sessionIds: [worker.sessionId, helper], workers: 2, askedBy: lead, why: ASK.why }]);
    // Read back from disk, as after a restart.
    expect(new PlanManager(h.projectStore, h.paths).getItem(plan.id)?.huddle).toMatchObject({ askedBy: worker.sessionId, name: lead, why: ASK.why });

    h.planManager.releaseClaimsForSession(helper);
    expect(huddles()).toBeUndefined();
    // The manager starts the next one unasked: the old reason is not its reason.
    h.sessionManager.removeSession(helper, { force: true });
    const next = await join();
    expect(huddles()).toEqual([{ ...running, sessionIds: [worker.sessionId, next], workers: 2 }]);
  });

  it('puts the huddle on every worker\'s session row, and moves them all when it changes', { timeout: 120_000 }, async () => {
    const { h, factory, plan, sm, worker } = await trunkTeam();
    h.factories.update(factory.id, { maxWorkers: 3 });
    const feed = h.service.sessionChangeFeed;
    feed.attach(h.sessionManager);
    const join = async () => (await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code', joinHuddle: true })).sessionId;
    const huddleOn = (id: string) => h.service.listSessions().find(row => row.id === id)?.huddle;
    /** What a phone that was up to date until now gets, and who left. */
    const movedBy = async (act: () => unknown) => {
      const cursor = { epoch: feed.epoch, seq: feed.seq };
      await act();
      const { sessions, removed } = h.service.listSessionChanges(cursor);
      return { removed, rows: Object.fromEntries(sessions.map(row => [row.id, row.huddle?.sessionIds])) };
    };
    expect(huddleOn(worker.sessionId)).toBeUndefined();

    const second = await join();
    const record = { planId: plan.id, plan: plan.humanId, title: plan.title, sessionIds: [worker.sessionId, second] };
    expect(huddleOn(worker.sessionId)).toEqual(record);
    expect(huddleOn(second)).toEqual(record);
    expect(huddleOn(sm.sessionId)).toBeUndefined();

    let third = '';
    const joined = await movedBy(async () => { third = await join(); });
    const all = [worker.sessionId, second, third];
    expect(joined.rows).toMatchObject(Object.fromEntries(all.map(id => [id, all])));

    const renamed = await movedBy(() => h.planManager.update(plan.id, { title: 'Another title' }));
    expect(Object.keys(renamed.rows).sort()).toEqual([...all].sort());
    expect(huddleOn(third)?.title).toBe('Another title');

    const closed = await movedBy(() => h.sessionManager.removeSession(third, { force: true }));
    expect(closed.removed).toEqual([third]);
    expect(closed.rows).toEqual({ [worker.sessionId]: all.slice(0, 2), [second]: all.slice(0, 2) });

    // One worker is no huddle: its row loses the record, so the phone shows a normal card again.
    const over = await movedBy(() => h.sessionManager.removeSession(second, { force: true }));
    expect(over.rows).toEqual({ [worker.sessionId]: undefined });
  });
});
