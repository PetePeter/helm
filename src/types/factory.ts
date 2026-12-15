/**
 * Software Factory types — roles layered on CLI types, and factory instances.
 * See docs/software-factory.md.
 */

/** How far a role may write: nowhere, only inside its own worktree, or anywhere. */
export const ROLE_WRITE_SCOPES = ['none', 'worktree', 'any'] as const;
export type RoleWriteScope = typeof ROLE_WRITE_SCOPES[number];

export interface RoleDefinition {
  /** Stable lowercase id; what a session's `factoryRoleId` stores. */
  id: string;
  name: string;
  /** Skill ids the role's brief points the session at. */
  skills: string[];
  write: RoleWriteScope;
  /** May this role create further sessions (session_create / factory_spawn)? */
  canSpawn: boolean;
  /** Text injected at the start of every session spawned with the role. */
  brief: string;
}

/**
 * A Factory is an INSTANCE: one manager with its workers, working a project toward
 * a target branch. A project can run many at once. A session belongs to at most
 * one (`SessionInfo.factoryId`); adhoc sessions belong to none.
 */
export interface Factory {
  id: string;
  projectId: string;
  name: string;
  /** Branch workers' worktrees are cut from and merged back onto. */
  targetBranch: string;
  /** Cap on workers running at once in this factory. */
  maxWorkers: number;
  /** After a successful merge, Helm pushes targetBranch upstream. Only Helm ever pushes. */
  pushToRemote: boolean;
}

export const DEFAULT_MAX_WORKERS = 3;
export const MAX_FACTORY_WORKERS = 16;
