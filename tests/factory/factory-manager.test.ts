import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { MERGES_KEPT } from '../../src/session/factory-manager.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helm-factories-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('FactoryManager', () => {
  it('creates a factory with the agreed defaults and persists it', () => {
    const h = makeFactoryHarness();
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
    expect(factory).toMatchObject({ maxWorkers: 3, pushToRemote: true });
    expect(h.savedFactories.at(-1)).toEqual([factory]);
  });

  it('lets one project run many factories and lists them by project', () => {
    const h = makeFactoryHarness();
    const a = h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main' });
    const b = h.factories.create({ projectId: h.project.id, name: 'B', targetBranch: 'next', pushToRemote: false });
    expect(h.factories.list(h.project.id).map(f => f.id)).toEqual([a.id, b.id]);
    expect(h.factories.list('other-project')).toEqual([]);
  });

  it('rejects an unknown project and unsafe or out-of-range settings, persisting nothing', () => {
    const h = makeFactoryHarness();
    expect(() => h.factories.create({ projectId: 'nope', name: 'A', targetBranch: 'main' })).toThrow(/Project not found/);
    for (const targetBranch of ['--force', 'a..b', 'bad branch', 'x;rm', 'trailing/', '']) {
      expect(() => h.factories.create({ projectId: h.project.id, name: 'A', targetBranch }), targetBranch).toThrow(/targetBranch/);
    }
    expect(() => h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main', maxWorkers: 0 })).toThrow(/maxWorkers/);
    expect(() => h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main', maxWorkers: 17 })).toThrow(/maxWorkers/);
    expect(() => h.factories.create({ projectId: h.project.id, name: '  ', targetBranch: 'main' })).toThrow(/name/);
    expect(h.savedFactories).toHaveLength(0);
    expect(h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'release/1.2-x' }).targetBranch).toBe('release/1.2-x');
  });

  it('patches only the given fields', () => {
    const h = makeFactoryHarness();
    const f = h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main' });
    expect(h.factories.update(f.id, { maxWorkers: 5, pushToRemote: false })).toMatchObject({ name: 'A', targetBranch: 'main', maxWorkers: 5, pushToRemote: false });
    expect(() => h.factories.update('nope', { name: 'x' })).toThrow(/Factory not found/);
  });

  it('keeps per-role, per-tool context limits: drops invalid rows, survives unrelated edits and pool changes, clears on {}', () => {
    const h = makeFactoryHarness();
    const f = h.factories.create({
      projectId: h.project.id, name: 'A', targetBranch: 'main',
      contextLimits: { 'factory-manager': { claude: { amber: 80_000, red: 120_000 } }, worker: { codex: { amber: 200, red: 100 } } },
    });
    expect(f.contextLimits).toEqual({ 'factory-manager': { claude: { amber: 80_000, red: 120_000 } } });
    const edited = h.factories.update(f.id, { maxWorkers: 4, toolPools: { worker: [{ cliType: 'claude', max: 2 }] } });
    expect(edited.contextLimits).toEqual(f.contextLimits);
    expect(h.factories.update(f.id, { contextLimits: {} }).contextLimits).toBeUndefined();
  });

  it('refuses to delete while sessions are live in it, and allows it once they are gone', () => {
    const h = makeFactoryHarness();
    const f = h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main' });
    h.sessions.set('w1', { id: 'w1', factoryId: f.id });
    expect(() => h.factories.delete(f.id)).toThrow(/1 live session/);
    expect(h.factories.get(f.id)).not.toBeNull();
    h.sessions.delete('w1');
    h.factories.delete(f.id);
    expect(h.factories.get(f.id)).toBeNull();
  });
});

