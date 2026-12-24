import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helm-factories-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('FactoryManager', () => {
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
  it('keeps the owner-only mutators away from peers and phones', () => {
    for (const tool of ['factory_create', 'factory_update', 'factory_delete']) expect(HARD_DENY_TOOLS.has(tool)).toBe(true);
  });
});
