/** When Helm closes a factory helper by itself: the real service and a real git checkout, with a moved clock. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { loadSessions, saveSessions } from '../../src/session/session-persistence.js';
import { TodoManager } from '../../src/session/todo-manager.js';
import { unsentInput } from '../../src/session/unsent-input.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

const MINUTE = 60_000;
const CACHE_LIMIT = 60 * MINUTE;

// The clock keeps running and can be moved forward: git and message delivery run for real.
const realNow = Date.now;
let skipped = 0;
beforeEach(() => { skipped = 0; vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skipped); });
afterEach(() => { vi.restoreAllMocks(); });

async function setup() {
  const h = makeFactoryHarness({ git: true });
  const create = (name: string) => {
    const factory = h.factories.create({ projectId: h.project.id, name, targetBranch: 'main', pushToRemote: false, maxWorkers: 1 });
    return h.service.spawnCli('claude-code', h.workDir, `FM ${name}`, { roleId: 'factory-manager', factoryId: factory.id }).id;
  };
  const fm = create('Alpha');
  const otherFm = create('Beta');
  const todos = new TodoManager({ load: () => null, save: () => {}, remove: () => {}, list: () => [] });
  h.service.setTodoManager(todos);
  h.service.startIdleSequenceManagerReaper();
  const spawnHelper = async () =>
    (await h.service.factorySpawn(fm, { roleId: 'helper', cliTypeId: 'claude-code', stallReason: 'Blocked', prompt: 'Unblock it' })).sessionId;
  const id = await spawnHelper();
  h.sessionManager.updateSession(id, { activityLevel: 'idle', lastPromptAt: Date.now() });
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (sessionId: string, tool: string, args: Record<string, unknown>) => callMcpTool(deps, tool, args, { sessionId });
  const report = (expectsResponse = false) => call(id, 'session_send_text', { sessionId: fm, text: 'Done', expectsResponse });
  /** Let time pass, then look at the helpers: is this one still open? */
  const openAfter = async (ms: number) => {
    skipped += ms;
    await h.service.helpersChecked();
    return h.sessions.has(id);
  };
  return { h, fm, otherFm, id, todos, call, report, spawnHelper, openAfter };
}

/** The next `times` sends to this session that carry `text` fail, after `meanwhile`. Everything else, like a start-up prompt still on its way, arrives. */
function failSends(h: Setup['h'], sessionId: string, text: string, times = 1, meanwhile: () => unknown = () => {}) {
  const deliver = h.ptyManager.deliverText.getMockImplementation()!;
  h.ptyManager.deliverText.mockImplementation(async (to, sent) => {
    if (to !== sessionId || !sent.includes(text) || times <= 0) return deliver(to, sent);
    times--;
    await meanwhile();
    throw new Error('pipe closed');
  });
}

type Setup = Awaited<ReturnType<typeof setup>>;

