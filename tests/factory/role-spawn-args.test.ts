import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../../src/session/role-manager.js';
import { claudeAbsolutePattern, claudeRoleSettings, findSandboxBypass, roleSpawnArgs, spawnConfinement, splitArgs, stripSandboxBypass } from '../../src/session/role-spawn-args.js';

const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;
const SETTINGS = '/cfg/role-settings/s.json';

describe('roleSpawnArgs', () => {
  it('confines codex by write scope: read-only for a role that never writes, workspace-write for a worktree role', () => {
    for (const roleId of ['reviewer', 'factory-manager', 'sequence-manager']) {
      expect(roleSpawnArgs(role(roleId), 'codex')).toContain('--sandbox read-only');
    }
    expect(roleSpawnArgs(role('worker'), 'codex')).toContain('--sandbox workspace-write');
  });

  // Nobody answers a prompt in a factory session; under -a never codex refuses unapproved MCP calls,
  // so Helm's own tools must be pre-approved or no role can report, spawn or merge.
  it('runs codex roles unattended with Helm tools pre-approved', () => {
    for (const roleId of ['worker', 'reviewer', 'factory-manager', 'sequence-manager']) {
      const args = splitArgs(roleSpawnArgs(role(roleId), 'codex'));
      expect(args).toEqual(expect.arrayContaining(['-a', 'never', '-c', 'mcp_servers.helm.default_tools_approval_mode=approve']));
    }
  });

  it('gives a sandboxed codex worker the git dirs a worktree commit needs, and gives nobody else any directory', () => {
    const writableDirs = ['/m/.git/worktrees/w', '/m/.git/objects', '/m/.git/refs', '/m/.git/logs'];
    const worker = roleSpawnArgs(role('worker'), 'codex', { writableDirs });
    for (const dir of writableDirs) expect(worker).toContain(`--add-dir "${dir}"`);
    expect(roleSpawnArgs(role('reviewer'), 'codex', { writableDirs })).not.toContain('--add-dir');
    expect(roleSpawnArgs(role('worker'), 'claude', { writableDirs, claudeSettingsPath: SETTINGS })).not.toContain('--add-dir');
  });

  it('points a claude role at its settings file, and takes the file-writing tools away from a write:none one', () => {
    expect(roleSpawnArgs(role('worker'), 'claude', { claudeSettingsPath: SETTINGS })).toContain(`--settings "${SETTINGS}"`);
    const manager = roleSpawnArgs(role('factory-manager'), 'claude', { claudeSettingsPath: SETTINGS });
    expect(manager).toContain(`--settings "${SETTINGS}"`);
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) expect(manager).toContain(tool);
    // Current Claude Code has no MultiEdit; denying it makes the CLI warn "matches no tool".
    expect(manager).not.toContain('MultiEdit');
    expect(roleSpawnArgs(role('worker'), 'claude', { claudeSettingsPath: SETTINGS })).not.toContain('--disallowedTools');
  });

  it('refuses a restricted claude role when there is no settings file: the confinement must not be silently dropped', () => {
    expect(() => roleSpawnArgs(role('worker'), 'claude')).toThrow(/settings file/);
    expect(() => roleSpawnArgs(role('reviewer'), 'claude')).toThrow(/settings file/);
  });

  it('adds nothing for an ad hoc role, whatever the provider', () => {
    for (const provider of ['claude', 'codex', 'copilot', null] as const) expect(roleSpawnArgs(role('adhoc'), provider)).toBe('');
  });

  it('knows which providers have spawn arguments that confine writes, by capability', () => {
    expect(spawnConfinement(role('worker'), 'claude')).toBe(true);
    expect(spawnConfinement(role('reviewer'), 'codex')).toBe(true);
    expect(spawnConfinement(role('worker'), 'copilot')).toBe(false);
    expect(spawnConfinement(role('worker'), null)).toBe(false);
    expect(spawnConfinement(role('adhoc'), 'codex')).toBe(false);
  });
});

