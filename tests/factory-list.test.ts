import { describe, expect, it } from 'vitest';
import type { Session } from '../renderer/state.js';
import { buildFactoryGroups } from '../renderer/factory/factory-list.js';
import { buildFlatNavList, buildSessionGroups } from '../renderer/session-groups.js';
import type { RuntimeGroup } from '../src/types/runtime-group.js';
import { factory, sampleTree } from './factory-test-data.js';

const TREE_IDS = ['fm', 'sm-a', 'w1', 'r1', 'sm-b', 'w2', 'adhoc'];

function session(id: string, workingDir = 'X:/repo'): Session {
  return { id, name: `live-${id}`, cliType: 'claude', processId: 1, workingDir };
}

const liveTree = TREE_IDS.map(id => session(id));
const prefs = { order: [], collapsed: [] };

describe('buildFactoryGroups', () => {
  it('skips a member with no live session but keeps its children', () => {
    const [group] = buildFactoryGroups([factory('f1', sampleTree())], liveTree.filter(s => s.id !== 'sm-a'), new Set(), new Set());
    expect(group!.sessions.map(s => s.id)).toEqual(['fm', 'w1', 'r1', 'sm-b', 'w2', 'adhoc']);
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
});
