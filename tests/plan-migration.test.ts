/**
 * Plan migration tests — real file I/O with temp directories.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as YAML from 'yaml';
import type { DirectoryPlan } from '../src/types/plan.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// Import after mocks
import { migrateOldPlans } from '../src/session/plan-migration.js';
import { loadPlanFile, loadDependencies, encodeFilename, listPlanFiles } from '../src/session/persistence.js';

function writeTestPlansYaml(configDir: string, dirPlans: Record<string, DirectoryPlan>): void {
  fs.writeFileSync(
    path.join(configDir, 'plans.yaml'),
    YAML.stringify({ plans: dirPlans }),
    'utf8',
  );
}

describe('migrateOldPlans (real I/O)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamepad-migration-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('preserves all plan item fields after migration', () => {
    const item = { id: 'aaaa0001-0000-0000-0000-000000000001', dirPath: '/proj', title: 'Auth', description: 'JWT', status: 'ready' as const, createdAt: 100, updatedAt: 101 };
    writeTestPlansYaml(tmpDir, { '/proj': { dirPath: '/proj', items: [item], dependencies: [] } });

    migrateOldPlans(tmpDir);

    const plansDir = path.join(tmpDir, 'plans');
    const filename = encodeFilename(item.dirPath, item.id);
    const loaded = loadPlanFile(filename, plansDir);
    expect(loaded).not.toBeNull();
    expect(loaded!.title).toBe('Auth');
    expect(loaded!.description).toBe('JWT');
    expect(loaded!.status).toBe('ready');
  });

  it('preserves dependency edges', () => {
    writeTestPlansYaml(tmpDir, {
      '/proj': {
        dirPath: '/proj',
        items: [
          { id: 'aaaa0001-0000-0000-0000-000000000001', dirPath: '/proj', title: 'A', description: '', status: 'ready', createdAt: 1, updatedAt: 1 },
          { id: 'aaaa0002-0000-0000-0000-000000000002', dirPath: '/proj', title: 'B', description: '', status: 'planning', createdAt: 2, updatedAt: 2 },
        ],
        dependencies: [{ fromId: 'aaaa0001-0000-0000-0000-000000000001', toId: 'aaaa0002-0000-0000-0000-000000000002' }],
      },
    });

    const result = migrateOldPlans(tmpDir);
    expect(result.migratedDeps).toBe(1);

    const deps = loadDependencies(path.join(tmpDir, 'plan-dependencies.json'));
    expect(deps).toHaveLength(1);
    expect(deps[0]).toEqual({
      fromId: 'aaaa0001-0000-0000-0000-000000000001',
      toId: 'aaaa0002-0000-0000-0000-000000000002',
    });
  });

  it('writes one file per plan for every directory and counts them all', () => {
    const plan = (n: number, dirPath: string) => ({
      id: `aaaa000${n}-0000-0000-0000-00000000000${n}`, dirPath, title: `Task ${n}`, description: '', status: 'ready' as const, createdAt: n, updatedAt: n,
    });
    const [x, y, z] = [plan(1, '/a'), plan(2, '/b'), plan(3, '/b')];
    writeTestPlansYaml(tmpDir, {
      '/a': { dirPath: '/a', items: [x], dependencies: [] },
      '/b': { dirPath: '/b', items: [y, z], dependencies: [{ fromId: y.id, toId: z.id }] },
    });

    expect(migrateOldPlans(tmpDir)).toEqual({ migratedPlans: 3, migratedDeps: 1 });

    const plansDir = path.join(tmpDir, 'plans');
    expect(listPlanFiles(plansDir)).toHaveLength(3);
    const saved = [x, y, z].map(item => loadPlanFile(encodeFilename(item.dirPath, item.id), plansDir));
    expect(saved.map(item => [item?.id, item?.dirPath])).toEqual([[x.id, '/a'], [y.id, '/b'], [z.id, '/b']]);
  });

  it('backs up plans.yaml and deletes the original', () => {
    writeTestPlansYaml(tmpDir, {});
    migrateOldPlans(tmpDir);

    expect(fs.existsSync(path.join(tmpDir, 'plans.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'plans.yaml.bak'))).toBe(true);
  });
});
