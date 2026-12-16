/** factory_status, factory_ask / factory_settle and the factory IPC surface contract. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { SETTLED_ASKS_KEPT } from '../../src/session/factory-manager.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeFactoryHarness, team } from './factory-harness.js';
import { deliverPromptSequenceToSession } from '../../src/session/sequence-delivery.js';
import type { ChatBroker } from '../../src/session/chat/chat-broker.js';
import type { FactoryStatus } from '../../src/types/factory.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 60_000 });

const callAs = (h: ReturnType<typeof makeFactoryHarness>) => {
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  return (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
};

describe('factory_status', () => {
  it('nests factory -> manager -> sequence managers -> workers, with the agreed fields', async () => {
    const { h, factory, fm, sm, worker, plan } = await team();
    h.sessions.set('attached', { id: 'attached', name: 'Me', cliType: 'claude-code', factoryId: factory.id });
    const status = await callAs(h)('factory_status', {}) as FactoryStatus;

    expect(status.factories).toHaveLength(1);
    const node = status.factories[0];
    expect(node).toMatchObject({
      id: factory.id, projectId: h.project.id, name: 'Alpha', targetBranch: 'main', maxWorkers: 3, pushToRemote: false,
      workerCount: 1, intakeCount: 0,
    });
    expect(node.asks).toEqual([]);
    expect(node.paused).toBe(false);
    expect(node.members.map(m => [m.roleId, m.sessionId])).toEqual([['factory-manager', fm.id], ['adhoc', 'attached']]);
    const fmNode = node.members[0];
    expect(fmNode).toMatchObject({ name: 'Alpha', branch: 'main' });
    expect(fmNode.children).toHaveLength(1);
    expect(fmNode.children[0]).toMatchObject({ sessionId: sm.sessionId, roleId: 'sequence-manager', branch: 'S-checkout' });
    expect(fmNode.children[0].children).toEqual([
      { sessionId: worker.sessionId, name: expect.any(String), roleId: 'worker', planId: plan.id, branch: worker.worktree!.branch, children: [] },
    ]);
  });

  it('counts startable plans and filters by project or factory', async () => {
    const { h, factory } = await team();
    h.planManager.create(h.workDir, 'Another', 'x');
    const call = callAs(h);
    expect((await call('factory_status', {}) as FactoryStatus).factories[0].readyCount).toBeGreaterThanOrEqual(1);
    expect((await call('factory_status', { projectId: 'nope' }) as FactoryStatus).factories).toEqual([]);
    expect((await call('factory_status', { factoryId: factory.id }) as FactoryStatus).factories).toHaveLength(1);
  });

  it('lists intake: startable plans no sequence, session or task owns, oldest first; the count is the list', async () => {
    const { h } = await team();
    const pm = h.planManager;
    const first = pm.create(h.workDir, 'First', 'x');
    const second = pm.create(h.workDir, 'Second', 'x');
    const sequenced = pm.create(h.workDir, 'Sequenced', 'x');
    pm.assignSequence(sequenced.id, pm.createSequence(h.workDir, 'S-perf').id);
    const claimed = pm.create(h.workDir, 'Claimed', 'x');
    pm.claimPlan(claimed.id, 'someone');
    const task = pm.create(h.workDir, 'Operator task', 'x');
    pm.update(task.id, { task: { watchPlanId: first.id } });
    const waiting = pm.create(h.workDir, 'Waits on first', 'x');
    pm.addDependency(first.id, waiting.id);
    const blocked = pm.create(h.workDir, 'Blocked', 'x');
    pm.setState(blocked.id, 'blocked', 'why');

    const node = (await callAs(h)('factory_status', {}) as FactoryStatus).factories[0];
    expect(node.intake.map(i => i.title)).toEqual(['First', 'Second']);
    expect(node.intake[0]).toEqual({ planId: first.humanId, title: 'First', dirPath: first.dirPath, queuedAt: expect.any(Number) });
    expect(node.intakeCount).toBe(2);
  });

  it('drops a plan from intake once the factory manager assigns it to a sequence (sequence_assign)', async () => {
    const { h } = await team();
    const plan = h.planManager.create(h.workDir, 'Allocate me', 'x');
    const sequence = h.planManager.createSequence(h.workDir, 'S-tabs');
    const call = callAs(h);
    expect((await call('factory_status', {}) as FactoryStatus).factories[0].intakeCount).toBe(1);

    await call('sequence_assign', { planId: plan.id, sequenceId: sequence.id });

    const node = (await call('factory_status', {}) as FactoryStatus).factories[0];
    expect(node.intake).toEqual([]);
    expect(node.intakeCount).toBe(0);
  });

  it('keeps a member whose spawner is gone in the tree as a root rather than dropping it', async () => {
    const { h, fm, sm } = await team();
    h.sessions.delete(fm.id);
    const roots = (await callAs(h)('factory_status', {}) as FactoryStatus).factories[0].members;
    expect(roots.map(r => r.sessionId)).toEqual([sm.sessionId]);
  });
});

describe('factory_ask / factory_settle', () => {
  function withChat(h: ReturnType<typeof makeFactoryHarness>) {
    const posted: Array<{ sessionId: string; text: string }> = [];
    h.service.setChatBroker({ send: async (m: { sessionId: string; text: string }) => { posted.push(m); return [{ provider: 'desktop', sent: true }]; } } as unknown as ChatBroker);
    return posted;
  }

  it('records the question, surfaces the caller and posts it into the caller\'s Helm chat', async () => {
    const { h, factory, fm } = await team();
    const posted = withChat(h);
    const result = await callAs(h)('factory_ask', { question: 'Ship on Friday?', why: 'The release is blocked.', options: ['Yes', 'No'] }, fm.id);

    expect(result).toMatchObject({ ok: true, chatSent: true });
    expect(h.sessions.get(fm.id)?.surfaced).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0].sessionId).toBe(fm.id);
    expect(posted[0].text).toContain('Ship on Friday?');
    expect(posted[0].text).toContain('1. Yes');
    const node = (await callAs(h)('factory_status', {}) as FactoryStatus).factories[0];
    expect(node.asks).toEqual([expect.objectContaining({ sessionId: fm.id, roleId: 'factory-manager', question: 'Ship on Friday?', at: expect.any(Number) })]);
    expect(h.factories.get(factory.id)?.asks?.[0].question).toBe('Ship on Friday?');
  });

  it('keeps one open ask per manager: two managers ask side by side, asking again replaces your own', async () => {
    const { h, factory, fm, sm } = await team();
    withChat(h);
    const call = callAs(h);
    await call('factory_ask', { question: 'Which API?', why: 'Two exist.' }, sm.sessionId);
    await call('factory_ask', { question: 'Ship?', why: 'x' }, fm.id);
    await call('factory_ask', { question: 'Which API, again?', why: 'Still unsure.' }, sm.sessionId);
    expect(h.factories.get(factory.id)?.asks?.map(ask => [ask.sessionId, ask.question])).toEqual([[fm.id, 'Ship?'], [sm.sessionId, 'Which API, again?']]);

    await call('factory_settle', { answer: ' REST ' }, sm.sessionId);
    const node = ((await call('factory_status', {})) as FactoryStatus).factories[0];
    expect(node.asks.map(ask => ask.sessionId)).toEqual([fm.id]);
    expect(node.settledAsks).toEqual([expect.objectContaining({ sessionId: sm.sessionId, question: 'Which API, again?', answer: 'REST', settledAt: expect.any(Number) })]);
  });

  it('keeps only the last few settled asks', async () => {
    const { h, factory, fm } = await team();
    for (let i = 0; i < SETTLED_ASKS_KEPT + 3; i++) {
      h.factories.setPending(factory.id, { sessionId: fm.id, roleId: 'factory-manager', question: `q${i}`, at: i });
      h.factories.clearPending(factory.id, fm.id);
    }
    const settled = h.factories.get(factory.id)?.settledAsks ?? [];
    expect(settled).toHaveLength(SETTLED_ASKS_KEPT);
    expect(settled.at(-1)?.question).toBe(`q${SETTLED_ASKS_KEPT + 2}`);
    expect(settled[0].answer).toBeUndefined();
  });

  it('reports a missing chat surface instead of failing, and the state still holds', async () => {
    const { h, fm } = await team();
    const result = await callAs(h)('factory_ask', { question: 'Q?', why: 'W' }, fm.id) as { chatSent: boolean; chatReason?: string };
    expect(result.chatSent).toBe(false);
    expect(result.chatReason).toBeTruthy();
    expect(h.sessions.get(fm.id)?.surfaced).toBe(true);
  });

  it('is for managers only', async () => {
    const { h, worker } = await team();
    const call = callAs(h);
    await expect(call('factory_ask', { question: 'Q?', why: 'W' }, worker.sessionId)).rejects.toThrow(/factory manager or sequence manager/);
    await expect(call('factory_settle', {}, worker.sessionId)).rejects.toThrow(/factory manager or sequence manager/);
    await expect(call('factory_ask', { question: 'Q?', why: 'W' })).rejects.toThrow();
    for (const tool of ['factory_ask', 'factory_settle']) expect(HARD_DENY_TOOLS.has(tool)).toBe(true);
  });

  it('settles only when the manager says so: the answer does not, and the chat is left alone', async () => {
    const { h, fm } = await team();
    const posted = withChat(h);
    const call = callAs(h);
    await call('factory_ask', { question: 'Q?', why: 'W' }, fm.id);

    // The user answers: an ordinary message to the manager from the desktop. Nothing settles.
    h.service.assertMayDeliver(undefined, fm.id);
    expect(h.sessions.get(fm.id)?.surfaced).toBe(true);
    expect(((await call('factory_status', {})) as FactoryStatus).factories[0].asks).toHaveLength(1);

    expect(await call('factory_settle', {}, fm.id)).toMatchObject({ ok: true, settled: true });
    expect(h.sessions.get(fm.id)?.surfaced).toBe(false);
    expect(((await call('factory_status', {})) as FactoryStatus).factories[0].asks).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(await call('factory_settle', {}, fm.id)).toMatchObject({ settled: false });
  });

  // U4: the user answered in the manager's own terminal (or chat), the manager acted on it and never called
  // factory_settle — the floor kept showing a stale question. A human-sent prompt now settles it.
  it('settles when a human prompt reaches the asker after the ask, noting it was answered outside factory_ask', async () => {
    const { h, factory, fm } = await team();
    withChat(h);
    await callAs(h)('factory_ask', { question: 'Ship?', why: 'W' }, fm.id);
    const askedAt = h.factories.get(factory.id)!.asks![0].at;

    h.sessionManager.updateSession(fm.id, { lastUserPromptAt: askedAt + 1, lastUserPromptSource: 'terminal' });

    expect(h.factories.get(factory.id)?.asks ?? []).toEqual([]);
    expect(h.factories.get(factory.id)?.settledAsks).toEqual([expect.objectContaining({ sessionId: fm.id, question: 'Ship?', answer: 'answered outside factory_ask' })]);
    expect(h.sessions.get(fm.id)?.surfaced).toBe(false);
  });

  it('does not settle on a human prompt from before the ask (a stale stamp, e.g. restored after restart)', async () => {
    const { h, factory, fm } = await team();
    withChat(h);
    await callAs(h)('factory_ask', { question: 'Ship?', why: 'W' }, fm.id);
    const askedAt = h.factories.get(factory.id)!.asks![0].at;
    h.sessionManager.updateSession(fm.id, { lastUserPromptAt: askedAt - 1, lastUserPromptSource: 'chat' });
    expect(h.factories.get(factory.id)?.asks).toHaveLength(1);
  });

  it('does not settle on a prompt Helm delivers itself: a scheduler prompt or another session\'s message', async () => {
    const { h, factory, fm, sm } = await team();
    withChat(h);
    await callAs(h)('factory_ask', { question: 'Ship?', why: 'W' }, fm.id);

    // The scheduler's own delivery path (ScheduledTaskManager.deliverScheduledPrompt).
    await deliverPromptSequenceToSession({
      sessionId: fm.id, text: 'Scheduled: check the floor', deliveryContext: 'background',
      ptyManager: h.ptyManager as never, sessionManager: h.sessionManager as never, configLoader: h.configLoader as never,
    });
    // An inter-LLM envelope from the SM.
    await callAs(h)('session_send_text', { sessionId: fm.id, text: 'Worker done' }, sm.sessionId);

    expect(h.factories.get(factory.id)?.asks).toHaveLength(1);
    expect(h.sessions.get(fm.id)?.surfaced).toBe(true);
  });
});

describe('persistence', () => {
  it('writes surfaced only when true, and keeps the pending question across a reload', async () => {
    const base = { id: 's', name: 'S', cliType: 'c', processId: 1 };
    expect(serializeSession({ ...base, surfaced: true })).toMatchObject({ surfaced: true });
    expect(serializeSession({ ...base, surfaced: false })).not.toHaveProperty('surfaced');

    const { h, factory, fm } = await team();
    h.service.setChatBroker({ send: async () => [{ provider: 'x', sent: true }] } as unknown as ChatBroker);
    await callAs(h)('factory_ask', { question: 'Q?', why: 'W' }, fm.id);
    const file = `${h.workDir}.factories.yaml`;
    saveFactories(h.factories.list(), file);
    expect(loadFactories(file).find(f => f.id === factory.id)?.asks?.[0].question).toBe('Q?');
  });

  it('drops a malformed ask entry but keeps the factory and the good entries', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'helm-factory-badask-')), 'factories.yaml');
    writeFileSync(file, [
      'factories:',
      '  - id: f1', '    projectId: p', '    name: Old', '    targetBranch: main', '    maxWorkers: 2', '    pushToRemote: false',
      '    settledAsks:',
      '      - { sessionId: s1, roleId: factory-manager, question: Good?, at: 1, settledAt: 2, answer: yes }',
      '      - { sessionId: s2, question: no role or settledAt }',
    ].join('\n'));
    const [loaded] = loadFactories(file);
    expect(loaded?.id).toBe('f1');
    expect(loaded.settledAsks).toEqual([{ sessionId: 's1', roleId: 'factory-manager', question: 'Good?', at: 1, settledAt: 2, answer: 'yes' }]);
    expect(loaded).not.toHaveProperty('asks');
    rmSync(dirname(file), { recursive: true, force: true });
  });

  it('migrates the legacy single pending question into the asks list', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'helm-factory-legacy-')), 'factories.yaml');
    writeFileSync(file, [
      'factories:',
      '  - id: f1', '    projectId: p', '    name: Old', '    targetBranch: main', '    maxWorkers: 2', '    pushToRemote: false',
      '    pending:', '      sessionId: s1', '      roleId: factory-manager', '      question: Ship?', '      at: 5',
    ].join('\n'));
    const [loaded] = loadFactories(file);
    expect(loaded.asks).toEqual([{ sessionId: 's1', roleId: 'factory-manager', question: 'Ship?', at: 5 }]);
    expect(loaded).not.toHaveProperty('pending');
    rmSync(dirname(file), { recursive: true, force: true });
  });
});
