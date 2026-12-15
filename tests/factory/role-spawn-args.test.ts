import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../../src/session/role-manager.js';
import { claudeAbsolutePattern, claudeRoleSettings, findSandboxBypass, roleSpawnArgs, spawnConfinement, splitArgs } from '../../src/session/role-spawn-args.js';

const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;
const SETTINGS = '/cfg/role-settings/s.json';

describe('roleSpawnArgs', () => {
  it('sandboxes codex per write scope', () => {
    expect(roleSpawnArgs(role('reviewer'), 'codex')).toBe('--sandbox read-only');
    expect(roleSpawnArgs(role('factory-manager'), 'codex')).toBe('--sandbox read-only');
    expect(roleSpawnArgs(role('worker'), 'codex')).toBe('--sandbox workspace-write');
  });

  it('lets a sandboxed codex worker write the git dirs a worktree commit needs, and nothing else gets them', () => {
    const writableDirs = ['/m/.git/worktrees/w', '/m/.git/objects', '/m/.git/refs', '/m/.git/logs'];
    expect(roleSpawnArgs(role('worker'), 'codex', { writableDirs }))
      .toBe('--sandbox workspace-write --add-dir "/m/.git/worktrees/w" --add-dir "/m/.git/objects" --add-dir "/m/.git/refs" --add-dir "/m/.git/logs"');
    expect(roleSpawnArgs(role('reviewer'), 'codex', { writableDirs })).toBe('--sandbox read-only');
    expect(roleSpawnArgs(role('worker'), 'claude', { writableDirs, claudeSettingsPath: SETTINGS })).toBe(`--settings "${SETTINGS}"`);
  });

  it('gives a claude role its settings file, and removes the file-writing tools of a write:none one', () => {
    expect(roleSpawnArgs(role('factory-manager'), 'claude', { claudeSettingsPath: SETTINGS })).toBe(`--disallowedTools Edit,MultiEdit,Write,NotebookEdit --settings "${SETTINGS}"`);
    expect(roleSpawnArgs(role('worker'), 'claude', { claudeSettingsPath: SETTINGS })).toBe(`--settings "${SETTINGS}"`);
  });

  it('refuses a restricted claude role when there is no settings file: the confinement must not be silently dropped', () => {
    expect(() => roleSpawnArgs(role('worker'), 'claude')).toThrow(/settings file/);
    expect(() => roleSpawnArgs(role('reviewer'), 'claude')).toThrow(/settings file/);
  });

  it('adds nothing for adhoc or any write scope, on any provider', () => {
    for (const provider of ['claude', 'codex', 'copilot', null] as const) {
      expect(roleSpawnArgs(role('adhoc'), provider)).toBe('');
    }
  });

  it('leaves copilot to the hook policy, which its hooks cover', () => {
    expect(roleSpawnArgs(role('worker'), 'copilot')).toBe('');
  });

  it('adds no arguments for a tool Helm cannot confine (no provider): the role starts, flagged by its enforcement level', () => {
    expect(roleSpawnArgs(role('worker'), null)).toBe('');
    expect(roleSpawnArgs(role('factory-manager'), null)).toBe('');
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
    ] as const) {
      expect(findSandboxBypass(role('worker'), lines(line)), line).toBe(flag);
    }
    expect(findSandboxBypass(role('worker'), lines('claude --model opus', 'claude --resume {cliThreadId}', undefined))).toBeNull();
  });

  it('counts --full-auto only against a read-only role, where it would widen the sandbox', () => {
    expect(findSandboxBypass(role('reviewer'), lines('codex --full-auto'))).toBe('--full-auto');
    expect(findSandboxBypass(role('worker'), lines('codex --full-auto'))).toBeNull();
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
