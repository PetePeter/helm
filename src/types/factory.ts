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
