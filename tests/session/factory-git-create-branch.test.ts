import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFeatureBranch, currentBranch, localBranches } from '../../src/session/factory-git.js';

const repos: string[] = [];
afterEach(() => { for (const r of repos.splice(0)) rmSync(r, { recursive: true, force: true }); });

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'helm-newbranch-'));
  repos.push(dir);
  const g = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'a');
  g('add', '.'); g('commit', '-qm', 'init');
  return dir;
}

describe('createFeatureBranch', () => {
  it('creates feature/<name> at HEAD without checking it out', async () => {
    const dir = repo();
    expect(await createFeatureBranch(dir, 'voip')).toBe('feature/voip');
    expect(await localBranches(dir)).toContain('feature/voip');
    expect(await currentBranch(dir)).toBe('main');
  });

  it('refuses an existing branch, an invalid name and an empty one', async () => {
    const dir = repo();
    await createFeatureBranch(dir, 'voip');
    await expect(createFeatureBranch(dir, 'voip')).rejects.toThrow('already exists');
    await expect(createFeatureBranch(dir, 'bad..name')).rejects.toThrow('not a valid branch name');
    await expect(createFeatureBranch(dir, '  ')).rejects.toThrow('Enter a branch name');
  });
});
