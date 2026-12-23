import { describe, expect, it } from 'vitest';
import { buildTimesheetChartModel, buildTokenChartModel } from '../src/session/chart-model.js';
import type { Timesheet, TokenSheet } from '../src/session/time-tracker.js';

const DAY0 = new Date(2026, 8, 28).getTime();
const DAY = 86_400_000;

describe('ChartModel builders', () => {
  it('charts only the AI multiplier and tokens, clipping future columns', () => {
    const sheet: Timesheet = {
      columns: [DAY0, DAY0 + DAY, DAY0 + DAY * 2, DAY0 + DAY * 3],
      rows: [],
      totals: { user: [5, 0, 10, 8], ai: [10, 2, 15, 4], tokens: [10, 20, 30, 40] },
    };

    const model = buildTimesheetChartModel(sheet, 'day', DAY0 + DAY * 2);

    expect(model.columns).toEqual(sheet.columns.slice(0, 3));
    expect(model.labels).toHaveLength(3);
    expect(model.series.map(({ key, type, axis, values }) => ({ key, type, axis, values }))).toEqual([
      { key: 'multiplier', type: 'line', axis: 'multiplier', values: [2, 0, 1.5] },
      { key: 'tokens', type: 'bar', axis: 'tokens', values: [10, 20, 30] },
    ]);
  });

  it('resolves palette collisions uniquely and consistently for CLI keys', () => {
    const collidingRows = [
      { cliType: 'test-3', label: 'Test 3', tokens: [10] },
      { cliType: 'test-4', label: 'Test 4', tokens: [20] },
    ];
    const sheet: TokenSheet = { columns: [DAY0], rows: collidingRows, totals: [30] };
    const reversed: TokenSheet = { ...sheet, rows: [...collidingRows].reverse() };
    const colors = (rows: TokenSheet) => Object.fromEntries(
      buildTokenChartModel(rows, 'day', DAY0).series.map(({ key, color }) => [key, color]),
    );

    const assigned = colors(sheet);
    expect(new Set(Object.values(assigned)).size).toBe(2);
    expect(colors(reversed)).toEqual(assigned);
  });
});

