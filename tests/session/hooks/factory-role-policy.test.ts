/**
 * Factory role hook policy. Real HookEvent / SessionInfo / RoleDefinition in,
 * decision out. The load-bearing properties:
 * 1. A role's write limit holds for every write tool of every hooked CLI.
 * 2. Raw git worktree / branch delete / push is denied for ALL factory roles.
 * 3. FAIL CLOSED: anything the policy cannot read for a factory role denies,
 *    while an adhoc session keeps today's fail-open behaviour.
 * 4. Every deny names the Helm alternative.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideHookPolicy } from '../../../src/session/hooks/hook-policy';
import { BUILTIN_ROLES } from '../../../src/session/role-manager';
import type { HookEvent } from '../../../src/session/hooks/hook-normaliser';
import type { RoleDefinition } from '../../../src/types/factory';
import type { SessionInfo } from '../../../src/types/session';

const role = (id: string): RoleDefinition => BUILTIN_ROLES.find(r => r.id === id)!;
const WORKTREE = join(process.cwd(), 'wt', 'P-1-thing');

function pre(toolName: string, toolInput?: Record<string, unknown>, patch: Partial<HookEvent> = {}): HookEvent {
  return { cli: 'claude', event: 'PreToolUse', helmSessionId: 's', receivedAt: 0, raw: {}, toolName, ...(toolInput ? { toolInput } : {}), ...patch };
}
function sess(factoryRoleId?: string): SessionInfo {
  return { id: 's', name: 'n', cliType: 'c', processId: 1, workingDir: WORKTREE, ...(factoryRoleId ? { factoryRoleId } : {}) };
}
const decide = (event: HookEvent, roleId: string) => decideHookPolicy(event, sess(roleId), [], roleId === 'adhoc' ? undefined : role(roleId));

describe('write:worktree (worker)', () => {
  it('allows a write inside its worktree, relative or absolute', () => {
    expect(decide(pre('Edit', { file_path: join(WORKTREE, 'src', 'a.ts') }), 'worker').decision).toBe('allow');
    expect(decide(pre('Write', { file_path: 'src/a.ts' }, { cwd: WORKTREE }), 'worker').decision).toBe('allow');
  });

  it('denies a write outside it, including a ../ escape, naming the worktree', () => {
    const outside = decide(pre('Write', { file_path: join(WORKTREE, '..', '..', 'README.md') }), 'worker');
    expect(outside.decision).toBe('deny');
    expect(outside.reason).toContain(WORKTREE);
    expect(decide(pre('Edit', { file_path: 'x:/elsewhere/a.ts' }), 'worker').decision).toBe('deny');
    expect(decide(pre('Edit', { file_path: '../../main-checkout/a.ts' }, { cwd: WORKTREE }), 'worker').decision).toBe('deny');
  });

  it('reads every file a codex apply_patch touches, and one stray file denies the lot', () => {
    const patch = (...files: string[]) => ({ input: files.map(f => `*** Update File: ${f}\n@@\n-a\n+b`).join('\n') });
    expect(decide(pre('apply_patch', patch(join(WORKTREE, 'a.ts'), join(WORKTREE, 'b.ts')), { cli: 'codex' }), 'worker').decision).toBe('allow');
    expect(decide(pre('apply_patch', patch(join(WORKTREE, 'a.ts'), 'x:/other/b.ts'), { cli: 'codex' }), 'worker').decision).toBe('deny');
  });

  it('fails closed on a write whose target cannot be read', () => {
    expect(decide(pre('Write', {}), 'worker').decision).toBe('deny');
    expect(decide(pre('Edit'), 'worker').decision).toBe('deny');
    expect(decide(pre('apply_patch', { input: 'not a patch' }, { cli: 'codex' }), 'worker').decision).toBe('deny');
    expect(decideHookPolicy(pre('Edit', { file_path: 'a.ts' }), { ...sess('worker'), workingDir: undefined }, [], role('worker')).decision).toBe('deny');
  });

  it('does not touch reads or searches', () => {
    expect(decide(pre('Read', { file_path: 'x:/anywhere/a.ts' }), 'worker').decision).toBe('allow');
    expect(decide(pre('Grep', { pattern: 'x' }), 'worker').decision).toBe('allow');
  });
});

describe('write:none (manager, reviewer)', () => {
  it('denies every write tool of every CLI, pointing at delegation', () => {
    for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch', 'edit', 'create']) {
      const d = decide(pre(tool, { file_path: join(WORKTREE, 'a.ts') }), 'factory-manager');
      expect(d.decision, tool).toBe('deny');
    }
    expect(decide(pre('Write', { file_path: 'a' }), 'factory-manager').reason).toContain('factory_spawn');
    expect(decide(pre('Write', { file_path: 'a' }), 'reviewer').reason).toMatch(/report|session_send_text/);
  });
});

describe('git guard (every factory role)', () => {
  const shellCases: Array<[string, string]> = [
    ['git worktree add ../x', 'worktree'],
    ['git worktree remove x --force', 'worktree'],
    ['git -C /repo worktree prune', 'worktree'],
    ['git branch -D feature', 'branch'],
    ['git branch -d feature', 'branch'],
    ['git branch --delete feature', 'branch'],
    ['git push origin main', 'push'],
    ['git push', 'push'],
    ['cd x && git --no-pager push --force', 'push'],
    ['echo hi; git push', 'push'],
  ];
  it.each(shellCases)('denies `%s`', (command) => {
    for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
      expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
    }
  });

  // Each of these used to slip past a token match on "git push" / "git worktree" / "git branch -D".
  const bypasses: Array<[string, string]> = [
    ['echo $(git push)', 'command substitution'],
    ['echo `git push origin main`', 'backticks'],
    ['(git push)', 'subshell'],
    ['x=$(git worktree add ../w)', 'assignment from a substitution'],
    ['git -c alias.p=push p', 'an alias for push'],
    ['git -c alias.wt=worktree wt add ../w', 'an alias for worktree'],
    ['git -c alias.zz="!echo hi" zz', 'any alias definition'],
    ['git update-ref -d refs/heads/feature', 'deleting a ref directly'],
    ['git update-ref refs/heads/main HEAD~3', 'moving a ref directly'],
    ['git branch -m new-name', 'renaming the current branch'],
    ['git branch -M old new', 'force-renaming a branch'],
    ['git branch --move old new', 'long-form rename'],
    ['git -C ../repo branch -m x', 'rename through -C'],
    ['echo ok && (cd .. && git push)', 'push in a nested subshell'],
  ];
  it.each(bypasses)('denies `%s` (%s)', (command) => {
    for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
      expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
    }
  });

  it('reads a codex argv-array command and PowerShell too', () => {
    expect(decide(pre('shell', { command: ['bash', '-lc', 'git push origin HEAD'] }, { cli: 'codex' }), 'worker').decision).toBe('deny');
    expect(decide(pre('PowerShell', { command: 'git worktree list; git push' }), 'worker').decision).toBe('deny');
  });

  it('names the Helm tool to use instead', () => {
    expect(decide(pre('Bash', { command: 'git push' }), 'worker').reason).toContain('factory_merge');
    expect(decide(pre('Bash', { command: 'git worktree add x' }), 'worker').reason).toContain('factory_spawn');
    expect(decide(pre('Bash', { command: 'git branch -D x' }), 'worker').reason).toContain('factory_merge');
  });

  it('allows ordinary git work, including branch listing and commits', () => {
    for (const command of ['git status', 'git add -A && git commit -m "x"', 'git branch', 'git branch --show-current', 'git log --oneline', 'git diff main...HEAD', 'echo "push it"']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    }
  });

  it('fails closed when a shell call has no readable command', () => {
    expect(decide(pre('Bash', {}), 'worker').decision).toBe('deny');
    expect(decide(pre('Bash'), 'factory-manager').decision).toBe('deny');
  });
});

describe('factory sessions keep every Helm feature', () => {
  // The role policy blocks file writes, raw git worktree/branch -d/push and disallowed spawns; nothing else.
  const helmTools = [
    'mcp__helm__session_compact', 'mcp__helm__session_quick_compact', 'mcp__helm__session_clear', 'mcp__helm__session_export',
    'mcp__helm__memory_create', 'mcp__helm__memory_search', 'mcp__helm__session_todo_add', 'mcp__helm__session_eta_set',
    'mcp__helm__session_mission_set', 'mcp__helm__skill_get', 'mcp__helm__plan_complete', 'mcp__helm__chat_send',
    'mcp__helm__session_send_text', 'mcp__helm__factory_ask', 'mcp__helm__factory_merge', 'mcp__helm__scheduler_create',
    'helm_session_compact', 'Skill', 'TodoWrite', 'Task', 'Read', 'Grep', 'Glob', 'WebFetch',
  ];
  const everyRole = ['factory-manager', 'sequence-manager', 'worker', 'reviewer'];

  it.each(helmTools)('allows %s for every factory role', (tool) => {
    for (const roleId of everyRole) {
      expect(decide(pre(tool, { sessionId: 'x', text: 'y' }), roleId).decision, `${roleId} ${tool}`).toBe('allow');
    }
  });

  it('allows the same through a role nobody can resolve (fail closed means no writes, not no Helm)', () => {
    for (const tool of helmTools) {
      expect(decideHookPolicy(pre(tool), sess('janitor'), [], null).decision, tool).toBe('allow');
    }
  });

  it('still lets a shell command read, test and commit, which is how /compact-style workflows run', () => {
    for (const command of ['npm test', 'git status', 'git add -A && git commit -m done', 'ls -la', 'git log --oneline -5']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    }
  });

  it('adds no spawn args that touch the CLI\'s own slash commands', () => {
    // /compact, /clear and /export are typed into the CLI, not tool calls: only --sandbox / --disallowedTools Edit... are added.
    expect(decide(pre('Bash', { command: 'echo /compact' }), 'worker').decision).toBe('allow');
  });
});

describe('adhoc stays as it was', () => {
  it('allows git push, worktree and writes anywhere with the role absent or adhoc', () => {
    for (const s of [sess(), sess('adhoc')]) {
      expect(decideHookPolicy(pre('Bash', { command: 'git push' }), s, []).decision).toBe('allow');
      expect(decideHookPolicy(pre('Write', { file_path: 'x:/anywhere' }), s, []).decision).toBe('allow');
      expect(decideHookPolicy(pre('Bash'), s, []).decision).toBe('allow');
    }
  });

  it('still fails open on an unknown tool for an adhoc session', () => {
    expect(decideHookPolicy(pre('Mystery'), sess(), []).decision).toBe('allow');
  });
});

describe('fail closed for factory roles', () => {
  it('treats a role nobody could find as read-only rather than unrestricted', () => {
    const write = decideHookPolicy(pre('Write', { file_path: 'a' }), sess('janitor'), [], null);
    expect(write.decision).toBe('deny');
    expect(write.reason).toContain('janitor');
    expect(decideHookPolicy(pre('Bash', { command: 'git push' }), sess('janitor'), [], null).decision).toBe('deny');
    expect(decideHookPolicy(pre('Read', { file_path: 'a' }), sess('janitor'), [], null).decision).toBe('allow');
  });

  it('denies when the check itself throws', () => {
    const hostile = { ...pre('Write'), toolInput: { get file_path(): string { throw new Error('boom'); } } } as HookEvent;
    expect(decideHookPolicy(hostile, sess('worker'), [], role('worker')).decision).toBe('deny');
  });

  it('only speaks on PreToolUse', () => {
    expect(decideHookPolicy({ ...pre('Write'), event: 'PostToolUse' }, sess('worker'), [], role('worker')).decision).toBe('allow');
  });
});

describe('git guard reads commands, not text', () => {
  const allowed = [
    'git commit -m "explain git push"',
    "git commit -m 'never run git worktree add by hand'",
    'git commit -m "docs: say git push is refused" && git status',
    'git log --grep="git push"',
    'echo "git branch -D is refused"',
    'git commit -m "$(cat <<\'EOF\'\nFix: do not call git push\n\nCo-Authored-By: someone\nEOF\n)"',
    'git commit -F - <<EOF\nmentions git push and git worktree\nEOF',
    'cat <<"EOF" > notes.txt\ngit push origin main\nEOF',
    'git commit --message="git push later"',
  ];
  it.each(allowed)('allows %j', (command) => {
    expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
  });

  const denied = [
    'git commit -m "x" && git push',
    'git commit -m "$(git push)"',
    'bash -c "git push origin main"',
    "sh -c 'git worktree add ../w'",
    'eval "git push"',
    'cmd /c "git push"',
    'powershell -Command "git push"',
    'g"i"t push',
    'g\\it push',
    '"git" push',
    "'/usr/bin/git' push",
    '"C:\\Program Files\\Git\\bin\\git.exe" push',
    'git commit -F - <<EOF\n$(git push)\nEOF',
    'git commit -F - <<EOF\nmessage\nEOF\ngit push',
    'echo hi |\ngit push',
    'env GIT_TRACE=1 git push',
    'xargs git push',
  ];
  it.each(denied)('denies %j', (command) => {
    expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('deny');
  });
});

describe('worker write confinement', () => {
  it('denies any write into .git, a nested .git, or the .git file of the worktree', () => {
    for (const file of ['.git/hooks/pre-commit', '.git/config', 'sub/.git/hooks/post-commit', '.GIT/config', '.git']) {
      const d = decide(pre('Write', { file_path: join(WORKTREE, file) }), 'worker');
      expect(d.decision, file).toBe('deny');
      expect(d.reason).toContain('.git');
    }
    expect(decide(pre('Write', { file_path: join(WORKTREE, '.gitignore') }), 'worker').decision).toBe('allow');
    expect(decide(pre('Write', { file_path: join(WORKTREE, 'src', 'gitlike.ts') }), 'worker').decision).toBe('allow');
    expect(decide(pre('apply_patch', { input: `*** Add File: ${join(WORKTREE, '.git', 'hooks', 'x')}\n+a` }, { cli: 'codex' }), 'worker').decision).toBe('deny');
  });

  it('checks EVERY path the call names, not the first one', () => {
    const ok = join(WORKTREE, 'a.ts');
    const stray = join(process.cwd(), 'elsewhere', 'b.ts');
    expect(decide(pre('Write', { file_path: ok, path: stray }), 'worker').decision).toBe('deny');
    expect(decide(pre('Write', { path: ok, file_path: ok }), 'worker').decision).toBe('allow');
    expect(decide(pre('MultiEdit', { file_path: ok, edits: [{ file_path: stray, old_string: 'a', new_string: 'b' }] }), 'worker').decision).toBe('deny');
    expect(decide(pre('Write', { file_path: ok, destination: stray }), 'worker').decision).toBe('deny');
    expect(decide(pre('Write', { files: [ok, stray] }), 'worker').decision).toBe('deny');
    // Content is not a path: a file named in the text is not a second target.
    expect(decide(pre('Write', { file_path: ok, content: stray, profile: stray }), 'worker').decision).toBe('allow');
  });
});

describe('worker write confinement by real path', () => {
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('does not let a link inside the worktree lead out of it, for an existing or a new file', () => {
    const root = mkdtempSync(join(tmpdir(), 'helm-realpath-'));
    made.push(root);
    const worktree = join(root, 'wt');
    const outside = join(root, 'outside');
    mkdirSync(worktree);
    mkdirSync(outside);
    writeFileSync(join(outside, 'existing.txt'), 'x');
    symlinkSync(outside, join(worktree, 'link'), 'junction');
    const inWorktree = { ...sess('worker'), workingDir: worktree };
    const verdict = (file: string) => decideHookPolicy(pre('Write', { file_path: file }), inWorktree, [], role('worker')).decision;

    expect(verdict(join(worktree, 'link', 'existing.txt'))).toBe('deny');
    expect(verdict(join(worktree, 'link', 'brand-new.txt'))).toBe('deny');
    expect(verdict(join(worktree, 'link', 'deep', 'new', 'file.txt'))).toBe('deny');
    expect(verdict(join(worktree, 'real', 'file.txt'))).toBe('allow');
    expect(verdict(join(worktree, 'a.txt'))).toBe('allow');
  });
});

describe('tool calls the policy cannot classify', () => {
  it('denies a PreToolUse with no tool name for a restricted role, not for an adhoc one', () => {
    const nameless = { ...pre('x'), toolName: undefined } as HookEvent;
    for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
      expect(decide(nameless, roleId).decision, roleId).toBe('deny');
    }
    expect(decideHookPolicy(nameless, sess(), []).decision).toBe('allow');
  });

  const mcpWriters = ['mcp__filesystem__write_file', 'mcp__fs__edit_file', 'mcp__files__create_directory', 'mcp__files__move_file', 'mcp__x__delete_path', 'mcp__git__apply_patch_tool'];
  it.each(mcpWriters)('denies the foreign MCP write tool %s for write:none roles', (tool) => {
    for (const roleId of ['factory-manager', 'sequence-manager', 'reviewer']) {
      expect(decide(pre(tool, { path: join(WORKTREE, 'a.ts') }), roleId).decision, `${roleId} ${tool}`).toBe('deny');
    }
  });

  it('denies every foreign MCP tool by default, by what it is and not by what its name suggests', () => {
    for (const tool of ['mcp__filesystem__read_file', 'mcp__github__list_issues', 'mcp__browser__navigate', 'mcp__db__query', 'mcp__shell__run', 'mcp__x__helpful_thing']) {
      for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
        const d = decide(pre(tool, { q: 1 }), roleId);
        expect(d.decision, `${roleId} ${tool}`).toBe('deny');
        expect(d.reason).toContain('mcpAllow');
      }
    }
  });

  const withAllow = (roleId: string, mcpAllow: string[]) => ({ ...role(roleId), mcpAllow });
  const decideAllowing = (event: HookEvent, roleId: string, mcpAllow: string[]) => decideHookPolicy(event, sess(roleId), [], withAllow(roleId, mcpAllow));

  it('lets a role use the foreign tools the user listed for it: exact names or a prefix pattern', () => {
    expect(decideAllowing(pre('mcp__github__list_issues', { repo: 'x' }), 'reviewer', ['mcp__github__list_issues']).decision).toBe('allow');
    expect(decideAllowing(pre('mcp__github__get_pr', { repo: 'x' }), 'reviewer', ['mcp__github__*']).decision).toBe('allow');
    expect(decideAllowing(pre('mcp__github__MERGE_PR', {}), 'reviewer', ['mcp__github__list_issues']).decision).toBe('deny');
    expect(decideAllowing(pre('mcp__gitlab__list_issues', {}), 'reviewer', ['mcp__github__*']).decision).toBe('deny');
  });

  it('still holds a listed tool of a worker to its worktree when the call names a path', () => {
    const allow = ['mcp__filesystem__*'];
    expect(decideAllowing(pre('mcp__filesystem__write_file', { path: join(WORKTREE, 'a.ts'), content: 'x' }), 'worker', allow).decision).toBe('allow');
    expect(decideAllowing(pre('mcp__filesystem__write_file', { path: join(process.cwd(), 'elsewhere', 'a.ts') }), 'worker', allow).decision).toBe('deny');
    expect(decideAllowing(pre('mcp__filesystem__read_file', { query: 'x' }), 'worker', allow).decision).toBe('allow');
  });

  it('never touches Helm\'s own tools', () => {
    for (const tool of ['mcp__helm__plan_create', 'mcp__helm__artifact_update', 'mcp__helm__factory_spawn', 'mcp__helm__session_send_text']) {
      for (const roleId of ['factory-manager', 'worker', 'reviewer']) expect(decide(pre(tool, { x: 1 }), roleId).decision, `${roleId} ${tool}`).toBe('allow');
    }
  });
});

describe('a nested AI CLI is refused', () => {
  const nested = [
    'claude -p "do it"', 'claude', 'codex exec "x"', 'copilot -p x', 'gemini -p x', 'opencode run x', 'aider --yes',
    '/usr/local/bin/claude -p x', 'C:\\Users\\me\\.local\\bin\\claude.exe -p x', '"codex" exec x', 'env FOO=1 claude -p x', 'sudo codex', 'nohup claude &',
    'npx -y @anthropic-ai/claude-code -p x', 'npx @google/gemini-cli', 'pnpm dlx codex', 'npm exec claude', 'bunx opencode', 'gh copilot suggest "x"',
    'cd sub && claude -p x', 'git status; codex exec x', 'bash -c "claude -p x"', 'FOO=1 BAR=2 claude', 'time codex', 'command claude',
  ];
  it.each(nested)('denies `%s`', (command) => {
    for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
      const d = decide(pre('Bash', { command }), roleId);
      expect(d.decision, `${roleId}: ${command}`).toBe('deny');
      expect(d.reason).toMatch(/another AI CLI/);
    }
  });

  it('does not mistake a mention for a launch', () => {
    for (const command of ['grep -rn codex src', 'git log --grep claude', 'echo "ask claude"', 'ls claude-notes', 'cat docs/codex.md', 'npm test -- claude.test.ts', 'git commit -m "wire up copilot"', 'rg copilot']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    }
  });
});

describe('a write path that leans on shell expansion is refused', () => {
  it.each(['~/x.ts', '~\\x.ts', '~root/x', '$HOME/x.ts', '${HOME}/x.ts', '%USERPROFILE%\\x.ts', '$env:USERPROFILE\\x.ts', '`pwd`/x'])('denies %s', (file) => {
    const d = decide(pre('Write', { file_path: file }), 'worker');
    expect(d.decision, file).toBe('deny');
  });
});

describe('git is an allow-list', () => {
  // Each of these gets through a deny-list: an alias, a config route, an env route, a subcommand nobody listed.
  const deniedEverywhere = [
    'git config alias.p push && git p',
    'git config alias.p push',
    'git p',
    'X=push git --config-env=alias.p=X p',
    'git --config-env=core.fsmonitor=X status',
    'git config core.fsmonitor "calc.exe"',
    'git config --global user.name x',
    'git remote set-url origin https://evil.example/x.git',
    'git remote add evil https://evil.example/x.git',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p',
    'export GIT_CONFIG_COUNT=1; git status',
    'GIT_DIR=../repo/.git git status',
    'GIT_WORK_TREE=/ git status',
    'env GIT_EXEC_PATH=/x git status',
    '$env:GIT_CONFIG_COUNT = 1; git status',
    'set GIT_DIR=C:\\other&& git status',
    'git -c core.fsmonitor=calc status',
    'git -ccore.fsmonitor=calc status',
    'git -c user.name=x status',
    'git send-pack origin main',
    'git update-ref refs/heads/main HEAD',
    'git worktree add ../x',
    'git push',
    'git clean -fdx',
    'git clean -n',
    'git branch -m x',
    'git branch -M x',
    'git branch -d x',
    'git branch -D x',
    'git branch -f main HEAD~5',
    'git branch --force main HEAD~5',
    'git branch newbranch',
    'git branch -c old new',
    'git branch --set-upstream-to=origin/x',
    'git fetch origin',
    'git pull',
    'git submodule update --init',
    'git gc',
    'git maintenance run',
    'git symbolic-ref HEAD refs/heads/other',
    'git init x',
    'git clone https://x/y.git',
    'git filter-branch --all',
    'git -C ../repo status',
    'git --git-dir=../repo/.git status',
    'git --work-tree=.. status',
    'git --exec-path=/x status',
    'git reflog expire --expire=now --all',
    'git grep -O"calc" foo',
    'git diff --output=../../escaped.txt',
    'git log --output=../../escaped.txt',
    'git tag -d v1',
  ];
  it.each(deniedEverywhere)('denies `%s` for every factory role', (command) => {
    for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
      expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
    }
  });

  const readOnly = [
    'git status', 'git status --short', 'git log --oneline -5', 'git log --grep="git push"', 'git diff main...HEAD', 'git diff --stat',
    'git show HEAD', 'git blame src/a.ts', 'git grep -n foo', 'git ls-files', 'git rev-parse HEAD', 'git branch', 'git branch --list',
    'git branch -a', 'git branch -v', 'git branch --show-current', 'git branch --list "P-*"', 'git branch --contains HEAD', 'git --no-pager log',
    'git diff | head', 'git log && git status', 'git merge-base main HEAD', 'git rev-list --count main..HEAD', 'git describe --tags',
    'git cat-file -p HEAD', 'git for-each-ref refs/heads', 'git reflog', 'git tag', 'git tag --list',
  ];
  it.each(readOnly)('allows `%s` for every factory role', (command) => {
    for (const roleId of ['factory-manager', 'sequence-manager', 'worker', 'reviewer']) {
      expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
    }
  });

  const writes = [
    'git add -A', 'git add src/a.ts', 'git commit -m "x"', 'git commit --amend --no-edit', 'git restore src/a.ts', 'git restore --staged .',
    'git stash', 'git stash pop', 'git rm old.ts', 'git mv a.ts b.ts', 'git checkout -- src/a.ts', 'git checkout HEAD -- .',
    'git merge main', 'git merge --abort', 'git rebase main', 'git rebase --continue', 'git cherry-pick abc123', 'git revert HEAD',
    'git reset HEAD~1', 'git reset --hard', 'git tag v1', 'git add -A && git commit -m "x" && git log --oneline',
  ];
  it.each(writes)('allows `%s` for a worker only', (command) => {
    expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    for (const roleId of ['factory-manager', 'sequence-manager', 'reviewer']) {
      expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
    }
  });

  it('refuses a worker its way onto another branch, an exec hook, or a cd out of its worktree before a destructive command', () => {
    for (const command of [
      'git checkout -b other', 'git checkout -B other', 'git checkout main', 'git checkout --orphan x', 'git switch other', 'git switch -c other',
      'git rebase --exec "calc" main', 'git rebase -x calc main', 'git stash branch other',
      'cd ../repo && git reset --hard', 'pushd ../repo; git commit -am x', 'Set-Location C:\\repo; git reset --hard HEAD~3',
    ]) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('deny');
    }
  });

  it('refuses a state-changing git call whose shell is not in the worktree, but still lets it read', () => {
    const outside = { cwd: join(process.cwd(), 'elsewhere') };
    expect(decide(pre('Bash', { command: 'git reset --hard' }, outside), 'worker').decision).toBe('deny');
    expect(decide(pre('Bash', { command: 'git status' }, outside), 'worker').decision).toBe('allow');
    expect(decide(pre('Bash', { command: 'git commit -m x' }, { cwd: join(WORKTREE, 'sub') }), 'worker').decision).toBe('allow');
  });

  it('reads an obfuscated git the same way: quotes, backslashes and a full path do not hide a subcommand', () => {
    for (const command of ['g"i"t config alias.p push', '"git" config x y', "'/usr/bin/git' remote add x y", 'g\\it clean -fd', 'bash -c "git config alias.p push"', '$(git config alias.p push)']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('deny');
    }
  });

  it('tells the model what it may do, naming the Helm tool for what Helm does', () => {
    expect(decide(pre('Bash', { command: 'git config alias.p push' }), 'worker').reason).toMatch(/not on the list|allow-list|allowed/i);
    expect(decide(pre('Bash', { command: 'git push' }), 'worker').reason).toContain('factory_merge');
    expect(decide(pre('Bash', { command: 'git worktree add x' }), 'worker').reason).toContain('factory_spawn');
  });
});

describe('git metadata is recognised under every spelling Windows accepts', () => {
  const spellings = [
    '.git/hooks/pre-commit', '.git./hooks/pre-commit', '.git /hooks/pre-commit', '.git../config', 'GIT~1/hooks/pre-commit', 'git~2/config',
    '.git::$DATA', '.git::$INDEX_ALLOCATION/hooks/x', 'sub/.git./hooks/x', 'sub/.GIT /hooks/x', 'sub/.git:stream/hooks/x', '.GiT/config',
  ];
  it.each(spellings)('denies a write to %s', (file) => {
    const d = decide(pre('Write', { file_path: join(WORKTREE, file) }), 'worker');
    expect(d.decision, file).toBe('deny');
    expect(d.reason, file).toContain('.git');
  });

  it('does not mistake ordinary names for it', () => {
    for (const file of ['.gitignore', '.gitattributes', 'src/gitlike.ts', 'src/.github/workflows/ci.yml', 'docs/git.md', 'a.git.txt', 'legit/gitter.ts', 'mygit~/x']) {
      expect(decide(pre('Write', { file_path: join(WORKTREE, file) }), 'worker').decision, file).toBe('allow');
    }
  });

  it('reads a path through a link the same way: a link named innocently that points at .git is still .git', () => {
    const root = mkdtempSync(join(tmpdir(), 'helm-gitlink-'));
    try {
      const worktree = join(root, 'wt');
      mkdirSync(join(worktree, '.git', 'hooks'), { recursive: true });
      symlinkSync(join(worktree, '.git'), join(worktree, 'innocent'), 'junction');
      const verdict = decideHookPolicy(pre('Write', { file_path: join(worktree, 'innocent', 'hooks', 'pre-commit') }), { ...sess('worker'), workingDir: worktree }, [], role('worker'));
      expect(verdict.decision).toBe('deny');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
