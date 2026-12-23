/**
 * Session row declutter rules: which single status icon wins and which chips
 * a row may show. Pure logic, so no component is mounted.
 */
import { describe, it, expect } from 'vitest';
import { planRowChips, ROW_CHIP_MAX } from '../renderer/session-row';

describe('planRowChips', () => {

  it('never shows more than the budget: the last slot becomes a +N summary of the overflow', () => {
    const plan = planRowChips({ notifications: true, unread: true, todos: true, artifacts: true });
    expect(plan.shown).toEqual(['notifications']);
    expect(plan.overflow).toEqual(['unread', 'todos', 'artifacts']);
    // One real chip + the +N chip = the budget.
    expect(plan.shown.length + 1).toBe(ROW_CHIP_MAX);
  });
});