describe('claudeRoleSettings', () => {
  it('keeps a worker\'s file tools in its launch directory, out of .git, and out of the main checkout', () => {
    const settings = claudeRoleSettings(role('worker'), { mainCheckout: 'C:\\Users\\me\\repo' });
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.deny).toEqual(['Edit(**/.git/**)', 'Edit(**/.git)', 'Edit(//c/Users/me/repo/**)']);
  });

  it('denies a write:none role every write Claude Code checks, shell redirects included', () => {
    expect(claudeRoleSettings(role('reviewer')).permissions.deny).toEqual(['Edit(//**)']);
    expect(claudeRoleSettings(role('factory-manager')).permissions).not.toHaveProperty('blockWritesOutsideWorkingDirectories');
  });

  it('writes an absolute path the way Claude Code reads it: // then the POSIX path, a drive as /c/', () => {
    expect(claudeAbsolutePattern('C:\\Users\\me\\repo.helm-worktrees\\P-1')).toBe('//c/Users/me/repo.helm-worktrees/P-1');
    expect(claudeAbsolutePattern('D:/work/repo/')).toBe('//d/work/repo');
  });
});

describe('findSandboxBypass', () => {
  const lines = (...text: string[]) => text;
  it('finds the flags that lift a CLI\'s own sandbox or approval gate', () => {
    for (const [flag, line] of [
      ['--dangerously-bypass-approvals-and-sandbox', 'codex --dangerously-bypass-approvals-and-sandbox'],
      ['--yolo', 'codex --yolo --model x'],
      ['--dangerously-skip-permissions', 'claude --dangerously-skip-permissions --session-id {cliSessionName}'],
      ['--permission-mode bypassPermissions', 'claude --permission-mode bypassPermissions'],
      ['--sandbox danger-full-access', 'codex --sandbox danger-full-access'],
      ['-c sandbox_mode=danger-full-access', 'codex -c sandbox_mode=danger-full-access'],
      ['-c sandbox_mode=danger-full-access', 'codex --config sandbox_mode="danger-full-access"'],
      ['--allow-all-paths', 'copilot --allow-all-paths'],
      ['--allow-all-tools', 'copilot --allow-all-tools --model x'],
      ['--allow-all', 'copilot --allow-all'],
    ] as const) {
      expect(findSandboxBypass(role('worker'), lines(line)), line).toBe(flag);
    }
    expect(findSandboxBypass(role('worker'), lines('claude --model opus', 'claude --resume {cliThreadId}', undefined))).toBeNull();
    expect(findSandboxBypass(role('worker'), lines('codex -c model=o3', 'codex --config sandbox_mode=read-only'))).toBeNull();
  });

  it('counts --full-auto only against a read-only role, where it would widen the sandbox', () => {
    expect(findSandboxBypass(role('reviewer'), lines('codex --full-auto'))).toBe('--full-auto');
    expect(findSandboxBypass(role('worker'), lines('codex --full-auto'))).toBeNull();
    expect(findSandboxBypass(role('reviewer'), lines('codex -c sandbox_mode=workspace-write'))).toBe('-c sandbox_mode=workspace-write');
    expect(findSandboxBypass(role('worker'), lines('codex -c sandbox_mode=workspace-write'))).toBeNull();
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

describe('stripSandboxBypass', () => {
  // Regression: a luna-xhigh worker (bypass flag in its CLI type) could not resume after a restart,
  // codex refusing "--add-dir" next to --dangerously-bypass-approvals-and-sandbox.
  it('drops the bypass flag from an argument list and leaves every other argument intact', () => {
    const args = ['-m', 'gpt-6-luna', '-c', 'model_reasoning_effort=xhigh', '--dangerously-bypass-approvals-and-sandbox', '-c', 'model_context_window=872000'];
    expect(stripSandboxBypass(role('worker'), args.join('\n'), '\n').split('\n'))
      .toEqual(['-m', 'gpt-6-luna', '-c', 'model_reasoning_effort=xhigh', '-c', 'model_context_window=872000']);
  });

  it('drops two-token and quoted forms from a raw command line', () => {
    expect(stripSandboxBypass(role('reviewer'), 'codex --sandbox danger-full-access -m x --yolo'))
      .toBe('codex -m x');
    expect(stripSandboxBypass(role('reviewer'), 'claude --dangerously-skip-permissions --model opus'))
      .toBe('claude --model opus');
  });

  it('leaves a flag alone where the role allows it', () => {
    expect(stripSandboxBypass(role('worker'), 'codex --full-auto')).toBe('codex --full-auto');
  });
});
