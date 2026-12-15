/**
 * RoleManager — the profile's roles: a job layered on top of a CLI type.
 *
 * A session is CLI type (the engine) + role (the job). `adhoc` is today's
 * behaviour and the default, so a session without a role is exactly what it
 * was before the factory existed. Roles are enforcement data (write scope,
 * spawn right) as much as prompt text: the spawn args, the hook policy and the
 * MCP gates all read them from here.
 */
import { EventEmitter } from 'node:events';
import { ROLE_WRITE_SCOPES, type RoleDefinition } from '../types/factory.js';

export const ADHOC_ROLE_ID = 'adhoc';
/** The root of a factory: its branch is the factory's target branch. */
export const FACTORY_MANAGER_ROLE_ID = 'factory-manager';
export const SEQUENCE_MANAGER_ROLE_ID = 'sequence-manager';
const ROLE_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_BRIEF_CHARS = 4000;

/** Shipped defaults; roles.yaml seeds the same four, and a missing one is restored on load. */
export const BUILTIN_ROLES: readonly RoleDefinition[] = [
  { id: ADHOC_ROLE_ID, name: 'Ad hoc', skills: [], write: 'any', canSpawn: true, brief: '' },
  {
    id: 'factory-manager', name: 'Factory manager', skills: [], write: 'none', canSpawn: true,
    brief: 'You are the manager of a factory: you plan, delegate and review, you never write code yourself. Spawn sequence managers with factory_spawn, check progress with factory_status, and land finished work with factory_merge.',
  },
  {
    id: 'sequence-manager', name: 'Sequence manager', skills: [], write: 'none', canSpawn: true,
    brief: 'You are a sequence manager: you run one stream of work for the factory manager that spawned you. You never write code yourself. Spawn workers and reviewers (only those) with factory_spawn, review what they report, and land finished work with factory_merge.',
  },
  {
    id: 'worker', name: 'Worker', skills: [], write: 'worktree', canSpawn: false,
    brief: 'You are a worker: do the one task you were given, only inside your own worktree, and commit it there. Do not merge, push or manage branches and worktrees; report back to the session that spawned you when you are done.',
  },
  {
    id: 'reviewer', name: 'Reviewer', skills: [], write: 'none', canSpawn: false,
    brief: 'You are a reviewer: read the work you were pointed at and report problems to the session that spawned you. You change nothing.',
  },
];

export interface RoleManagerDeps {
  /** Saved roles; built-ins missing from it are filled in. */
  initial?: readonly RoleDefinition[];
  persist: (roles: RoleDefinition[]) => void;
  /** When given, a role may only list skills this accepts. */
  skillExists?: (skillId: string) => boolean;
}

export class RoleManager extends EventEmitter {
  private readonly roles = new Map<string, RoleDefinition>();

  constructor(private readonly deps: RoleManagerDeps) {
    super();
    for (const builtin of BUILTIN_ROLES) this.roles.set(builtin.id, copy(builtin));
    for (const saved of deps.initial ?? []) {
      // adhoc is the contract that "no role" means "no restriction"; a file cannot redefine it.
      if (saved.id !== ADHOC_ROLE_ID) this.roles.set(saved.id, copy(saved));
    }
  }

  list(): RoleDefinition[] { return [...this.roles.values()].map(copy); }

  get(id: string): RoleDefinition | null {
    const role = this.roles.get(id);
    return role ? copy(role) : null;
  }

  /** The role a session id points at; no id means adhoc. Unknown ids throw. */
  resolve(id: string | undefined): RoleDefinition {
    const role = this.get(id ?? ADHOC_ROLE_ID);
    if (!role) throw new Error(`Unknown role: ${id}. Known roles: ${[...this.roles.keys()].join(', ')}`);
    return role;
  }

  /** Create or replace a role. Validation failures throw and change nothing. */
  set(input: Partial<RoleDefinition> & { id: string }): RoleDefinition {
    if (input.id === ADHOC_ROLE_ID) throw new Error('The adhoc role is built in and cannot be changed');
    const existing = this.roles.get(input.id);
    const role = this.validated({
      id: input.id,
      name: input.name ?? existing?.name ?? input.id,
      skills: input.skills ?? existing?.skills ?? [],
      write: input.write ?? existing?.write ?? 'none',
      canSpawn: input.canSpawn ?? existing?.canSpawn ?? false,
      brief: input.brief ?? existing?.brief ?? '',
    });
    this.roles.set(role.id, role);
    this.deps.persist(this.list());
    this.emit('changed', this.list());
    return copy(role);
  }

  private validated(role: RoleDefinition): RoleDefinition {
    if (!ROLE_ID.test(role.id)) throw new Error('Role id must be lowercase letters, digits, - or _, starting with a letter (max 32)');
    const name = typeof role.name === 'string' ? role.name.trim() : '';
    if (!name) throw new Error('Role name is required');
    if (!ROLE_WRITE_SCOPES.includes(role.write)) throw new Error(`write must be one of: ${ROLE_WRITE_SCOPES.join(', ')}`);
    if (typeof role.canSpawn !== 'boolean') throw new Error('canSpawn must be a boolean');
    if (typeof role.brief !== 'string' || role.brief.length > MAX_BRIEF_CHARS) throw new Error(`brief must be text of at most ${MAX_BRIEF_CHARS} characters`);
    if (!Array.isArray(role.skills) || role.skills.some(skill => typeof skill !== 'string' || !skill)) throw new Error('skills must be a list of skill ids');
    const unknown = role.skills.find(skill => this.deps.skillExists && !this.deps.skillExists(skill));
    if (unknown) throw new Error(`Unknown skill: ${unknown}`);
    return { ...role, name, skills: [...new Set(role.skills)] };
  }
}

function copy(role: RoleDefinition): RoleDefinition {
  return { ...role, skills: [...role.skills] };
}

/**
 * The text a role-spawned session starts with: the brief, then its skills. The
 * adhoc role adds nothing, so adhoc spawns are byte-identical to before.
 */
export function renderRoleBrief(role: RoleDefinition): string {
  if (role.id === ADHOC_ROLE_ID) return '';
  const parts = [`[HELM_ROLE ${role.id}] ${role.brief}`.trim()];
  if (role.skills.length > 0) parts.push(`Load these skills first (skill_get): ${role.skills.join(', ')}.`);
  return parts.join('\n');
}
