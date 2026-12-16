import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADHOC_ROLE_ID, BUILTIN_ROLES, RoleManager } from '../../src/session/role-manager.js';
import { loadRoles, saveRoles } from '../../src/session/role-persistence.js';
import { BUILTIN_ROLE_IDS, type RoleDefinition } from '../../src/types/factory.js';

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

  it('does not let a saved file redefine adhoc, but keeps customised edits to other built-ins', () => {
    const { roles } = manager([
      { id: 'adhoc', name: 'Hacked', skills: [], write: 'none', canSpawn: false, brief: '' },
      { id: 'worker', name: 'Worker', skills: [], write: 'worktree', canSpawn: false, brief: 'custom', customised: true },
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

  it('deletes a custom role, persists, and refuses built-ins and unknown ids', () => {
    const { roles, saved } = manager();
    roles.set({ id: 'tester', name: 'Tester' });
    roles.delete('tester');
    expect(roles.get('tester')).toBeNull();
    expect(saved.at(-1)?.some(r => r.id === 'tester')).toBe(false);
    for (const builtin of BUILTIN_ROLES) expect(() => roles.delete(builtin.id)).toThrow(/built in/);
    expect(() => roles.delete('ghost')).toThrow(/Role not found: ghost/);
    expect(saved).toHaveLength(2);
  });

  it('BUILTIN_ROLE_IDS lists exactly the shipped roles', () => {
    expect([...BUILTIN_ROLE_IDS].sort()).toEqual(BUILTIN_ROLES.map(r => r.id).sort());
  });

  it('returns copies, so a caller cannot edit a role behind the manager', () => {
    const { roles } = manager();
    roles.get('worker')!.write = 'any';
    roles.list().find(r => r.id === 'worker')!.skills.push('x');
    expect(roles.get('worker')).toMatchObject({ write: 'worktree', skills: [] });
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

});

describe('roles.yaml holds only what the user changed (U10)', () => {
  const fileManager = (file: string) => new RoleManager({ initial: loadRoles(file), persist: roles => saveRoles(roles, file) });
  const shipped = (id: string) => BUILTIN_ROLES.find(role => role.id === id)!;

  it('a seeded file with old built-in briefs loads the current shipped briefs', () => {
    const file = join(dir, 'roles.yaml');
    saveRoles(BUILTIN_ROLES.map(role => ({ ...role, brief: `old ${role.id} brief` })), file);
    expect(fileManager(file).list()).toEqual(BUILTIN_ROLES);
  });

  it('a customised built-in survives a reload, and reset brings back the shipped one', () => {
    const file = join(dir, 'roles.yaml');
    fileManager(file).set({ id: 'worker', brief: 'my worker' });
    const reloaded = fileManager(file);
    expect(reloaded.get('worker')).toMatchObject({ brief: 'my worker', customised: true });
    reloaded.delete('worker');
    expect(loadRoles(file)).toEqual([]);
    expect(fileManager(file).get('worker')).toEqual(shipped('worker'));
  });

  it('editing a built-in back to the shipped definition drops it from the file', () => {
    const file = join(dir, 'roles.yaml');
    const roles = fileManager(file);
    roles.set({ id: 'reviewer', brief: 'x' });
    roles.set({ id: 'reviewer', brief: shipped('reviewer').brief });
    expect(roles.get('reviewer')).toEqual(shipped('reviewer'));
    expect(loadRoles(file)).toEqual([]);
  });

  it('a custom role survives, and editing one role persists only that one', () => {
    const file = join(dir, 'roles.yaml');
    const roles = fileManager(file);
    roles.set({ id: 'tester', name: 'Tester', brief: 'test' });
    expect(loadRoles(file).map(role => role.id)).toEqual(['tester']);
    expect(fileManager(file).get('tester')).toMatchObject({ name: 'Tester', brief: 'test' });
  });

  it('an unchanged built-in still cannot be deleted', () => {
    expect(() => fileManager(join(dir, 'roles.yaml')).delete('worker')).toThrow(/built in/);
  });
});

describe('mcpAllow: the foreign MCP tools a restricted role may call', () => {
  const manager = () => new RoleManager({ persist: () => {} });

  it('stores exact names and prefix patterns, keeps them through a patch, and copies them out', () => {
    const roles = manager();
    roles.set({ id: 'researcher', name: 'R', write: 'none', mcpAllow: ['mcp__github__list_issues', 'mcp__docs__*'] });
    roles.set({ id: 'researcher', brief: 'changed' });
    const stored = roles.get('researcher')!;
    expect(stored.mcpAllow).toEqual(['mcp__github__list_issues', 'mcp__docs__*']);
    stored.mcpAllow!.push('mcp__evil__x');
    expect(roles.get('researcher')!.mcpAllow).toHaveLength(2);
    expect(BUILTIN_ROLES.every(role => role.mcpAllow === undefined)).toBe(true);
  });

  it('rejects anything that is not a foreign MCP tool name, and Helm\'s own tools (they are always allowed, not listed)', () => {
    const roles = manager();
    for (const bad of [['*'], ['write_file'], ['mcp__helm__plan_create'], ['mcp__x'], [''], 'mcp__a__b' as never, [3 as never]]) {
      expect(() => roles.set({ id: 'bad', name: 'B', mcpAllow: bad as string[] }), JSON.stringify(bad)).toThrow(/mcpAllow/);
    }
  });

  it('survives roles.yaml', () => {
    const file = join(dir, 'roles.yaml');
    saveRoles([{ id: 'r', name: 'R', skills: [], write: 'none', canSpawn: false, brief: '', mcpAllow: ['mcp__a__b'] }], file);
    expect(loadRoles(file)[0].mcpAllow).toEqual(['mcp__a__b']);
  });
});
