/** The floor's event log: one recording point per stored kind, the rest derived, capped, persisted. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';
import { FactoryManager } from '../../src/session/factory-manager.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import type { Factory, FactoryEvent } from '../../src/types/factory.js';
import { makeFactoryHarness } from './factory-harness.js';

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
