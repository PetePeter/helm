import { describe, expect, it } from 'vitest';
import { statisticsQuery } from '../src/electron/ipc/time-tracking-handlers.js';
import { TimeTracker, type SessionWhere } from '../src/session/time-tracker.js';

const NOW = new Date(2026, 9, 17, 12).getTime();

function tracker(): TimeTracker {
  const sessions: Record<string, SessionWhere> = {
    helm: { projectKey: 'p1', projectName: 'Helm', dir: 'C:/helm', cliType: 'codex' },
    old: { projectKey: 'p2', projectName: 'Other', dir: 'C:/other', cliType: 'retired-cli' },
  };
  const result = new TimeTracker({
    persistence: { append: () => {}, load: () => [], saveBaselines: () => {}, loadBaselines: () => null },
    resolve: id => sessions[id] ?? null,
    now: () => NOW,
  });
  result.recordUser(20, 'helm');
  result.recordAi('helm');
  result.recordTokens('helm', 0);
  result.recordTokens('helm', 1_500);
  result.recordTokens('old', 0);
  result.recordTokens('old', 400);
  result.recordKeys('helm', 7);
  result.recordKeys('old', 2);
  return result;
}

describe('statisticsQuery', () => {

  it('returns project keypress counts without mixing in tokens or time', () => {
    const result = statisticsQuery(tracker(), { view: 'keys', period: 'day', anchor: NOW }, [], id => id) as {
      sheet: { rows: Array<{ projectKey: string; keys: number[] }>; totals: number[] };
    };
    expect(result.sheet.rows.map(row => [row.projectKey, row.keys.reduce((sum, count) => sum + count, 0)]))
      .toEqual([['p1', 7], ['p2', 2]]);
    expect(result.sheet.totals.reduce((sum, count) => sum + count, 0)).toBe(9);
  });
});
