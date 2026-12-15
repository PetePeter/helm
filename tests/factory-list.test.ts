import { describe, expect, it } from 'vitest';
import type { Session } from '../renderer/state.js';
import { applySessionListFilter, buildFactoryGroups, factoryGroupKey } from '../renderer/factory/factory-list.js';
import { buildFlatNavList, buildSessionGroups } from '../renderer/session-groups.js';
import type { RuntimeGroup } from '../src/types/runtime-group.js';
import { factory, member, sampleTree } from './factory-test-data.js';

const TREE_IDS = ['fm', 'sm-a', 'w1', 'r1', 'sm-b', 'w2', 'adhoc'];

function session(id: string, workingDir = 'X:/repo'): Session {
  return { id, name: `live-${id}`, cliType: 'claude', processId: 1, workingDir };
}

const liveTree = TREE_IDS.map(id => session(id));
const prefs = { order: [], collapsed: [] };

describe('buildFactoryGroups', () => {
  it('lists live members in tree order with their depth and role', () => {
    const [group] = buildFactoryGroups([factory('f1', sampleTree())], liveTree, new Set(), new Set());
    expect(group).toMatchObject({ dirPath: 'factory:f1', kind: 'factory', groupId: 'f1', displayName: 'factory-f1', collapsed: false });
    expect(group!.sessions.map(s => s.id)).toEqual(TREE_IDS);
    const rows = group!.factory.rows;
    expect([...rows].map(([id, row]) => [id, row.depth])).toEqual([
      ['fm', 0], ['sm-a', 1], ['w1', 2], ['r1', 2], ['sm-b', 1], ['w2', 2], ['adhoc', 0],
    ]);
    expect(rows.get('adhoc')!.role.tag).toBe('ADHOC');
    expect(rows.get('sm-a')!.role.opensChat).toBe(true);
    expect(rows.get('w1')!.role.opensChat).toBe(false);
  });

  it('drops a collapsed manager subtree', () => {
    const [group] = buildFactoryGroups([factory('f1', sampleTree())], liveTree, new Set(), new Set(['sm-a']));
    expect(group!.sessions.map(s => s.id)).toEqual(['fm', 'sm-a', 'sm-b', 'w2', 'adhoc']);
    expect(group!.factory.rows.get('sm-a')).toMatchObject({ collapsed: true, hiddenCount: 2 });
  });

  it('skips a member with no live session but keeps its children', () => {
    const [group] = buildFactoryGroups([factory('f1', sampleTree())], liveTree.filter(s => s.id !== 'sm-a'), new Set(), new Set());
    expect(group!.sessions.map(s => s.id)).toEqual(['fm', 'w1', 'r1', 'sm-b', 'w2', 'adhoc']);
  });

  it('carries the role-enforcement warning', () => {
    const tree = [member('fm', 'factory-manager', [member('w1', 'worker', [], { roleEnforcement: 'partial' })])];
    const [group] = buildFactoryGroups([factory('f1', tree)], liveTree, new Set(), new Set());
    expect(group!.factory.rows.get('w1')!.enforcement).toBe('partial');
    expect(group!.factory.rows.get('fm')!.enforcement).toBeUndefined();
  });

  it('shows the pending reminder only while the factory is collapsed', () => {
    const pending = { sessionId: 'sm-a', roleId: 'sequence-manager', question: 'Merge now?', at: 1 };
    const f = factory('f1', sampleTree(), { asks: [pending] });
    const [expanded] = buildFactoryGroups([f], liveTree, new Set(), new Set());
    expect(expanded!.factory.pending).toBeNull();
    const [collapsed] = buildFactoryGroups([f], liveTree, new Set([factoryGroupKey('f1')]), new Set());
    expect(collapsed!.collapsed).toBe(true);
    expect(collapsed!.factory.pending).toMatchObject({ sessionId: 'sm-a', who: 'live-sm-a', question: 'Merge now?', askerLive: true });
  });

  it('has no reminder on a collapsed factory nobody is waiting on', () => {
    const [group] = buildFactoryGroups([factory('f1', sampleTree())], liveTree, new Set([factoryGroupKey('f1')]), new Set());
    expect(group!.factory.pending).toBeNull();
  });
});

describe('factory groups in the session list', () => {
  const normal = session('n1', 'X:/other');
  const all = [...liveTree, normal];
  const runtime: RuntimeGroup[] = [{ id: 'rg', name: 'Mine', sessionIds: ['w1', 'n1'], collapsed: false, createdAt: 1, updatedAt: 1 }];
  const tree = { factories: [factory('f1', sampleTree())], collapsedMembers: new Set<string>() };

  it('moves members out of folder and runtime groups so nothing shows twice', () => {
    const groups = buildSessionGroups(all, id => all.find(s => s.id === id)!.workingDir, prefs, runtime, tree);
    expect(groups.map(g => [g.kind, g.sessions.map(s => s.id)])).toEqual([
      ['factory', TREE_IDS],
      ['runtime', ['n1']],
    ]);
  });

  it('nav walks the factory header then its visible rows; a collapsed factory has the header only', () => {
    const getDir = (id: string) => all.find(s => s.id === id)!.workingDir;
    const expanded = buildFlatNavList(buildSessionGroups(all, getDir, prefs, [], {
      ...tree, collapsedMembers: new Set(['sm-a']),
    }));
    expect(expanded.slice(0, 6).map(item => `${item.type}:${item.id}`)).toEqual([
      'group-header:factory:f1', 'session-card:fm', 'session-card:sm-a', 'session-card:sm-b', 'session-card:w2', 'session-card:adhoc',
    ]);
    const collapsed = buildFlatNavList(buildSessionGroups(all, getDir, { order: [], collapsed: ['factory:f1'] }, [], tree));
    expect(collapsed.map(item => `${item.type}:${item.id}`)).toEqual([
      'group-header:factory:f1', 'group-header:X:/other', 'session-card:n1',
    ]);
  });

  it('keeps a factory header even with no live member', () => {
    const groups = buildSessionGroups([normal], () => 'X:/other', prefs, [], tree);
    expect(buildFlatNavList(groups)[0]).toMatchObject({ type: 'group-header', id: 'factory:f1' });
  });

  it('filters All | Factory | Normal', () => {
    const groups = buildSessionGroups(all, id => all.find(s => s.id === id)!.workingDir, prefs, [], tree);
    expect(applySessionListFilter(groups, 'all').map(g => g.kind)).toEqual(['factory', 'directory']);
    expect(applySessionListFilter(groups, 'factory').map(g => g.kind)).toEqual(['factory']);
    expect(applySessionListFilter(groups, 'normal').flatMap(g => g.sessions.map(s => s.id))).toEqual(['n1']);
  });
});
