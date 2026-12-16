import { describe, expect, it } from 'vitest';
import { sortByName } from '../renderer/utils/sort-by-name.js';
import { groupDirsByProject } from '../renderer/utils/dir-picker-model.js';

describe('sortByName', () => {
  it('orders case-insensitively with natural numbers and leaves the input alone', () => {
    const input = [{ name: 'beta' }, { name: 'Alpha' }, { name: 'p10' }, { name: 'p2' }];
    expect(sortByName(input).map(p => p.name)).toEqual(['Alpha', 'beta', 'p2', 'p10']);
    expect(input[0].name).toBe('beta');
  });

  it('dir picker project groups are alphabetical, Other last', () => {
    const groups = groupDirsByProject([
      { path: '/z', name: 'z', projectId: 'z', projectName: 'Zeta' },
      { path: '/o', name: 'o' },
      { path: '/a', name: 'a', projectId: 'a', projectName: 'alpha' },
    ] as never);
    expect(groups!.map(g => g.title)).toEqual(['alpha', 'Zeta', 'Other']);
  });
});
