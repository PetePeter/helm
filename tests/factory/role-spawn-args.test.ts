import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../../src/session/role-manager.js';
import { roleSpawnArgs } from '../../src/session/role-spawn-args.js';

const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;

describe('roleSpawnArgs', () => {
  it('sandboxes codex per write scope', () => {
    expect(roleSpawnArgs(role('reviewer'), 'codex')).toBe('--sandbox read-only');
    expect(roleSpawnArgs(role('factory-manager'), 'codex')).toBe('--sandbox read-only');
    expect(roleSpawnArgs(role('worker'), 'codex')).toBe('--sandbox workspace-write');
  });

  it('lets a sandboxed codex worker write the git dirs a worktree commit needs, and nothing else gets them', () => {
    const dirs = ['/m/.git/worktrees/w', '/m/.git/objects', '/m/.git/refs', '/m/.git/logs'];
    expect(roleSpawnArgs(role('worker'), 'codex', dirs))
      .toBe('--sandbox workspace-write --add-dir "/m/.git/worktrees/w" --add-dir "/m/.git/objects" --add-dir "/m/.git/refs" --add-dir "/m/.git/logs"');
    expect(roleSpawnArgs(role('reviewer'), 'codex', dirs)).toBe('--sandbox read-only');
    expect(roleSpawnArgs(role('worker'), 'claude', dirs)).toBe('');
  });

  it('takes the file-writing tools away from a write:none claude, and leaves a worker to the hook policy', () => {
    expect(roleSpawnArgs(role('factory-manager'), 'claude')).toBe('--disallowedTools Edit,MultiEdit,Write,NotebookEdit');
    expect(roleSpawnArgs(role('worker'), 'claude')).toBe('');
  });

  it('adds nothing for adhoc or any write scope, on any provider', () => {
    for (const provider of ['claude', 'codex', 'copilot', null] as const) {
      expect(roleSpawnArgs(role('adhoc'), provider)).toBe('');
    }
  });

  it('leaves copilot to the hook policy, which its hooks cover', () => {
    expect(roleSpawnArgs(role('worker'), 'copilot')).toBe('');
  });

  it('refuses a restricted role on a tool Helm cannot confine (no provider, no hooks)', () => {
    expect(() => roleSpawnArgs(role('worker'), null)).toThrow(/cannot confine/);
    expect(() => roleSpawnArgs(role('factory-manager'), null)).toThrow(/cannot confine/);
  });
});
