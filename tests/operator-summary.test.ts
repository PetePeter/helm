/**
 * operatorSummary / withoutOperator — the sidebar's pinned Helm section.
 */
import { describe, it, expect } from 'vitest';
import { buildFlatNavList, buildSessionGroups, findNavIndexBySessionId } from '../renderer/session-groups';

const worker = { id: 'w1', name: 'worker', cliType: 'claude-code', workingDir: 'X:/a' } as any;
const operator = { id: 'op', name: 'Helm', cliType: 'claude-code', workingDir: 'X:/a', role: 'operator' } as any;

describe('withoutOperator', () => {

  it('stays out even when a custom group still lists its id', () => {
    const runtime = [{ id: 'rg', name: 'Mine', sessionIds: ['op', 'w1'], collapsed: false }] as any;
    const groups = buildSessionGroups([worker, operator], () => 'X:/a', { order: [], collapsed: [] }, runtime);
    expect(groups.flatMap(g => g.sessions).map(s => s.id)).toEqual(['w1']);
  });
});

describe('operator as a gamepad nav target', () => {
  it('is the pinned first nav item and found by session id', () => {
    const groups = buildSessionGroups([worker, operator], () => 'X:/a', { order: [], collapsed: [] }, []);
    const nav = buildFlatNavList(groups, 'op');
    expect(nav[0]).toEqual({ type: 'operator', id: 'op', groupIndex: -1 });
    expect(nav.map(item => item.type)).toEqual(['operator', 'group-header', 'session-card']);
    expect(findNavIndexBySessionId(nav, 'op')).toBe(0);
  });
});
