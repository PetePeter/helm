/**
 * Plan types (P-0038) — Type field, auto-prefixing, MCP exposure.
 * TDD: tests written first, implementation follows.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/session/persistence.js', () => ({
  savePlanFile: vi.fn(),
  deletePlanFile: vi.fn(),
  listPlanFiles: vi.fn(() => []),
  loadPlanFile: vi.fn(() => null),
  loadDependencies: vi.fn(() => []),
  saveDependencies: vi.fn(),
  cleanupOrphanDependencies: vi.fn(() => ({ removed: 0, deps: [] })),
  loadPlanSequences: vi.fn(() => []),
  savePlanSequences: vi.fn(),
}));

import { PlanManager } from '../src/session/plan-manager.js';
import { getDisplayTitle } from '../renderer/types.js';
import * as persistence from '../src/session/persistence.js';

describe('Plan Types (P-0038)', () => {
  let pm: PlanManager;

  beforeEach(() => {
    (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (persistence.savePlanFile as unknown as ReturnType<typeof vi.fn>).mockClear();
    pm = new PlanManager();
  });

  // ─── getDisplayTitle helper ──────────────────────────────

  describe('getDisplayTitle', () => {

    it('does not false-match prefixes in middle of title', () => {
      expect(getDisplayTitle('Bug [B] fixing', 'bug')).toBe('[B] Bug [B] fixing');
      expect(getDisplayTitle('Search [F] for', 'feature')).toBe('[F] Search [F] for');
    });
  });

  // ─── PlanManager.update with type ──────────────────────

  describe('update with type', () => {

    it('clears type by setting to undefined', () => {
      let item = pm.createWithType('/d', 'Task', 'desc', 'bug');
      item = pm.updateWithType(item.id, { type: undefined })!;
      expect(item.type).toBeUndefined();
    });

    it('preserves type when not in update params', () => {
      let item = pm.createWithType('/d', 'Old', 'desc', 'research');
      item = pm.updateWithType(item.id, { title: 'New' })!;
      expect(item.type).toBe('research');
      expect(item.title).toBe('New');
    });
  });

  // ─── Backward compatibility ──────────────────────────────

  describe('backward compatibility', () => {
    it('loads plans without type field from disk', () => {
      const oldItem = {
        id: 'test-id',
        dirPath: '/d',
        title: 'Legacy',
        description: 'Old plan',
        status: 'startable' as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(['legacy.json']);
      (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue(oldItem);

      const pm2 = new PlanManager();
      const item = pm2.getItem('test-id');
      expect(item).not.toBeNull();
      expect(item!.type).toBeUndefined();
    });
  });

  // ─── Persistence round-trip ────────────────────────────

  describe('persistence', () => {
    it('preserves type when saved and loaded', () => {
      const created = pm.createWithType('/projects/backend', 'DB migration', 'Refactor schema', 'feature');

      // Simulate saving and reloading
      const saveCalls = (persistence.savePlanFile as unknown as ReturnType<typeof vi.fn>).mock.calls;
      const lastSavedItem = saveCalls[saveCalls.length - 1][0];

      expect(lastSavedItem.type).toBe('feature');
      expect(lastSavedItem.title).toBe('DB migration');
    });
  });

  // ─── Type validation ────────────────────────────────────

  // ─── Dependencies and status preservation ───────────────

  // ─── Export/Import with type ───────────────────────────
});