describe('factory persistence', () => {
  it('round-trips factories and drops malformed entries', () => {
    const file = join(dir, 'factories.yaml');
    const f = { id: 'f1', projectId: 'p', name: 'A', targetBranch: 'main', maxWorkers: 2, pushToRemote: false };
    saveFactories([f], file);
    expect(loadFactories(file)).toEqual([f]);
    writeFileSync(file, 'factories:\n  - id: bad\n    projectId: p\n  - id: ok\n    projectId: p\n    name: N\n    targetBranch: main\n    maxWorkers: 1\n    pushToRemote: true\n');
    expect(loadFactories(file).map(x => x.id)).toEqual(['ok']);
  });

  it('keeps only the last MERGES_KEPT merges, persisted and emitted', () => {
    const h = makeFactoryHarness();
    const f = h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main' });
    const seen: unknown[] = [];
    h.factories.on('changed', list => seen.push(list));
    for (let at = 1; at <= MERGES_KEPT + 3; at++) h.factories.recordMerge(f.id, { state: 'merged', from: `b${at}`, into: 'main', sha: `s${at}`, push: 'ok', at });
    const merges = h.factories.get(f.id)!.merges!;
    expect(merges).toHaveLength(MERGES_KEPT);
    expect(merges[0].at).toBe(4);
    expect(h.savedFactories.at(-1)![0].merges).toEqual(merges);
    expect(seen).toHaveLength(MERGES_KEPT + 3);
  });

  it('drops a malformed merge entry on load, never the factory', () => {
    const file = join(dir, 'factories.yaml');
    const good = { state: 'merged', from: 'P-1', into: 'main', sha: 'abc', push: 'failed', at: 5, planId: 'p1', error: 'rejected' };
    const conflict = { state: 'conflict', from: 'S-a', into: 'main', files: ['a.ts'], at: 6 };
    const f = { id: 'f1', projectId: 'p', name: 'A', targetBranch: 'main', maxWorkers: 2, pushToRemote: true };
    const bad = [{ ...good, push: 'maybe' }, { from: 'x' }, { ...conflict, push: 'ok' }, { ...conflict, files: undefined }, { ...good, files: ['a.ts'] }];
    saveFactories([{ ...f, merges: [good, conflict, ...bad] } as never], file);
    expect(loadFactories(file)).toEqual([{ ...f, merges: [good, conflict] }]);
    saveFactories([{ ...f, merges: [{ from: 'x' }] } as never], file);
    expect(loadFactories(file)).toEqual([f]);
  });

  it('reads a merge entry saved before conflicts were logged as a landed merge', () => {
    const file = join(dir, 'factories.yaml');
    const f = { id: 'f1', projectId: 'p', name: 'A', targetBranch: 'main', maxWorkers: 2, pushToRemote: true };
    saveFactories([{ ...f, merges: [{ from: 'P-1', into: 'main', sha: 'abc', push: 'ok', at: 5 }] } as never], file);
    expect(loadFactories(file)).toEqual([{ ...f, merges: [{ state: 'merged', from: 'P-1', into: 'main', sha: 'abc', push: 'ok', at: 5 }] }]);
  });

  it('writes factoryId with the session (invariant 6 allow-list)', () => {
    const base = { id: 's', name: 'S', cliType: 'c', processId: 1 };
    expect(serializeSession({ ...base, factoryId: 'f1' })).toMatchObject({ factoryId: 'f1' });
    expect(serializeSession(base)).not.toHaveProperty('factoryId');
  });
});

describe('factory_* MCP tools', () => {
  function setup() {
    const h = makeFactoryHarness();
    const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
    return { h, call: (tool: string, args: Record<string, unknown> = {}) => callMcpTool(deps, tool, args, { sessionId: 'caller' }) };
  }

  it('creates, lists by project, gets, updates and deletes', async () => {
    const { h, call } = setup();
    const f = await call('factory_create', { projectId: h.project.id, name: 'A', targetBranch: 'main', maxWorkers: 2 }) as { id: string };
    expect(await call('factory_list', { projectId: h.project.id })).toHaveLength(1);
    expect(await call('factory_get', { factoryId: f.id })).toMatchObject({ maxWorkers: 2, pushToRemote: true });
    expect(await call('factory_update', { factoryId: f.id, pushToRemote: false })).toMatchObject({ pushToRemote: false });
    await call('factory_delete', { factoryId: f.id });
    await expect(call('factory_get', { factoryId: f.id })).rejects.toThrow(/Factory not found/);
  });

  it('context limits are UI-only: factory_create and factory_update ignore them', async () => {
    const { h, call } = setup();
    const limits = { worker: { claude: { amber: 1000, red: 2000 } } };
    const f = await call('factory_create', { projectId: h.project.id, name: 'A', targetBranch: 'main', contextLimits: limits }) as { id: string; contextLimits?: unknown };
    expect(f.contextLimits).toBeUndefined();
    expect(await call('factory_update', { factoryId: f.id, name: 'B', contextLimits: limits })).not.toHaveProperty('contextLimits');
  });

  it('factory_delete reports the live sessions that block it', async () => {
    const { h, call } = setup();
    const f = await call('factory_create', { projectId: h.project.id, name: 'A', targetBranch: 'main' }) as { id: string };
    h.sessions.set('w1', { id: 'w1', factoryId: f.id });
    await expect(call('factory_delete', { factoryId: f.id })).rejects.toThrow(/Live member session/);
  });

  it('keeps the owner-only mutators away from peers and phones', () => {
    for (const tool of ['factory_create', 'factory_update', 'factory_delete']) expect(HARD_DENY_TOOLS.has(tool)).toBe(true);
  });
});
