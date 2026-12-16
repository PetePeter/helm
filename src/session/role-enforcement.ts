/**
 * How much of a restricted role a CLI type can actually enforce, as a capability the backend
 * REPORTS rather than a gate it applies: a role on a CLI that cannot enforce it still starts, and
 * the UI warns. See docs/software-factory.md ("Enforcement level").
 *
 * Derived from what the CLI offers, never from its name:
 *  - hooks: the write-path, git and shell rules run as PreToolUse hooks, so they need the CLI to
 *    support hooks AND the hooks to be installed in its config home;
 *  - spawn confinement: arguments Helm can pass (a sandbox, a permissions file) that limit file
 *    writes with no hook involved.
 */
import type { EnforcementLevel, RoleDefinition, RoleEnforcement } from '../types/factory.js';

export interface EnforcementCapabilities {
  /** The CLI has a hook mechanism Helm drives (a provider could be resolved for the type). */
  hooksSupported: boolean;
  /** Its hooks are installed, so the path and git gate runs on every tool call. */
  hooksInstalled: boolean;
  /** Helm can pass arguments that confine file writes for this CLI (see spawnConfinement). */
  spawnConfinement: boolean;
  /** A flag in the CLI type's own command line that lifts its sandbox or approval gate (--yolo, ...): the role confines nothing. */
  bypassFlag?: string;
}

export function deriveRoleEnforcement(role: Pick<RoleDefinition, 'id' | 'write'>, caps: EnforcementCapabilities): RoleEnforcement {
  if (role.write === 'any') return { level: 'full', reason: 'This role has no write limit to enforce.' };
  if (caps.bypassFlag) return { level: 'none', reason: `CLI type runs with ${caps.bypassFlag}` };
  if (caps.hooksInstalled) {
    return {
      level: 'full',
      reason: caps.spawnConfinement
        ? 'Hooks are installed and spawn arguments confine writes: path, git and write rules run on every tool call.'
        : 'Hooks are installed: path, git and write rules run on every tool call.',
    };
  }
  if (caps.spawnConfinement) {
    return {
      level: 'partial',
      reason: caps.hooksSupported
        ? 'Hooks are not installed (Settings > Hooks): spawn arguments still confine file writes, but raw git push/worktree/branch rules and the worktree path rule are not enforced.'
        : 'This CLI has no hooks: spawn arguments still confine file writes, but raw git push/worktree/branch rules are not enforced.',
    };
  }
  return {
    level: 'none',
    reason: caps.hooksSupported
      ? 'Hooks are not installed (Settings > Hooks) and Helm has no spawn arguments for this CLI: the role is advice only.'
      : 'This CLI has neither hooks nor spawn arguments Helm can use: the role is advice only.',
  };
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
export function sessionCreateRoleBlock(role: Pick<RoleDefinition, 'id' | 'write'>): { error: string; hint: string } | null {
  // A worktree role writes only inside its own git worktree, and only factory_spawn makes one.
  if (role.write === 'worktree') {
    return {
      error: `Role "${role.id}" works inside its own git worktree: spawn it with factory_spawn, not session_create.`,
      hint: 'Started by a sequence manager (factory_spawn).',
    };
  }
  return null;
}
