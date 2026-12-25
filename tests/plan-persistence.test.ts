/**
 * Plan file persistence — real file I/O tests.
 * Uses OS temp directories so no production config is touched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  encodeFilename,
  decodeFilename,
  savePlanFile,
  loadPlanFile,
  deletePlanFile,
  listPlanFiles,
  saveDependencies,
  loadDependencies,
  cleanupOrphanDependencies,
} from '../src/session/persistence.js';
import type { PlanItem, PlanDependency } from '../src/types/plan.js';

// Silence logger output during tests
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { vi } from 'vitest';

import { loadPlans, savePlans, loadPlanSequences, savePlanSequences } from '../src/session/plan-persistence.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { HelmPlanSequenceService } from '../src/mcp/services/helm-plan-sequence-service.js';
import { ConfigLoader } from '../src/config/loader.js';

function makePlanItem(overrides: Partial<PlanItem> = {}): PlanItem {
  return {
    id: 'a1b2c3d4-1234-5678-90ab-cdef12345678',
    dirPath: 'C:\\Users\\oscar\\project',
    title: 'Build Auth',
    description: 'JWT middleware',
    status: 'ready',
    createdAt: 1000,
    updatedAt: 1001,
    ...overrides,
  };
}

describe('plan file persistence (real I/O)', () => {
  let tmpDir: string;
  let plansDir: string;
  let depsFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamepad-test-'));
    plansDir = path.join(tmpDir, 'plans');
    depsFile = path.join(tmpDir, 'plan-dependencies.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const lane = {
    id: 'lane', dirPath: '/repo', title: 'Release', missionStatement: 'Ship',
    order: 3, createdAt: 1, updatedAt: 2, extra: { keep: true },
  };
  const legacy = { ...lane, sharedMemory: 'retired' };
  const directory = { dirPath: lane.dirPath, items: [], dependencies: [], sequences: [legacy] };

  it('drops only retired sequence notes on a sequence file round trip', () => {
    const file = path.join(tmpDir, 'sequences.json');
    fs.writeFileSync(file, JSON.stringify({ sequences: [legacy] }));
    savePlanSequences(loadPlanSequences(file), file);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).sequences).toEqual([lane]);
  });

  it('preserves unknown sequence fields in the combined plans file', () => {
    const file = path.join(tmpDir, 'plans.yaml');
    savePlans({ '/repo': directory }, file);
    const plans = loadPlans(file);
    expect(plans['/repo'].sequences).toEqual([lane]);
    savePlans(plans, file);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('sharedMemory');
    expect(loadPlans(file)['/repo'].sequences).toEqual([lane]);
  });

  it('cleans older imports on disk and protects mission edits against stale writes', () => {
    const paths = getProfilePersistencePaths(tmpDir);
    const manager = new PlanManager(undefined, paths);
    const member = makePlanItem({ dirPath: lane.dirPath, sequenceId: lane.id });
    manager.importAll({ '/repo': { ...directory, items: [member] } });
    const exported = manager.exportAll()['/repo'];
    expect(exported.sequences).toEqual([lane]);
    expect(exported.items[0].sequenceId).toBe(lane.id);
    expect(JSON.parse(fs.readFileSync(paths.planSequencesFile, 'utf8')).sequences).toEqual([lane]);
    const service = new HelmPlanSequenceService(manager, new ConfigLoader(tmpDir));
    service.updatePlanSequence(lane.id, { missionStatement: 'Publish', expectedUpdatedAt: 2 });
    expect(() => service.updatePlanSequence(lane.id, { missionStatement: 'Stale', expectedUpdatedAt: 2 }))
      .toThrow(/updated concurrently.*Re-read.*before updating/);
    const reloaded = new PlanManager(undefined, paths);
    expect(reloaded.getSequence(lane.id)).toEqual({
      ...lane, missionStatement: 'Publish', updatedAt: expect.any(Number),
    });
  });

  // ─── encodeFilename / decodeFilename ────────────────────────────────────

  describe('decodeFilename', () => {

    it('round-trips encode → decode', () => {
      const item = makePlanItem();
      const filename = encodeFilename(item.dirPath, item.id);
      const { dirPath } = decodeFilename(filename);
      expect(dirPath).toBe(item.dirPath);
    });
  });

  // ─── savePlanFile ────────────────────────────────────────────────────────

  // ─── loadPlanFile ────────────────────────────────────────────────────────

  describe('loadPlanFile', () => {

    it('loads a saved plan and strips _fileVersion', () => {
      const item = makePlanItem();
      savePlanFile(item, plansDir);
      const files = fs.readdirSync(plansDir);
      const loaded = loadPlanFile(files[0], plansDir);
      expect(loaded).not.toBeNull();
      expect((loaded as any)._fileVersion).toBeUndefined();
      expect(loaded!.id).toBe(item.id);
      expect(loaded!.title).toBe(item.title);
    });
  });

  // ─── listPlanFiles ───────────────────────────────────────────────────────

  // ─── deletePlanFile ──────────────────────────────────────────────────────

  describe('deletePlanFile', () => {

    it('does not delete a file whose ID only shares a prefix', () => {
      // Regression: old 8-char prefix scheme could delete wrong file
      const base = 'a1b2c3d4';
      const item1 = makePlanItem({ id: `${base}-1111-2222-3333-000000000001` });
      const item2 = makePlanItem({ id: `${base}-aaaa-bbbb-cccc-000000000002` });
      savePlanFile(item1, plansDir);
      savePlanFile(item2, plansDir);
      expect(listPlanFiles(plansDir)).toHaveLength(2);

      deletePlanFile(item1.id, plansDir);
      const remaining = listPlanFiles(plansDir);
      expect(remaining).toHaveLength(1);
      const kept = remaining[0];
      expect(kept).toContain(item2.id);
    });

    it('deletes a legacy short-named file when the JSON body stores the full ID', () => {
      fs.mkdirSync(plansDir, { recursive: true });
      const item = makePlanItem();
      const legacyFilename = `${encodeURIComponent(item.dirPath)}@${item.id.slice(0, 8)}.json`;
      fs.writeFileSync(
        path.join(plansDir, legacyFilename),
        JSON.stringify({ ...item, _fileVersion: 1 }, null, 2),
        'utf8',
      );

      const deleted = deletePlanFile(item.id, plansDir);

      expect(deleted).toBe(true);
      expect(listPlanFiles(plansDir)).toHaveLength(0);
    });

    it('opens oddly named files, but trusts a name that holds the full id of another plan', () => {
      fs.mkdirSync(plansDir, { recursive: true });
      const item = makePlanItem();
      const body = JSON.stringify({ ...item, _fileVersion: 1 });
      const otherName = encodeFilename(item.dirPath, 'bbbbbbbb-1234-5678-90ab-cdef12345678');
      fs.writeFileSync(path.join(plansDir, 'copied by hand.json'), body, 'utf8');
      // Its content would match, so it only survives when it is not opened.
      fs.writeFileSync(path.join(plansDir, otherName), body, 'utf8');

      expect(deletePlanFile(item.id, plansDir)).toBe(true);
      expect(listPlanFiles(plansDir)).toEqual([otherName]);
    });

    it('deletes all stale file variants for the same plan ID', () => {
      fs.mkdirSync(plansDir, { recursive: true });
      const item = makePlanItem();
      const currentFilename = encodeFilename(item.dirPath, item.id);
      const legacyFilename = `${encodeURIComponent(item.dirPath)}@${item.id.slice(0, 8)}.json`;
      const otherItem = makePlanItem({ id: 'bbbbbbbb-1234-5678-90ab-cdef12345678', title: 'Keep me' });

      fs.writeFileSync(
        path.join(plansDir, currentFilename),
        JSON.stringify({ ...item, _fileVersion: 1 }, null, 2),
        'utf8',
      );
      fs.writeFileSync(
        path.join(plansDir, legacyFilename),
        JSON.stringify({ ...item, _fileVersion: 1 }, null, 2),
        'utf8',
      );
      savePlanFile(otherItem, plansDir);

      const deleted = deletePlanFile(item.id, plansDir);
      const remaining = listPlanFiles(plansDir);

      expect(deleted).toBe(true);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toContain(otherItem.id);
    });
  });

  // ─── saveDependencies / loadDependencies ─────────────────────────────────

  describe('saveDependencies / loadDependencies', () => {

    it('round-trips a dependency list', () => {
      const deps: PlanDependency[] = [
        { fromId: 'uuid1', toId: 'uuid2' },
        { fromId: 'uuid2', toId: 'uuid3' },
      ];
      saveDependencies(deps, depsFile);
      const loaded = loadDependencies(depsFile);
      expect(loaded).toEqual(deps);
    });
  });

  // ─── cleanupOrphanDependencies ───────────────────────────────────────────

  describe('cleanupOrphanDependencies', () => {
    it('removes edges whose IDs are not in the valid set', () => {
      const initialDeps: PlanDependency[] = [
        { fromId: 'valid1', toId: 'valid2' },
        { fromId: 'valid1', toId: 'orphan' },
        { fromId: 'orphan', toId: 'valid2' },
      ];
      saveDependencies(initialDeps, depsFile);

      const { removed, deps } = cleanupOrphanDependencies(new Set(['valid1', 'valid2']), depsFile);
      expect(removed).toBe(2);
      expect(deps).toEqual([{ fromId: 'valid1', toId: 'valid2' }]);

      const remaining = loadDependencies(depsFile);
      expect(remaining).toEqual([{ fromId: 'valid1', toId: 'valid2' }]);
    });
  });
});
