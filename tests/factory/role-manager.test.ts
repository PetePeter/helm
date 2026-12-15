import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADHOC_ROLE_ID, BUILTIN_ROLES, RoleManager, renderRoleBrief } from '../../src/session/role-manager.js';
import { loadRoles, saveRoles } from '../../src/session/role-persistence.js';
import type { RoleDefinition } from '../../src/types/factory.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helm-roles-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function manager(initial: RoleDefinition[] = [], skills?: string[]) {
  const saved: RoleDefinition[][] = [];
  const roles = new RoleManager({
    initial,
    persist: list => saved.push(list),
    ...(skills ? { skillExists: (id: string) => skills.includes(id) } : {}),
  });
  return { roles, saved };
}

describe('RoleManager', () => {
  it('ships adhoc as unrestricted and the factory roles with their enforcement shape', () => {
    const { roles } = manager();
    expect(roles.resolve(undefined)).toMatchObject({ id: 'adhoc', write: 'any', canSpawn: true });
    expect(roles.get('factory-manager')).toMatchObject({ write: 'none', canSpawn: true });
    expect(roles.get('worker')).toMatchObject({ write: 'worktree', canSpawn: false });
    expect(roles.get('reviewer')).toMatchObject({ write: 'none', canSpawn: false });
  });

  it('does not let a saved file redefine adhoc, but keeps edits to other built-ins', () => {
    const { roles } = manager([
      { id: 'adhoc', name: 'Hacked', skills: [], write: 'none', canSpawn: false, brief: '' },
      { id: 'worker', name: 'Worker', skills: [], write: 'worktree', canSpawn: false, brief: 'custom' },
    ]);
    expect(roles.get('adhoc')).toMatchObject({ write: 'any', canSpawn: true });
    expect(roles.get('worker')?.brief).toBe('custom');
  });

  it('refuses to change adhoc and to invent an unknown role id at spawn', () => {
    const { roles } = manager();
    expect(() => roles.set({ id: 'adhoc', write: 'none' })).toThrow(/adhoc/);
    expect(() => roles.resolve('janitor')).toThrow(/Unknown role: janitor/);
  });

  it('creates a role with safe defaults and patches only the given fields afterwards', () => {
    const { roles, saved } = manager();
    expect(roles.set({ id: 'tester', name: 'Tester' })).toMatchObject({ write: 'none', canSpawn: false });
    roles.set({ id: 'tester', write: 'worktree' });
    expect(roles.get('tester')).toMatchObject({ name: 'Tester', write: 'worktree', canSpawn: false });
    expect(saved).toHaveLength(2);
  });

  it('rejects invalid input without persisting', () => {
    const { roles, saved } = manager([], ['known']);
    expect(() => roles.set({ id: 'Bad Id' })).toThrow(/Role id/);
    expect(() => roles.set({ id: 'x', write: 'everywhere' as never })).toThrow(/write must be/);
    expect(() => roles.set({ id: 'x', skills: ['missing'] })).toThrow(/Unknown skill: missing/);
    expect(() => roles.set({ id: 'x', brief: 'a'.repeat(4001) })).toThrow(/brief/);
    expect(saved).toHaveLength(0);
    expect(roles.set({ id: 'x', skills: ['known', 'known'] }).skills).toEqual(['known']);
  });

  it('returns copies, so a caller cannot edit a role behind the manager', () => {
    const { roles } = manager();
    roles.get('worker')!.write = 'any';
    roles.list().find(r => r.id === 'worker')!.skills.push('x');
    expect(roles.get('worker')).toMatchObject({ write: 'worktree', skills: [] });
  });
});

describe('renderRoleBrief', () => {
  it('adds nothing for adhoc so adhoc spawns are unchanged', () => {
    expect(renderRoleBrief(BUILTIN_ROLES.find(r => r.id === ADHOC_ROLE_ID)!)).toBe('');
  });

  it('tags the brief with the role and points at its skills', () => {
    const text = renderRoleBrief({ id: 'worker', name: 'W', skills: ['a', 'b'], write: 'worktree', canSpawn: false, brief: 'Do it.' });
    expect(text).toContain('[HELM_ROLE worker] Do it.');
    expect(text).toContain('skill_get): a, b');
  });
});

describe('role persistence', () => {
  it('round-trips roles and drops malformed entries', () => {
    const file = join(dir, 'roles.yaml');
    saveRoles([{ id: 'tester', name: 'T', skills: ['s'], write: 'none', canSpawn: false, brief: 'b' }], file);
    expect(loadRoles(file)).toHaveLength(1);
    writeFileSync(file, 'roles:\n  - id: ok\n    name: O\n    skills: []\n    write: none\n    canSpawn: false\n    brief: ""\n  - id: bad\n    write: sideways\n');
    expect(loadRoles(file).map(r => r.id)).toEqual(['ok']);
    expect(loadRoles(join(dir, 'missing.yaml'))).toEqual([]);
  });

  it('keeps the shipped roles.yaml in step with the built-in roles', () => {
    expect(loadRoles(join(process.cwd(), 'src', 'config', 'roles.yaml'))).toEqual(BUILTIN_ROLES);
  });
});
