/**
 * How much of a restricted role a CLI type can actually enforce, as a capability the backend
 * REPORTS rather than a gate it applies: a role on a CLI that cannot enforce it still starts, and
 * the UI warns. See docs/software-factory.md ("Enforcement level").
 *
 * Derived from what the CLI offers, never from its name: the write-path, git and shell rules run as
 * PreToolUse hooks, so they need the CLI to support hooks AND the hooks to be installed in its config
 * home. Hooks are a role's only limit: Helm passes no sandbox or permissions file.
 */
import type { EnforcementLevel, RoleDefinition, RoleEnforcement } from '../types/factory.js';

export interface EnforcementCapabilities {
  /** The CLI has a hook mechanism Helm drives (a provider could be resolved for the type). */
  hooksSupported: boolean;
  /** Its hooks are installed, so the path and git gate runs on every tool call. */
  hooksInstalled: boolean;
}

export function deriveRoleEnforcement(role: Pick<RoleDefinition, 'id' | 'write'>, caps: EnforcementCapabilities): RoleEnforcement {
  if (role.write === 'any') return { level: 'full', reason: 'This role has no write limit to enforce.' };
  if (caps.hooksInstalled) return { level: 'full', reason: 'Hooks are installed: path, git and write rules run on every tool call.' };
  return {
    level: 'none',
    reason: caps.hooksSupported
      ? 'Hooks are not installed (Settings > Hooks): the role is advice only.'
      : 'This CLI has no hooks Helm can use: the role is advice only.',
  };
}

/**
 * A role that writes but spawns nobody (a worker) works a plan on its own branch in its own Helm
 * worktree. Its write scope only limits WHERE else it may write: a worker widened to `any` still
 * gets a worktree, counts against the worker caps, and claims its plan.
 */
export function ownsWorktree(role: Pick<RoleDefinition, 'write' | 'canSpawn'>): boolean {
  return role.write !== 'none' && !role.canSpawn;
}

/** The level a session records: only a limited one is worth a flag. */
export function recordedEnforcement(enforcement: RoleEnforcement): Exclude<EnforcementLevel, 'full'> | undefined {
  return enforcement.level === 'full' ? undefined : enforcement.level;
}

/** The one wording for a weakly enforced role: session_create, factory_spawn and the New session dialog all show it. */
export function roleEnforcementWarning(toolName: string, roleName: string, enforcement: { level: 'partial' | 'none'; reason: string }): string {
  const reason = enforcement.reason.trim().replace(/\.?$/, '.');
  return enforcement.level === 'partial'
    ? `${toolName} enforces the ${roleName} role only partly: ${reason} The session starts; only the lever in force stops writes outside the role's limit.`
    : `${toolName} cannot enforce the ${roleName} role at all: ${reason} The session starts with the role's brief only; nothing stops it from writing.`;
}

/**
 * Why session_create (and so the New session dialog) cannot start a role, or null when it can.
 * One rule for both: the service throws `error`, the dialog disables the role and shows `hint`.
 */
export function sessionCreateRoleBlock(role: Pick<RoleDefinition, 'id' | 'write' | 'canSpawn'>): { error: string; hint: string } | null {
  // A worktree role works in its own git worktree, and only factory_spawn makes one.
  if (ownsWorktree(role)) {
    return {
      error: `Role "${role.id}" works inside its own git worktree: spawn it with factory_spawn, not session_create.`,
      hint: 'Started by a sequence manager (factory_spawn).',
    };
  }
  return null;
}
