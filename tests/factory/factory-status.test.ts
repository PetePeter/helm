/** factory_status, factory_ask / factory_settle and the factory IPC surface contract. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { makeFactoryHarness, team } from './factory-harness.js';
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
    expect(node.pending).toBeUndefined();
    expect(node.members.map(m => [m.roleId, m.sessionId])).toEqual([['factory-manager', fm.id], ['adhoc', 'attached']]);
    const fmNode = node.members[0];
    expect(fmNode).toMatchObject({ name: 'FM', branch: 'main' });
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
    expect(node.pending).toMatchObject({ sessionId: fm.id, roleId: 'factory-manager', question: 'Ship on Friday?', at: expect.any(Number) });
    expect(h.factories.get(factory.id)?.pending?.question).toBe('Ship on Friday?');
  });

  it('works for a sequence manager, and one open question blocks another session\'s', async () => {
    const { h, fm, sm } = await team();
    withChat(h);
    const call = callAs(h);
    await call('factory_ask', { question: 'Which API?', why: 'Two exist.' }, sm.sessionId);
    await expect(call('factory_ask', { question: 'Other', why: 'x' }, fm.id)).rejects.toThrow(/already has a question open/);
    await call('factory_ask', { question: 'Which API, again?', why: 'Still unsure.' }, sm.sessionId);
    expect(h.sessions.get(sm.sessionId)?.surfaced).toBe(true);
    expect(h.sessions.get(fm.id)?.surfaced).toBeUndefined();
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
    expect(((await call('factory_status', {})) as FactoryStatus).factories[0].pending).toBeDefined();

    expect(await call('factory_settle', {}, fm.id)).toMatchObject({ ok: true, settled: true });
    expect(h.sessions.get(fm.id)?.surfaced).toBe(false);
    expect(((await call('factory_status', {})) as FactoryStatus).factories[0].pending).toBeUndefined();
    expect(posted).toHaveLength(1);
    expect(await call('factory_settle', {}, fm.id)).toMatchObject({ settled: false });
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
    expect(loadFactories(file).find(f => f.id === factory.id)?.pending?.question).toBe('Q?');
  });
});
