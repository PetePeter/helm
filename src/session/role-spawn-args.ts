/**
 * Spawn-time enforcement of a role's write scope: the lever that does not depend
 * on a hook arriving. Each provider gets what its CLI offers; the hook policy
 * (hooks/factory-role-policy.ts) covers the rest, e.g. a worker's path limit.
 */
import type { RoleDefinition } from '../types/factory.js';
import type { HookProvider } from './hooks/hook-normaliser.js';

/**
 * Extra command-line arguments for a session of `provider` working as `role`. `writableDirs` are the
 * extra directories a write:worktree session must be able to write (see worktreeWritableGitDirs).
 * Throws for a restricted role on a tool Helm has neither flags nor hooks for
 * (a plain shell, an API tool): a limit that cannot be applied must not be
 * silently dropped, so the session does not start.
 */
export function roleSpawnArgs(role: RoleDefinition, provider: HookProvider | null, writableDirs: readonly string[] = []): string {
  if (role.write === 'any') return '';
  if (provider === null) {
    throw new Error(`Role "${role.id}" is limited to ${role.write === 'none' ? 'read-only work' : 'its own worktree'}, but Helm cannot confine this CLI type. Use a Claude, Codex or Copilot tool for it.`);
  }
  switch (provider) {
    case 'codex':
      // A worktree's git metadata lives outside it, so a worker's commit needs those dirs writable too.
      return role.write === 'none'
        ? '--sandbox read-only'
        : ['--sandbox workspace-write', ...writableDirs.map(dir => `--add-dir "${dir}"`)].join(' ');
    case 'claude':
      return role.write === 'none' ? '--disallowedTools Edit,MultiEdit,Write,NotebookEdit' : '';
    default:
      return '';
  }
}
