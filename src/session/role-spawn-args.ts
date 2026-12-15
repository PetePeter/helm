/**
 * Spawn-time enforcement of a role's write scope: the lever that does not depend
 * on a hook arriving. Each provider gets what its CLI offers; the hook policy
 * (hooks/factory-role-policy.ts) covers the rest, e.g. a worker's path limit.
 */
import type { RoleDefinition } from '../types/factory.js';
import type { HookProvider } from './hooks/hook-normaliser.js';

/**
 * Extra command-line arguments for a session of `provider` working as `role`.
 * Throws for a restricted role on a tool Helm has neither flags nor hooks for
 * (a plain shell, an API tool): a limit that cannot be applied must not be
 * silently dropped, so the session does not start.
 */
export function roleSpawnArgs(role: RoleDefinition, provider: HookProvider | null): string {
  if (role.write === 'any') return '';
  if (provider === null) {
    throw new Error(`Role "${role.id}" is limited to ${role.write === 'none' ? 'read-only work' : 'its own worktree'}, but Helm cannot confine this CLI type. Use a Claude, Codex or Copilot tool for it.`);
  }
  switch (provider) {
    case 'codex':
      return role.write === 'none' ? '--sandbox read-only' : '--sandbox workspace-write';
    case 'claude':
      return role.write === 'none' ? '--disallowedTools Edit,MultiEdit,Write,NotebookEdit' : '';
    default:
      return '';
  }
}
