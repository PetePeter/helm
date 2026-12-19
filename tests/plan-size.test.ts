/**
 * Plan t-shirt sizing: persisted on create/update, cleared by null, validated at the MCP boundary.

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
  loadPlanContexts: vi.fn(() => []),
  savePlanContexts: vi.fn(),
  loadPlanContextBindings: vi.fn(() => []),
  savePlanContextBindings: vi.fn(),
}));

import { PlanManager } from '../src/session/plan-manager.js';
import * as persistence from '../src/session/persistence.js';

import { asPlanSizeOrNull } from '../src/mcp/tools/validation.js';

describe('plan size', () => {
  let pm: PlanManager;

  beforeEach(() => {
    (persistence.savePlanFile as unknown as ReturnType<typeof vi.fn>).mockClear();
    pm = new PlanManager();
  });

  it('is stored on create and absent when not given', () => {
    expect(pm.createWithType('/p', 'Sized', 'd', 'feature', false, false, 'L').size).toBe('L');
    expect('size' in pm.createWithType('/p', 'Unsized', 'd')).toBe(false);
  });

  it('changes and clears on update, and survives updates that omit it', () => {
    const item = pm.createWithType('/p', 'A', 'd', undefined, false, false, 'S');
    expect(pm.updateWithType(item.id, { size: 'XL' })?.size).toBe('XL');
    expect(pm.updateWithType(item.id, { title: 'B' })?.size).toBe('XL');
    expect('size' in pm.updateWithType(item.id, { size: undefined })!).toBe(false);
  });

  it('carries through suggested plans', () => {
    expect(pm.createSuggested('/p', 'Idea', 'd', undefined, undefined, false, false, 'M').size).toBe('M');
  });

  it('MCP validator accepts the four sizes and null, rejects anything else', () => {
    for (const size of ['S', 'M', 'L', 'XL']) expect(asPlanSizeOrNull(size)).toBe(size);
    expect(asPlanSizeOrNull(null)).toBeNull();
    for (const bad of ['XS', 's', 'huge', 3, undefined]) expect(() => asPlanSizeOrNull(bad)).toThrow(/size must be one of S, M, L, XL/);
  });
});
