import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adoptFactoryRepo, factoryRepoDir, projectRepos } from '../../src/session/factory-repos.js';
import { normalizeProjectPath } from '../../src/session/project-identity.js';
import type { ProjectRecord } from '../../src/types/project.js';

let root: string;
const repo = (...parts: string[]) => { const dir = join(root, ...parts); mkdirSync(join(dir, '.git'), { recursive: true }); return dir; };
const project = (id: string, canonicalPath: string, alternatePaths?: string[]): ProjectRecord =>
  ({ id, name: id, canonicalPath, alternatePaths, createdAt: 0, updatedAt: 0 });

function fakeStore(records: ProjectRecord[]) {
  let saves = 0;
  return {
    get saves() { return saves; },
    getById: (id: string) => records.find(r => r.id === id),
    findByPath: (dir: string) => records.find(r => [r.canonicalPath, ...(r.alternatePaths ?? [])].some(p => normalizeProjectPath(p) === normalizeProjectPath(dir))),
    addDirectory: (id: string, dir: string) => { const r = records.find(x => x.id === id)!; r.alternatePaths = [...(r.alternatePaths ?? []), normalizeProjectPath(dir)]; },
    save: () => { saves++; },
  };
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'factory-repos-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('projectRepos', () => {
  it('lists the folders and their direct subfolders that are repos, skipping plain folders, deeper repos and Helm worktrees', () => {
    const main = repo('main');
    const api = repo('main', 'api');
    repo('main', 'plain', 'deep');
    mkdirSync(join(root, 'main', 'docs'));
    // A worktree: its .git is a file.
    mkdirSync(join(root, 'main.helm-worktrees', 'P-1'), { recursive: true });
    writeFileSync(join(root, 'main.helm-worktrees', 'P-1', '.git'), 'gitdir: x');
    const other = join(root, 'other');
    const web = repo('other', 'web');

    const found = projectRepos(project('p', main, [other, join(root, 'main.helm-worktrees', 'P-1')]));
    expect(found).toEqual([main, api, web]);
  });

  it('offers nothing for a missing folder', () => {
    expect(projectRepos(project('p', join(root, 'gone')))).toEqual([]);
  });
});

describe('adoptFactoryRepo', () => {
  it('registers a subfolder repo as a project folder so members spawned there resolve to the project', () => {
    const main = repo('main');
    const api = repo('main', 'api');
    const store = fakeStore([project('p', main)]);
    expect(adoptFactoryRepo(store, 'p', api)).toBe(normalizeProjectPath(api));
    expect(store.findByPath(api)?.id).toBe('p');
    expect(store.saves).toBe(1);
  });

  it('refuses a path that is not one of the project repos, or that belongs to another project', () => {
    const main = repo('main');
    const outside = repo('elsewhere');
    const api = repo('main', 'api');
    const store = fakeStore([project('p', main), project('q', api)]);
    expect(() => adoptFactoryRepo(store, 'p', outside)).toThrow(/not a git repository in project "p"/);
    expect(() => adoptFactoryRepo(store, 'p', api)).toThrow(/belongs to project "q"/);
  });
});

it('factoryRepoDir falls back to the project folder', () => {
  expect(factoryRepoDir({}, { canonicalPath: 'C:/p' })).toBe('C:/p');
  expect(factoryRepoDir({ repoPath: 'C:/p/api' }, { canonicalPath: 'C:/p' })).toBe('C:/p/api');
});
