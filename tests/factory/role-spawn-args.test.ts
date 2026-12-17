import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../../src/session/role-manager.js';
import { CODEX_ROLE_ARGS, roleSpawnArgs, splitArgs } from '../../src/session/role-spawn-args.js';

const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;

describe('roleSpawnArgs', () => {
  // Hooks are a role's only limit; nobody answers a prompt in a factory session, and codex's sandbox blocked ssh.
  it('runs every codex factory role unattended, with no sandbox and Helm tools pre-approved', () => {
    for (const roleId of ['worker', 'reviewer', 'factory-manager', 'sequence-manager']) {
      const args = splitArgs(roleSpawnArgs(role(roleId), 'codex'));
      expect(args).toEqual(['-c', 'sandbox_mode=danger-full-access', '-c', 'approval_policy=never', '-c', 'mcp_servers.helm.default_tools_approval_mode=approve']);
    }
  });

  it('adds nothing for an ad hoc session or a non-codex CLI (no --add-dir: codex resume refuses it)', () => {
    expect(roleSpawnArgs(role('adhoc'), 'codex')).toBe('');
    for (const provider of ['claude', 'copilot', null] as const) expect(roleSpawnArgs(role('worker'), provider)).toBe('');
    expect(CODEX_ROLE_ARGS).not.toContain('--add-dir');
  });
});

describe('splitArgs', () => {
  it('never splits a quoted path on whitespace', () => {
    expect(splitArgs('--settings "C:\\Users\\Jane Doe\\role settings\\s.json" --x')).toEqual(['--settings', 'C:\\Users\\Jane Doe\\role settings\\s.json', '--x']);
    expect(splitArgs("--add-dir '/a b/c' --add-dir \"/d e\"")).toEqual(['--add-dir', '/a b/c', '--add-dir', '/d e']);
    expect(splitArgs('  --a   --b ')).toEqual(['--a', '--b']);
    expect(splitArgs('--empty ""')).toEqual(['--empty', '']);
  });
});
