/** The floor's event log: one recording point per stored kind, the rest derived, capped, persisted. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';
import { EVENTS_KEPT, factoryEvents } from '../../src/session/factory-event-log.js';
import { FactoryManager } from '../../src/session/factory-manager.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import type { Factory, FactoryEvent } from '../../src/types/factory.js';
import { makeFactoryHarness, team } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function manager(initial: Factory[] = []) {
  return new FactoryManager({ initial, persist: () => {}, projectExists: () => true, liveSessionCount: () => 0 });
}
const base: Factory = { id: 'f', projectId: 'p', name: 'Alpha', targetBranch: 'main', maxWorkers: 2, pushToRemote: true };
const kinds = (events: readonly FactoryEvent[] | undefined) => (events ?? []).map(event => event.kind);

describe('recorded events', () => {
  it('keeps the newest EVENTS_KEPT, dropping the oldest', () => {
    const m = manager([base]);
    for (let i = 0; i < EVENTS_KEPT + 5; i++) m.recordEvent('f', { at: i, kind: 'spawn', text: `s${i}` });
    const events = m.get('f')!.events!;
    expect(events).toHaveLength(EVENTS_KEPT);
    expect(events[0].text).toBe('s5');
    expect(events.at(-1)!.text).toBe(`s${EVENTS_KEPT + 4}`);
  });

  it('records pause and resume only when the switch actually moves', () => {
    const m = manager([base]);
    m.setPaused('f', true);
    m.setPaused('f', true);
    m.setPaused('f', false);
    m.setPaused('f', false);
    expect(kinds(m.get('f')!.events)).toEqual(['pause', 'resume']);
  });

  it('records a push retry with its outcome, and nothing when no push had failed', () => {
    const m = manager([base]);
    m.settleFailedPushes('f', { push: 'ok' });
    expect(m.get('f')!.events).toBeUndefined();
    m.recordMerge('f', { state: 'merged', from: 'S-a', into: 'main', sha: 'abc', push: 'failed', at: 1, error: 'rejected' });
    m.settleFailedPushes('f', { push: 'failed', error: 'still rejected' });
    m.settleFailedPushes('f', { push: 'ok' });
    const events = m.get('f')!.events!;
    expect(kinds(events)).toEqual(['pushRetry', 'pushRetry']);
    expect(events[0]).toMatchObject({ detail: 'still rejected' });
    expect(events[0].text).toMatch(/failed/);
    expect(events[1].text).toMatch(/pushed/);
  });

  it('records each factory_spawn once, naming the new session', async () => {
    const { h, factory, sm, worker } = await team();
    const spawns = (h.factories.get(factory.id)!.events ?? []).filter(event => event.kind === 'spawn');
    expect(spawns.map(event => event.sessionId)).toEqual([sm.sessionId, worker.sessionId]);
    expect(spawns[1].planId).toBe(worker.planId);
  });

  it('records a send refused by the seal in the sender\'s factory', () => {
    const h = makeFactoryHarness();
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
    h.sessions.set('worker', { id: 'worker', name: 'worker', cliType: 'claude-code', factoryId: factory.id, factoryRoleId: 'worker' });
    h.sessions.set('outsider', { id: 'outsider', name: 'outsider', cliType: 'claude-code' });
    expect(() => h.service.assertMayDeliver('worker', 'outsider')).toThrow(/only message sessions inside it/);
    expect(() => h.service.assertMayDeliver('outsider', 'worker')).toThrow(/only its factory manager is reachable/);
    const events = h.factories.get(factory.id)!.events!;
    expect(kinds(events)).toEqual(['sealBlock', 'sealBlock']);
    expect(events[0]).toMatchObject({ sessionId: 'worker', detail: expect.stringMatching(/only message sessions inside it/) });
  });

  it('records a refused close once, but not a close-gate query', async () => {
    const { h, factory, worker } = await team();
    expect(h.service.closeBlockFor(h.sessions.get(worker.sessionId)! as never)).toMatch(/still has its worktree/);
    expect(() => h.sessionManager.removeSession(worker.sessionId)).toThrow(/still has its worktree/);
    const refused = (h.factories.get(factory.id)!.events ?? []).filter(event => event.kind === 'closeRefused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ sessionId: worker.sessionId, detail: expect.stringMatching(/factory_merge/) });
  });
});

describe('the floor\'s log', () => {
  it('derives merge, conflict, ask and settle from the lists that hold them, merged with the recorded ones, newest first', () => {
    const events = factoryEvents({
      ...base,
      merges: [
        { state: 'merged', from: 'S-a', into: 'main', sha: 'abc', push: 'ok', at: 10 },
        { state: 'conflict', from: 'S-b', into: 'main', files: ['x.ts'], at: 30 },
      ],
      asks: [{ sessionId: 'fm', roleId: 'factory-manager', question: 'Ship it?', at: 40 }],
      settledAsks: [{ sessionId: 'sm', roleId: 'sequence-manager', question: 'Order?', at: 5, settledAt: 20, answer: 'a first' }],
      events: [{ at: 25, kind: 'pause', text: 'Paused by you' }],
    });
    expect(events.map(event => [event.kind, event.at])).toEqual([
      ['ask', 40], ['conflict', 30], ['pause', 25], ['settle', 20], ['merge', 10], ['ask', 5],
    ]);
    expect(events.find(event => event.kind === 'conflict')!.detail).toMatch(/x\.ts/);
  });

  it('names the asker like spawn events do, falling back to the role id once the session is gone', () => {
    const asks = [
      { sessionId: 'sm', roleId: 'sequence-manager', question: 'Order?', at: 2 },
      { sessionId: 'gone', roleId: 'factory-manager', question: 'Ship?', at: 1 },
    ];
    const events = factoryEvents({ ...base, asks }, id => (id === 'sm' ? 'SM alpha' : undefined));
    expect(events.map(event => event.text)).toEqual(['SM alpha asks: Order?', 'factory-manager asks: Ship?']);
  });

  it('is capped at EVENTS_KEPT', () => {
    const events: FactoryEvent[] = Array.from({ length: EVENTS_KEPT }, (_, i) => ({ at: i, kind: 'spawn', text: `s${i}` }));
    const merges = [{ state: 'merged' as const, from: 'S-a', into: 'main', sha: 'abc', push: 'ok' as const, at: 100 }];
    const log = factoryEvents({ ...base, events, merges });
    expect(log).toHaveLength(EVENTS_KEPT);
    expect(log[0].kind).toBe('merge');
    expect(log.at(-1)!.text).toBe('s1');
  });

  it('reaches factory_status', async () => {
    const { h, factory } = await team();
    h.service.setFactoryPaused(undefined, factory.id, true);
    const node = h.service.factoryStatus({ factoryId: factory.id }).factories[0];
    expect(node.events[0].kind).toBe('pause');
  });
});

describe('persistence', () => {
  it('survives a restart, and a malformed event drops alone, never the factory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-events-'));
    const file = join(dir, 'factories.yaml');
    const m = manager([base]);
    m.setPaused('f', true);
    saveFactories(m.list(), file);
    expect(kinds(loadFactories(file)[0].events)).toEqual(['pause']);

    const good = { at: 1, kind: 'spawn', text: 'ok' };
    writeFileSync(file, YAML.stringify({ factories: [{ ...base, events: [good, { at: 'x', kind: 'spawn', text: 'bad' }, { at: 2, kind: 'nope', text: 'bad' }] }] }));
    const [loaded] = loadFactories(file);
    expect(loaded.id).toBe('f');
    expect(loaded.events).toEqual([good]);
    rmSync(dir, { recursive: true, force: true });
  });
});