describe('a helper that reported', () => {
  it('closes after five quiet minutes and gives its worker slot back', async () => {
    const { report, spawnHelper, openAfter } = await setup();
    await report();
    expect(await openAfter(4 * MINUTE)).toBe(true);
    await expect(spawnHelper()).rejects.toThrow(/already runs 1 of 1/);
    expect(await openAfter(2 * MINUTE)).toBe(false);
    await expect(spawnHelper()).resolves.toBeTruthy();
  });

  it.each<[string, (s: Setup) => unknown]>([
    ['is active', s => s.h.sessionManager.updateSession(s.id, { activityLevel: 'active' })],
    ['is frozen', s => s.h.sessionManager.updateSession(s.id, { frozen: true })],
    ['has a waiting to-do', s => s.todos.setWaiting(s.id, s.todos.add(s.id, 'CI run').id, true)],
    ['has unsent text of the user', s => unsentInput.typed(s.id, 'wait, also')],
    ['shows a busy CLI behind a quiet dot', s => s.h.ptyManager.getTerminalViewport.mockResolvedValue(['Running tests', 'esc to interrupt'])],
    ['shows an open choice', s => s.h.ptyManager.getTerminalViewport.mockResolvedValue(['Run this command?', '❯ 1. Yes', '  2. No'])],
    ['has a screen nobody can read', s => s.h.ptyManager.getTerminalViewport.mockRejectedValue(new Error('gone'))],
  ])('stays even past the cache limit while it %s', async (_name, arrange) => {
    const s = await setup();
    await s.report();
    await arrange(s);
    expect(await s.openAfter(2 * CACHE_LIMIT)).toBe(true);
    unsentInput.clear(s.id);
  });

  it('waits for the answer to its question, and new work needs a new report', async () => {
    const { h, fm, id, call, report, openAfter } = await setup();
    await report(true);
    expect(await openAfter(2 * CACHE_LIMIT)).toBe(true);
    await call(fm, 'session_send_text', { sessionId: id, text: 'Yes, do that' });
    h.sessionManager.updateSession(id, { lastPromptAt: Date.now() });
    expect(await openAfter(10 * MINUTE)).toBe(true);
    await report();
    expect(await openAfter(6 * MINUTE)).toBe(false);
  });

  it('gives the manager five minutes to answer, also when its last prompt is older than the cache limit', async () => {
    const { report, openAfter } = await setup();
    skipped += CACHE_LIMIT;
    await report();
    expect(await openAfter(4 * MINUTE)).toBe(true);
    expect(await openAfter(2 * MINUTE)).toBe(false);
  });

  it.each<[string, (s: Setup) => Promise<unknown>, 'id' | 'fm']>([
    ['message of its manager', s => s.call(s.fm, 'session_send_text', { sessionId: s.id, text: 'Yes' }), 'id'],
    ['terminal input of its manager', s => s.call(s.fm, 'session_send_input', { sessionId: s.id, sequence: 'Yes{Enter}' }), 'id'],
    ['desktop chat message', s => s.h.service.sendDesktopChatTextToSession(s.id, 'Yes'), 'id'],
    ['second report', s => s.report(), 'fm'],
  ])('keeps its report when a %s fails', async (_name, send, to) => {
    const s = await setup();
    await s.report(true);
    const before = s.h.sessions.get(s.id)!.helperReport;
    failSends(s.h, s[to], to === 'fm' ? 'Done' : 'Yes');
    await expect(send(s)).rejects.toThrow(/pipe closed/);
    expect(s.h.sessions.get(s.id)!.helperReport).toEqual(before);
  });

  it('puts no report back when a prompt or a newer report came during the failing send', async () => {
    const { h, fm, id, call, report } = await setup();
    const failAfter = (meanwhile: () => unknown) => failSends(h, id, 'Yes', 1, meanwhile);
    const answer = () => call(fm, 'session_send_text', { sessionId: id, text: 'Yes' });
    const current = () => h.sessions.get(id)!.helperReport;

    await report(true);
    failAfter(() => { skipped += 1; h.sessionManager.updateSession(id, { lastPromptAt: Date.now() }); });
    await expect(answer()).rejects.toThrow(/pipe closed/);
    expect(current()).toBeUndefined();

    await report(true);
    failAfter(() => report());
    await expect(answer()).rejects.toThrow(/pipe closed/);
    expect(current()).toMatchObject({ awaitingReply: false });

    let second: Promise<unknown> | undefined;
    failAfter(() => { second = answer(); });
    await expect(answer()).rejects.toThrow(/pipe closed/);
    await second;
    expect(current()).toBeUndefined();
  });

  it('never counts as reported when two reports at once both fail', async () => {
    const { h, fm, id, report } = await setup();
    failSends(h, fm, 'Done', 2);
    await Promise.allSettled([report(), report()]);
    expect(h.sessions.get(id)!.helperReport).toBeUndefined();
  });

  it('stays with unsaved work, says so once with the file names, and closes when it is saved', async () => {
    const { h, fm, report, openAfter } = await setup();
    const file = join(h.workDir, 'half-done.txt');
    writeFileSync(file, 'x');
    await report();
    expect(await openAfter(6 * MINUTE)).toBe(true);
    expect(await openAfter(6 * MINUTE)).toBe(true);
    const notices = h.delivered.filter(d => d.sessionId === fm && d.text.includes('stays open'));
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain('half-done.txt');
    rmSync(file);
    expect(await openAfter(2 * MINUTE)).toBe(false);
  });

  it('ignores changes that were there before it started, but stays when nobody recorded them', async () => {
    const { h, id, report, openAfter } = await setup();
    h.sessionManager.updateSession(id, { helperCheckout: undefined });
    await report();
    expect(await openAfter(6 * MINUTE)).toBe(true);
    writeFileSync(join(h.workDir, 'of-the-user.txt'), 'x');
    h.sessionManager.updateSession(id, { helperCheckout: ['?? of-the-user.txt'] });
    expect(await openAfter(2 * MINUTE)).toBe(false);
  });

  it('closes after a restart too, five minutes after Helm is back', async () => {
    const { h, id, report, openAfter } = await setup();
    await report();
    const dir = mkdtempSync(join(tmpdir(), 'helm-helper-'));
    try {
      const file = join(dir, 'sessions.yaml');
      const { helperReport: _none, helperCheckout: _old, ...before } = h.sessions.get(id)!;
      saveSessions([h.sessions.get(id) as never, { ...before, id: 'older-version' } as never], file);
      const [restored, older] = loadSessions(file);
      expect(older.helperReport).toBeUndefined();
      expect(restored.activityLevel).toBeUndefined();
      h.sessions.set(id, restored);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    skipped += 30 * MINUTE;
    h.service.startIdleSequenceManagerReaper();
    expect(await openAfter(4 * MINUTE)).toBe(true);
    expect(await openAfter(2 * MINUTE)).toBe(false);
  });
});

it('a helper that never reported closes only at the cache limit', async () => {
  const { openAfter } = await setup();
  expect(await openAfter(CACHE_LIMIT - MINUTE)).toBe(true);
  expect(await openAfter(MINUTE)).toBe(false);
});

it('a helper that never reported and has unsaved work, or a checkout git cannot judge, is named to its manager once', async () => {
  for (const [arrange, reason] of [
    [(s: Setup) => writeFileSync(join(s.h.workDir, 'half-done.txt'), 'x'), 'half-done.txt'],
    [(s: Setup) => s.h.sessionManager.updateSession(s.id, { helperCheckout: undefined }), 'cannot tell'],
  ] as const) {
    const s = await setup();
    arrange(s);
    expect(await s.openAfter(CACHE_LIMIT)).toBe(true);
    expect(await s.openAfter(2 * MINUTE)).toBe(true);
    const notices = s.h.delivered.filter(d => d.sessionId === s.fm && d.text.includes('stays open'));
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain('has not reported');
    expect(notices[0].text).toContain(reason);
  }
});

it.each([true, false])('a manager that could not be told is told at the next look (reported: %s)', async reported => {
  const { h, fm, report, openAfter } = await setup();
  writeFileSync(join(h.workDir, 'half-done.txt'), 'x');
  if (reported) await report();
  const told = () => h.delivered.filter(d => d.sessionId === fm && d.text.includes('stays open')).length;
  failSends(h, fm, 'stays open');
  expect(await openAfter(CACHE_LIMIT)).toBe(true);
  const manager = h.sessions.get(fm)!;
  h.sessions.delete(fm);
  await openAfter(2 * MINUTE);
  expect(told()).toBe(0);
  h.sessions.set(fm, manager);
  await openAfter(2 * MINUTE);
  await openAfter(2 * MINUTE);
  expect(told()).toBe(1);
});

it('session_close: at once for the helper\'s own manager, never while frozen, refused for another factory\'s manager', async () => {
  const { h, fm, otherFm, id, call } = await setup();
  writeFileSync(join(h.workDir, 'half-done.txt'), 'x');
  await expect(call(otherFm, 'session_close', { sessionId: id })).rejects.toThrow(/outside/);
  h.sessionManager.updateSession(id, { frozen: true });
  await expect(call(fm, 'session_close', { sessionId: id })).rejects.toThrow(/frozen/);
  h.sessionManager.updateSession(id, { frozen: false });
  await call(fm, 'session_close', { sessionId: id });
  expect(h.sessions.has(id)).toBe(false);
});
