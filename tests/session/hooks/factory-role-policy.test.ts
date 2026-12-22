/**
 * Factory role hook policy. Real HookEvent / SessionInfo / RoleDefinition in,
 * decision out. The load-bearing properties:
 * 1. A role's write limit holds for every write tool of every hooked CLI.
 * 2. Raw git worktree / branch delete / push is denied for ALL factory roles.
 * 3. FAIL CLOSED: anything the policy cannot read for a restricted role denies
 *    (a write:any role keeps only the Helm-owned git, AI-CLI and publish guards),
 *    while an adhoc session keeps today's fail-open behaviour.
 * 4. Every deny names the Helm alternative.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideHookPolicy } from '../../../src/session/hooks/hook-policy';
import { BUILTIN_ROLES } from '../../../src/session/role-manager';
import { normaliseHookEvent, type HookEvent } from '../../../src/session/hooks/hook-normaliser';
import type { RoleDefinition } from '../../../src/types/factory';
import type { SessionInfo } from '../../../src/types/session';

// Roles with a write limit; factory-manager (write:any) has its own full-rights block.
const RESTRICTED = ['sequence-manager', 'worker', 'reviewer'];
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

  it('allows writes inside a granted extraWriteRoots folder, and still denies anywhere else', () => {
    const extra = join(process.cwd(), 'stage-out');
    const granted = { ...role('worker'), extraWriteRoots: [extra] };
    const d = (file: string) => decideHookPolicy(pre('Write', { file_path: file }), sess('worker'), [], granted);
    expect(d(join(extra, 'evidence', 'log.txt')).decision).toBe('allow');
    const denied = d(join(process.cwd(), 'other', 'a.txt'));
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toContain(extra);
  });

  it('reads every file a codex apply_patch touches, and one stray file denies the lot', () => {
    const patch = (...files: string[]) => ({ input: files.map(f => `*** Update File: ${f}\n@@\n-a\n+b`).join('\n') });
    expect(decide(pre('apply_patch', patch(join(WORKTREE, 'a.ts'), join(WORKTREE, 'b.ts')), { cli: 'codex' }), 'worker').decision).toBe('allow');
    expect(decide(pre('apply_patch', patch(join(WORKTREE, 'a.ts'), 'x:/other/b.ts'), { cli: 'codex' }), 'worker').decision).toBe('deny');
  });

  it.each([
    ['preToolUse', 'toolName', 'toolArgs'],
    ['PreToolUse', 'tool_name', 'tool_input'],
  ])('reads a copilot apply_patch sent as bare patch text (%s)', (event, nameKey, inputKey) => {
    const verdict = (...files: string[]) => {
      const patch = ['*** Begin Patch', ...files.map(f => `*** Update File: ${f}\n@@\n-a\n+b`), '*** End Patch'].join('\n');
      const hook = normaliseHookEvent({ cli: 'copilot', event, payload: { cwd: WORKTREE, [nameKey]: 'apply_patch', [inputKey]: patch } });
      return decide(hook!, 'worker').decision;
    };
    expect(verdict('Sim.Tests\\Sim.Tests.csproj')).toBe('allow');
    expect(verdict(join(WORKTREE, 'a.ts'))).toBe('allow');
    expect(verdict('x:/other/b.ts')).toBe('deny');
    expect(verdict('a.ts', '../../b.ts')).toBe('deny');
    expect(verdict()).toBe('deny');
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

describe('write:none (sequence manager, reviewer)', () => {
  it('denies every write tool of every CLI, pointing at delegation', () => {
    for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch', 'edit', 'create']) {
      const d = decide(pre(tool, { file_path: join(WORKTREE, 'a.ts') }), 'sequence-manager');
      expect(d.decision, tool).toBe('deny');
    }
    expect(decide(pre('Write', { file_path: 'a' }), 'sequence-manager').reason).toContain('factory_spawn');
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
    for (const roleId of RESTRICTED) {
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
    for (const roleId of RESTRICTED) {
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
    expect(decide(pre('Bash', {}), 'reviewer').decision).toBe('deny');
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
  const everyRole = RESTRICTED;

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
  it('denies a PreToolUse with no tool name for a restricted role, not for an adhoc one or the factory manager (writes anywhere)', () => {
    const nameless = { ...pre('x'), toolName: undefined } as HookEvent;
    expect(decide(nameless, 'factory-manager').decision).toBe('allow');
    for (const roleId of ['sequence-manager', 'worker', 'reviewer']) {
      expect(decide(nameless, roleId).decision, roleId).toBe('deny');
    }
    expect(decideHookPolicy(nameless, sess(), []).decision).toBe('allow');
  });

  const mcpWriters = ['mcp__filesystem__write_file', 'mcp__fs__edit_file', 'mcp__files__create_directory', 'mcp__files__move_file', 'mcp__x__delete_path', 'mcp__git__apply_patch_tool'];
  it.each(mcpWriters)('denies the foreign MCP write tool %s for write:none roles', (tool) => {
    for (const roleId of ['sequence-manager', 'reviewer']) {
      expect(decide(pre(tool, { path: join(WORKTREE, 'a.ts') }), roleId).decision, `${roleId} ${tool}`).toBe('deny');
    }
  });

  it('denies every foreign MCP tool by default, by what it is and not by what its name suggests (the factory manager has full access)', () => {
    for (const tool of ['mcp__filesystem__read_file', 'mcp__github__list_issues', 'mcp__browser__navigate', 'mcp__db__query', 'mcp__shell__run', 'mcp__x__helpful_thing']) {
      expect(decide(pre(tool, { q: 1 }), 'factory-manager').decision, tool).toBe('allow');
      for (const roleId of ['sequence-manager', 'worker', 'reviewer']) {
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
    'npx -y @anthropic-ai/claude-code -p x', 'npx @google/gemini-cli', 'pnpm dlx codex', 'npm exec claude', 'bunx opencode',
    'cd sub && claude -p x', 'git status; codex exec x', 'FOO=1 BAR=2 claude', 'time codex', 'command claude', 'env X=1 sudo claude', 'time nice codex', 'FOO=1 command claude',
  ];
  it.each(nested)('denies `%s`', (command) => {
    for (const roleId of RESTRICTED) {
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
    for (const roleId of RESTRICTED) {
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
    for (const roleId of RESTRICTED) {
      expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
    }
  });

  const writes = [
    'git add -A', 'git add src/a.ts', 'git commit -m "x"', 'git commit --amend --no-edit', 'git restore src/a.ts', 'git restore --staged .',
    'git stash', 'git stash pop', 'git rm old.ts', 'git mv a.ts b.ts', 'git checkout -- src/a.ts', 'git checkout HEAD -- .',
    'git merge main', 'git merge --abort', 'git rebase main', 'git rebase --continue', 'git cherry-pick abc123', 'git revert HEAD',
    'git reset HEAD~1', 'git reset --hard', 'git add -A && git commit -m "x" && git log --oneline', 'git stash list', 'git rebase main', 'git rebase --onto main old', 'git cherry-pick -x abc123',
  ];
  it.each(writes)('allows `%s` for a worker only', (command) => {
    expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    for (const roleId of ['sequence-manager', 'reviewer']) {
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

describe('the shell is read FAIL-CLOSED: a call is allowed only if it resolves completely into plain commands', () => {
  const everyRole = RESTRICTED;
  const refused = (command: string, roles: string[] = everyRole, event: Partial<HookEvent> = {}) => {
    for (const roleId of roles) expect(decide(pre('Bash', { command }, event), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (command: string, roles: string[] = ['worker']) => {
    for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  const substitution = [
    'git $(echo push)', '$(which git) push', 'git `echo push`', '$G push', '${G} push', '"$(echo git)" push', 'git "$(echo pu)sh"', '$(echo git) config alias.p push',
    'g`it push', 'g`i`t push', 'gi^t push', '& { git push }', '$env:GITBIN push', '%GITBIN% push', '"$(printf git)" status',
  ];
  it.each(substitution)('refuses a command or subcommand built from something unresolved: %s', (command) => refused(command));

  const interpretersWithText = [
    'bash <<EOF\ngit push\nEOF', 'sh <<< "git push"', 'python - <<EOF\nimport os\nEOF', 'pwsh <<< \'git push\'', 'cat <<EOF | sh\ngit push\nEOF',
    'echo "git push" | sh', 'echo git push | bash', 'echo "git push" | pwsh', "echo 'git push' | iex", '"git push" | Invoke-Expression', 'cat script.txt | sh -s',
    'printf "git push" | zsh', 'echo x | python -', 'echo "print(1)" | node -', 'type cmds.txt | cmd', 'bash', 'sh',
  ];
  it.each(interpretersWithText)('refuses text fed to an interpreter: %s', (command) => refused(command));

  const launchers = [
    'sh -c "git push"', 'bash -lc "git push"', 'zsh -ic "git push"', 'pwsh -c "git push"', 'powershell -Command "git push"', 'pwsh -NoProfile -Command git push',
    'pwsh -EncodedCommand Z2l0IHB1c2g=', 'powershell -enc Z2l0', 'cmd /c git push', 'cmd /c "git push"', 'cmd.exe /k git push', 'iex "git push"', 'Invoke-Expression "git push"',
    'Start-Process git -ArgumentList push', 'saps git push', 'env -S "git push"', 'env -C .. git commit -am x', 'env --chdir=.. git reset --hard', 'start /d C:\\repo git push',
    'start git push', 'timeout 5 git push', 'wsl git push', 'python -c "import os; os.system(\'git push\')"', 'python3 -c "print(1)"', 'node -e "require(\'child_process\').execSync(\'git push\')"',
    'node --eval "1"', 'perl -e \'system("git push")\'', 'ruby -e "system(%q(git push))"', 'php -r "system(\'git push\');"', 'deno eval "1"', 'xargs git push', 'find . -exec git push {} \\;',
    'Invoke-Command -ScriptBlock { git push }', 'runas /user:x git push', 'schtasks /create /tn x /tr "git push"',
  ];
  it.each(launchers)('refuses a launcher that runs text or a command Helm cannot read: %s', (command) => refused(command));

  it('refuses a nested AI CLI however it is launched, after every launcher prefix', () => {
    for (const command of ['env X=1 sudo claude', 'time nice codex', 'FOO=1 command claude', 'npx -y @anthropic-ai/claude-code', 'pnpm dlx codex', 'bunx opencode', 'call gemini', 'exec copilot']) refused(command);
  });

  it('refuses a directory change in the same call as a state-changing git command, whichever way it is spelled', () => {
    for (const command of [
      'Push-Location ..; git reset --hard', 'Pop-Location; git add -A', 'cd /d C:\\repo && git commit -am x', 'Set-Location C:\\repo; git reset --hard', 'sl ..; git add .',
      'popd; git add -A', 'chdir .. && git commit -am x', 'cd .. && git rebase main', 'pushd ../repo; git commit -am x',
    ]) refused(command, ['worker']);
    // Reading after a cd is harmless: nothing changes.
    allowed('cd sub && git log --oneline', ['worker', 'reviewer']);
    allowed('Set-Location sub; git status', ['worker']);
  });

  it('treats ANY tool that carries a command string as a shell, whatever it is called', () => {
    for (const [tool, input] of [
      ['Monitor', { command: 'git push' }], ['shell_command', { command: 'git config alias.p push' }], ['FutureShell', { cmd: 'git push' }],
      ['run_terminal', { script: 'git push' }], ['mcp__x__run', { command: 'git push' }],
    ] as const) {
      const d = decideHookPolicy(pre(tool, { ...input }), sess('worker'), [], { ...role('worker'), mcpAllow: ['mcp__x__*'] });
      expect(d.decision, tool).toBe('deny');
    }
    expect(decide(pre('Monitor', { command: 'git status' }), 'worker').decision).toBe('allow');
    expect(decide(pre('mcp__helm__plan_get', { command: 'git push' }), 'worker').decision).toBe('allow'); // Helm's own tools are not shells
  });

  it('keeps ordinary work possible: scripts, package scripts, commit messages, pipes between plain commands', () => {
    for (const command of [
      'npm test', 'npm run build', 'npx vitest run tests/a.test.ts', 'pnpm exec tsc --noEmit', 'node build.js', 'node --test', 'python -m pytest -c pytest.ini', 'python tools/gen.py --verbose',
      'bash scripts/test.sh', 'bash -x scripts/test.sh', 'pwsh -NoProfile -File build.ps1', 'powershell -File x.ps1', 'echo "git push" > notes.txt', 'git log | head -5', 'cat a.txt | grep x',
      'git commit -m "$(cat <<\'EOF\'\nfix: do not call git push\n\nCo-Authored-By: someone\nEOF\n)"', 'git status $(pwd)', 'git commit -m "$(date)"', 'ls "C:\\Program Files (x86)\\x"',
      '"C:\\Program Files (x86)\\Git\\bin\\git.exe" status', 'env FOO=1 npm test', 'FOO=1 BAR=2 npm test', 'rg copilot src', 'cargo build --release', 'make test', 'dotnet test', 'go test ./...',
    ]) allowed(command);
  });
});

describe('git: abbreviations, attached flags, tags, stashes and rebases', () => {
  const denyForWorker = (commands: string[]) => {
    for (const command of commands) expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('deny');
  };
  it('refuses every abbreviation of the options that write elsewhere, run a program or lift a path check', () => {
    denyForWorker([
      'git log --out=../x.txt', 'git diff --outp=../x', 'git diff --output ../x', 'git log --exe=calc', 'git rebase --exec=calc main', 'git rebase --exe calc main', 'git grep --open=calc foo',
      'git grep --open-files-in-pager=calc foo', 'git grep --open-f calc foo', 'git apply --unsafe-paths p.patch', 'git apply --unsafe p.patch', 'git apply --uns p.patch',
      'git log --ext-d', 'git log --ext', 'git grep -Ocalc foo', 'git grep -O calc foo', 'git rebase -xcalc main', 'git rebase -x calc main', 'git diff --upl=x', 'git log --rec=x',
    ]);
  });
  it('lets harmless long options through: a prefix of two characters, and look-alikes', () => {
    for (const command of ['git log --ex', 'git log --exclude=x', 'git log --oneline', 'git diff --output-indicator-new=+', 'git cherry-pick -x abc123', 'git diff --stat --name-only']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    }
  });
  it('keeps checkout, switch and rebase on the current branch', () => {
    denyForWorker(['git checkout -b x', 'git checkout -B x', 'git checkout main', 'git checkout --orphan x', 'git checkout --detach', 'git switch other', 'git switch -c other', 'git switch -C other',
      'git rebase main otherbranch', 'git rebase --onto main old otherbranch', 'git rebase -s ours main other']);
    for (const command of ['git checkout -- src/a.ts', 'git checkout HEAD -- .', 'git rebase main', 'git rebase --onto main old', 'git rebase --continue', 'git rebase --abort']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    }
  });
  it('refuses to create, move or delete a tag, and to drop or clear a stash; listing and the safe stash verbs stay', () => {
    denyForWorker(['git tag v1', 'git tag -a v1 -m x', 'git tag -d v1', 'git tag -f v1', 'git tag --delete v1', 'git tag release HEAD', 'git stash drop', 'git stash clear', 'git stash branch x', 'git stash create', 'git stash store x']);
    for (const command of ['git tag -l', 'git tag --list', 'git tag --list "v*"', 'git tag -n', 'git tag --contains HEAD', 'git stash', 'git stash push -m wip', 'git stash pop', 'git stash apply', 'git stash list', 'git stash show']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe('allow');
    }
  });
});

describe('git option clusters, abbreviations, checkout and branch cannot sneak past the allow-list', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('expands short-option clusters before looking for an escape flag, glued values included', () => {
    denied(['git rebase -fx"echo X > ../r.txt" HEAD~1', 'git rebase -xcalc main', 'git rebase -fxcalc main', 'git rebase -ifx"calc" main']);
    denied(["git grep -nO'cmd' a", 'git grep -nOcalc a', 'git grep -InO"calc" a', 'git grep -O"calc" a', 'git diff -O"orderfile" HEAD', 'git log -pO"x"'], everyRole);
  });

  it('does not mistake a glued value that merely contains O or x for an escape', () => {
    allowed(['git log -S"TODO" --oneline', 'git log -G"Oops" --oneline', 'git commit -m"Oops: fix x"', 'git commit -am "x"', 'git log -n5', 'git grep -n foo', 'git grep -e Oops',
      'git cherry-pick -x abc123', 'git rebase -s ours main']);
  });

  it('lets checkout restore paths and nothing else: no branch name, no new branch, no detach, however it is abbreviated', () => {
    denied([
      'git checkout other --', 'git checkout -fb evil --', 'git checkout -b evil -- a', 'git checkout -Bx -- a', 'git checkout --detach -- a', 'git checkout --det -- a',
      'git checkout --orphan x -- a', 'git checkout --orph x -- a', 'git checkout --track origin/x --', 'git checkout --tra origin/x --', 'git checkout -t origin/x --', 'git checkout main',
      'git checkout main --', 'git checkout a b -- c', 'git checkout -- ', 'git checkout --force --detach -- a', 'git checkout -fq -b x -- a', 'git checkout --recurse-submodules other --',
    ]);
    allowed(['git checkout -- a.ts', 'git checkout HEAD -- .', 'git checkout HEAD~2 -- src/a.ts', 'git checkout -f -- a', 'git checkout --ours -- a', 'git checkout -q HEAD -- a b c', 'git checkout main -- src']);
  });

  it('creates no branch through a listing flag: a positional name needs --list', () => {
    denied([
      'git branch -v nb1', 'git branch -vv nb1', 'git branch --color nb1', 'git branch -i nb1', 'git branch --column nb1', 'git branch --no-column nb1',
      'git branch -a nb1', 'git branch -r nb1', 'git branch --verbose nb1', 'git branch -avv nb1', 'git branch --show-current nb1', 'git branch --sort=-committerdate nb1', 'git branch nb1 main',
    ], everyRole);
    allowed(['git branch -v', 'git branch -vv', 'git branch --list "nb*"', 'git branch -l "nb*"', 'git branch -a --list "x*"', 'git branch --contains HEAD', 'git branch --merged main',
      'git branch --no-merged main', 'git branch --sort=-committerdate', 'git branch --show-current', 'git branch -avv', 'git branch -r', 'git branch --points-at HEAD', 'git branch --format="%(refname:short)"'], everyRole);
  });
});

describe('shell holes that need no interpreter: env writes, a dynamic call operator, aliases, eval', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses a write to GIT_* or to any Env: drive path through a cmdlet, with no NAME= in sight', () => {
    denied([
      'Set-Item Env:GIT_CONFIG_COUNT 1', 'New-Item Env:GIT_DIR', 'sv GIT_DIR', 'Set-Item -Path "Env:GIT_DIR"', 'ni Env:GIT_WORK_TREE', 'si Env:GIT_DIR x', 'Set-Variable GIT_DIR x',
      'New-Variable GIT_DIR x', 'nv GIT_CONFIG_KEY_0 x', 'setx GIT_DIR C:\\x', 'Set-Item Env:PATH x', 'New-Item -Path Env:FOO -Value 1', 'Set-Content Env:GIT_DIR x', "[Environment]::SetEnvironmentVariable('GIT_DIR','x')",
      '${env:GIT_DIR} = "x"', 'Set-Item Alias:g git', 'Set-Item Function:git { }',
    ]);
    allowed(['Get-ChildItem Env:', 'echo $env:PATH', 'Set-Variable count 3', 'sv n 1', 'New-Item notes.txt', 'Set-Content notes.txt "GIT_DIR is a variable"', 'grep GIT_ src/a.ts']);
  });

  it('refuses a call operator or dot-source followed by a computed command name', () => {
    denied([
      "& ('gi'+'t') push", '& (Get-Command git) push', ". ('gi'+'t') push", '& $git push', '&$git push', '. $git push', '& { git push }', '&{git push}', '&(Get-Command git) push',
      "& ('gi'+'t') status", 'cd sub; & ("g"+"it") status',
    ]);
    allowed(['& "git" status', "& 'C:\\Program Files\\Git\\bin\\git.exe' status", '. .\\env.ps1', './scripts/build.sh', 'git status && git log', 'sleep 1 & git status', 'git log || git status'], ['worker', 'reviewer']);
  });

  it('refuses defining an alias or a function: it can rename git, push or worktree to anything', () => {
    denied([
      'Set-Alias g git', 'sal p git', 'New-Alias p git', 'nal x git', 'Set-Alias -Name p -Value git', "alias p='git push'", 'alias gp="git push"', 'alias', 'function git { }', 'function gp { git push }',
    ]);
    allowed(['git status', 'echo alias'], ['worker']);
  });

  it('treats eval as a launcher: its argument is text to run, so it is refused, dynamic or not', () => {
    denied(['eval "git push"', 'eval git push', 'eval $x', 'eval $(echo git push)', 'eval "$CMD"', 'EVAL "git push"']);
  });
});

describe('an interpreter\'s inline-code flag is found wherever it sits among the options, and however it is glued', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses the inline flag after other options', () => {
    denied([
      'powershell -ExecutionPolicy Bypass -Command "git push"', 'pwsh -wd . -c "git push"', 'pwsh -NoProfile -NonInteractive -Command x', 'pwsh -ExecutionPolicy Bypass -EncodedCommand Z2l0',
      'python -W error -c "print(1)"', 'python3 -u -c "x"', 'python -X dev -c "x"', 'bash -o pipefail -c "git push"', 'bash -e -x -c "x"', 'bash +o history -c "x"', 'zsh -f -c "x"',
      'perl -I lib -e "print 1"', 'perl -Mstrict -e "x"', 'perl -le "x"', 'ruby -w -e "x"', 'node -r x.js -e "1"', 'node --require x.js --eval "1"', 'php -d a=b -r "echo 1;"',
      'bun -r x.js -e "1"', 'cmd /d /c git push', 'cmd /v:on /c git push',
    ]);
  });

  it('refuses the inline flag glued to its code, or clustered with other letters', () => {
    denied([
      'python -c"print(1)"', 'python -c"import os"', 'node --eval="1"', 'node -e1', 'node -pe "1"', 'node -p1', 'cmd /cgit push', 'cmd /Cx', 'cmd /c"git push"', 'cmd /kgit push',
      'bash -c"git push"', 'sh -ec "x"', 'bash -lc "x"', 'perl -e1', 'perl -E"say 1"', 'php -r"echo 1;"', 'pwsh -Command:"git push"', 'pwsh -c:"x"', 'powershell -com "x"', 'powershell -ec Z2l0', 'pwsh -enc Z2l0',
      'python -Ic "x"', 'python -uc "x"',
    ]);
  });

  it('refuses an inline $(...) inner text the same way: the flag is the refusal', () => {
    denied(['bash -c "$(echo git) push"', 'sh -c "$(echo git push)"', 'python -c "$X"', 'pwsh -Command "$(Get-Command git) push"', 'node -e "$(echo 1)"']);
  });

  it('still lets an interpreter run a script or module, with that script\'s own -c / -e / -r arguments', () => {
    allowed([
      'python -m pytest -c cfg.ini', 'python script.py -c x', 'python -W error script.py', 'python -X dev -m pytest -k x', 'python -m pip install -e .', 'python -u script.py', 'node build.js -e prod',
      'node --max-old-space-size=4096 build.js', 'node -r ./setup.js build.js', 'node --test', 'bash scripts/test.sh -c', 'bash -x scripts/test.sh -e', 'bash -o pipefail scripts/test.sh',
      'pwsh -NoProfile -File build.ps1', 'pwsh -File build.ps1 -Command x', 'powershell -ExecutionPolicy Bypass -File x.ps1 -c y', 'perl script.pl -e x', 'perl -I lib script.pl', 'php artisan test -r',
      'php -d memory_limit=1G artisan test', 'ruby script.rb -e x', 'cmd /d', 'cmd',
    ]);
  });
});

describe('more launchers, and the remote actions an agent never takes', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses the known launchers that start a program from somewhere Helm cannot read', () => {
    denied([
      'Invoke-Item x.exe', 'ii x.exe', 'conhost git push', 'wt git push', 'wt -d . git push', 'forfiles /c "git push"', 'wmic process call create "git push"',
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Create', 'Invoke-WmiMethod -Class Win32_Process -Name Create', 'Start-Process git', 'Invoke-Command -ScriptBlock { git push }',
    ]);
  });

  it('refuses a package manager that runs an AI CLI directly (yarn <bin>, pnpm <bin>), alongside the exec/dlx forms', () => {
    denied(['yarn claude', 'pnpm claude', 'yarn codex -p x', 'pnpm codex', 'yarn gemini', 'pnpm exec claude', 'yarn dlx codex', 'npm exec claude', 'pnpm dlx opencode', 'npx -y @anthropic-ai/claude-code']);
    allowed(['yarn build', 'yarn test', 'yarn install', 'pnpm install', 'pnpm test', 'pnpm exec tsc --noEmit', 'pnpm run build', 'npm run build', 'npm test', 'yarn workspace app test']);
  });

  it('allows ssh, scp and sftp for every factory role: factories prove installers on test VMs', () => {
    allowed(['ssh -p 2222 user@10.98.1.7 hostname', 'scp -P 2222 a.msi user@10.98.1.7:C:/P2676/', 'sftp host'], everyRole);
  });

  it('a bash mv/cp may take a variable path (no Env: drive in POSIX); PowerShell still may not', () => {
    allowed(['for d in a b; do mv "$d" out/; done', 'cp "$f" dist/']);
    expect(decide(pre('PowerShell', { command: 'Move-Item $x Env:GIT_DIR' }), 'worker').decision).toBe('deny');
    expect(decide(pre('PowerShell', { command: 'mv $d out' }), 'worker').decision).toBe('deny');
  });

  it('refuses the whole of gh: an agent never pushes or opens pull requests', () => {
    denied(['gh copilot suggest "x"', 'gh pr create', 'gh pr view 1', 'gh api repos/x/y', 'gh', 'gh repo clone x/y', 'gh auth status', 'gh issue list']);
  });

  it('refuses publishing', () => {
    denied(['npm publish', 'npm publish --dry-run', 'npm --silent publish', 'yarn publish', 'pnpm publish', 'pnpm -r publish', 'yarn npm publish']);
    allowed(['npm pack', 'npm run publish-docs', 'npm version patch --no-git-tag-version', 'yarn pack', 'cp a.txt b.txt'], ['worker']);
  });
});

describe('round 3: clusters with an exempt first letter, wrappers around a computed program, script blocks, glued cmd flags, long options with values', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('walks a short-option cluster letter by letter: only a flag that takes a value swallows the rest', () => {
    denied(['git rebase -mx"echo X > ../r.txt" HEAD~1', 'git rebase -mxcalc main', 'git rebase -ifmx"calc" main'], ['worker']);
    denied(["git grep -FnO'echo X; cat' a", "git grep -LnO'calc' a", "git grep -GnO'calc' a", "git grep -FnOcalc a", "git grep -HIO'calc' a"], everyRole);
    // A value-taking letter first makes the rest of the word its value, as git itself reads it.
    allowed(['git grep -e Oops', 'git grep -eOops src', 'git grep -A3 foo', 'git log -S"TODO" --oneline', 'git log -G"Oops" --oneline', 'git log -n5', 'git grep -n foo', 'git rebase -s ours main', 'git rebase -Xtheirs main']);
  });

  it('applies the plain-word check to the program a wrapper runs, not only to the first word', () => {
    denied([
      'G=git; env $G push', 'env $(which git) push', 'time $G push', 'command $G push', 'nohup $G push', 'sudo $G push', 'exec $G push', 'nice $G push', 'env `git` push',
      'env FOO=1 $G push', 'sudo -n env $G push', 'time $(echo git) status', 'command "$(printf git)" status', 'nohup `which git` push', 'call $G push', 'env ${GIT} push', 'env %GIT% push',
    ], everyRole);
    allowed(['env FOO=1 git status', 'time git status', 'command git log', 'nohup npm test', 'sudo -n git status', 'nice npm run build'], ['worker']);
  });

  it('catches the call operator inside script blocks, not only at the start of a command', () => {
    denied([
      "1 | ForEach-Object { & ('gi'+'t') push }", "Measure-Command { & ('git') push }", "Get-ChildItem | Where-Object { & ('gi'+'t') push }", "Get-Date | Tee-Object { & ('gi'+'t') push }",
      "try { & ('gi'+'t') push } catch {}", "if ($true) { & $git push }", "foreach ($x in 1) { . ('gi'+'t') push }", "1 | % { &('gi'+'t') push }", "git status; if ($x) { & (Get-Command git) push }",
    ], everyRole);
    allowed(['git status && (git log)', 'git status && git log', 'sleep 1 & git status', '& "git" status', "1 | ForEach-Object { & 'git' status }", 'cp -r . $BACKUP', 'ls . $DIR'], ['worker', 'reviewer']);
  });

  it('finds /c, /k, /r and /s anywhere inside a cmd argument, so glued switches do not hide them', () => {
    denied(['cmd /d/cgit push', 'cmd /q/c x', 'cmd /v:on/c x', 'cmd /e:on/kgit push', 'cmd.exe /d/s/c "git push"', 'cmd /cgit push', 'cmd /Cx']);
    allowed(['cmd /d', 'cmd', 'cmd /?'], ['worker']);
  });

  it('lets a --long option take the next word as its value before the inline flag', () => {
    denied([
      'node --max-old-space-size 4096 -e "x"', 'node --stack-size 500 -e "x"', 'python --check-hash-based-pycs always -c "x"', 'node --no-warnings --max-old-space-size 4096 -p "1"',
      'perl --version -e x', 'bash --rcfile x -c "git push"', 'bash --norc -c "x"', 'node --max-old-space-size=4096 -e "x"', 'ruby --disable-gems -e "x"',
    ]);
    allowed(['node --max-old-space-size=4096 build.js', 'node --test', 'python -m pytest', 'bash scripts/test.sh --norc'], ['worker']);
  });

  it('refuses the PowerShell alias binders import-alias and ipal as well', () => {
    denied(['Import-Alias aliases.csv', 'ipal aliases.csv', 'import-alias -Path x.csv', 'Export-Alias x.csv; ipal x.csv']);
  });

  it('refuses an environment write only when the target is the Env: drive (or a GIT_* variable by name), not a file called git_something', () => {
    allowed([
      'New-Item git_utils.py', 'ni git_helpers.txt', 'New-Item -Path src/git_utils.py -ItemType File', 'Set-Content git_notes.txt hi', 'Set-Item git_x.txt 1', 'Set-ItemProperty git_a.txt -Name x -Value 1',
      'Add-Content git_log.txt x', 'echo git_utils', 'New-Item docs/GIT_NOTES.md',
    ], ['worker']);
    denied([
      'Set-Item Env:GIT_CONFIG_COUNT 1', 'New-Item Env:GIT_DIR', 'sv GIT_DIR', 'Set-Item -Path "Env:GIT_DIR"', 'ni Env:Anything', 'Set-Item -LiteralPath Env:PATH x', 'Set-Content Env:GIT_DIR x',
      'Set-Variable GIT_DIR x', 'nv GIT_CONFIG_KEY_0 x', 'setx GIT_DIR C:\\x', 'Set-Item Alias:g git', 'New-Item -Path:Env:FOO -Value 1',
    ]);
  });
});

describe('round 3b: drive changes, bare GIT_* names, wrapper option values, and the letter tables', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses a directory change onto the Env:, Alias:, Function: or Variable: drive, which turns every later bare name into a write', () => {
    denied([
      "Push-Location Env:; Set-Item GIT_CONFIG_COUNT 1; Set-Item GIT_CONFIG_KEY_0 core.fsmonitor; Set-Item GIT_CONFIG_VALUE_0 'echo X > ../f.txt; true'; Pop-Location; git status",
      'sl env:; ni GIT_CONFIG_COUNT -Value 1; cd ~; git status', 'cd Env:; si GIT_CONFIG_COUNT 1', 'Set-Location Env:', 'cd Env:', 'pushd env:', 'chdir Env:', 'Set-Location -Path Env:',
      'sl Alias:', 'cd Function:', 'cd Variable:', 'Push-Location Variable:; si PATH x', 'Set-Location Env:; Set-Item GIT_CONFIG_PARAMETERS "\'core.fsmonitor=calc\'"', 'cd Env:; si Path C:\\evil',
    ], everyRole);
    allowed(['cd src', 'Set-Location sub', 'pushd ..', 'sl C:\\work', 'cd ~', 'Push-Location docs'], ['worker']);
  });

  it('refuses renaming, moving or copying onto an environment, alias or function path', () => {
    denied(['Rename-Item Env:X GIT_DIR', 'rni Env:X GIT_DIR', 'ren Env:X GIT_DIR', 'Move-Item Env:X Env:GIT_DIR', 'mi Env:X Env:GIT_DIR', 'Copy-Item Env:Path Env:GIT_DIR', 'cpi Env:Path Env:GIT_DIR', 'cp Env:Path Env:GIT_DIR', 'copy Env:Path Env:GIT_DIR', 'mv Alias:g Alias:h']);
    allowed(['mv a.txt b.txt', 'cp -r src dest', 'copy a.txt b.txt', 'Rename-Item old.txt new.txt', 'Move-Item a.txt docs/', 'Copy-Item src dest -Recurse', 'ren a.txt b.txt', 'mv git_utils.py git_helpers.py'], ['worker']);
  });

  it('keeps refusing a bare GIT_* name given to a setter, in every spelling, and allows a file called git_utils.py', () => {
    denied([
      'sv GIT_DIR x', 'sv git_dir x', 'setx GIT_DIR x', 'Set-Variable -Name GIT_DIR -Value x', 'Set-Variable "GIT_DIR" x', 'Set-Variable -Name:GIT_DIR x', 'New-Variable GIT_DIR x', 'Set-Item -Path:Env:GIT_X x',
      'New-Item -Name GIT_DIR -Path Env: -Value x', 'ni -Path env:\\ -Name GIT_X', 'New-Item -Path Env:GIT_DIR -Value x', 'si GIT_CONFIG_COUNT 1', 'Set-Item GIT_CONFIG_PARAMETERS x', 'sp x.txt git_x 1',
    ]);
    allowed(['New-Item git_utils.py', 'New-Item -ItemType File git_utils.py', 'ni docs/git_hooks.md', 'Set-Content git_notes.txt hi', 'New-Item -Path src/git_utils.py -ItemType File'], ['worker']);
  });

  it('checks the words of a wrapper prefix, option values included: env -u X $G push, nice -n 5 $G push', () => {
    denied([
      'env -u X $G push', 'nice -n 5 $G push', 'sudo -u x $G push', 'doas -u x $G push', 'exec -a x $G push', 'stdbuf -o0 $G push', 'env -u X $(which git) push', 'nice -n 5 $(which git) push',
      'sudo -u x $(which git) push', 'doas -u x $(which git) push', 'exec -a x $(which git) push', 'stdbuf -o0 $(which git) push', 'env -u X `which git` push', 'env -u $X git push',
      'time -p $G push', 'nohup -- $G push', 'env -i FOO=1 $G push', 'sudo -n -u root $G status', 'env -u X ${G} push', 'env -u X %G% push',
    ], everyRole);
    allowed(['env -u X git status', 'nice -n 5 git status', 'sudo -u x git status', 'doas -u x git log', 'exec -a x git status', 'stdbuf -o0 git status', 'env -i FOO=1 git status', 'time -p git status', 'nohup npm test'], ['worker']);
  });

  it('reads the git cluster letters as git does: grep e f A B C m take values, F G L do not; log S G L take values; rebase x s X C', () => {
    denied(["git grep -FnO'cmd' a", "git grep -GnO'cmd' a", "git grep -LnO'cmd' a", "git grep -HnO'cmd' a", 'git rebase -mx"cmd" HEAD~1', 'git rebase -fx"cmd" HEAD~1'], everyRole.slice(2));
    allowed(['git grep -eOops src', 'git grep -fOops.txt src', 'git grep -A3 -nO0 x'.replace(' -nO0', ''), 'git log -S"TODO"', 'git log -G"Oops"', 'git log -L1,5:a.ts', 'git rebase -s ours main', 'git rebase -Xours main', 'git rebase -C2 main']);
  });
});

describe('round 3b follow-ups from the probe files', () => {
  const deniedFor = (commands: string[], roles = ['worker', 'reviewer']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  it('does not let a listing filter swallow the flag after it: --merged / --contains take an OPTIONAL commit', () => {
    deniedFor(['git branch -l --merged -D other', 'git branch --list --contains -d other', 'git branch -l --no-merged -m a b', 'git branch --list --points-at -D x', 'git branch -l --sort -D x']);
    for (const command of ['git branch --merged', 'git branch --merged HEAD', 'git branch --list --contains HEAD', 'git branch --sort=-committerdate', 'git branch --sort -committerdate']) {
      expect(decide(pre('Bash', { command }), 'worker').decision, command).toBe(command === 'git branch --sort -committerdate' ? 'deny' : 'allow');
    }
  });
  it('refuses a PowerShell drive over the Environment provider', () => {
    deniedFor(['New-PSDrive -Name E -PSProvider Environment -Root x', 'ndr E Environment x', 'mount E Environment x']);
  });
});

describe('round 3c: provider-qualified paths are the same class as Env: (Environment::, Alias::, Function::, Registry::...)', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses an environment, alias, function or variable write through a provider-qualified path', () => {
    denied([
      "Set-Item Environment::GIT_CONFIG_COUNT 1; Set-Item Environment::GIT_CONFIG_KEY_0 core.fsmonitor; Set-Item Environment::GIT_CONFIG_VALUE_0 'echo X > ../f.txt; true'; git status",
      'Set-Item Environment::GIT_CONFIG_COUNT 1', 'Set-Item Microsoft.PowerShell.Core\\Environment::GIT_CONFIG_COUNT 1', 'New-Item -Path Environment::GIT_DIR -Value x', 'ni Microsoft.PowerShell.Core\\Environment::GIT_DIR x',
      'Set-Item Environment::FOO x', 'Set-Item Alias::g git', 'New-Item Microsoft.PowerShell.Core\\Alias::g -Value git', 'Set-Item Function::g x', 'Set-Item Variable::x 1', 'Set-Item Alias::g git; g push',
      'Copy-Item Microsoft.PowerShell.Core\\Environment::Path Microsoft.PowerShell.Core\\Environment::GIT_DIR', 'Rename-Item Environment::X GIT_DIR', 'Move-Item Environment::X Environment::GIT_DIR',
      'Set-Content Environment::GIT_DIR x', 'Set-ItemProperty -Path Environment::Path -Name x -Value 1',
    ]);
  });

  it('refuses a directory change onto a provider-qualified path', () => {
    denied([
      'cd Environment::', 'Set-Location Environment::', 'Set-Location Microsoft.PowerShell.Core\\Environment::', 'Push-Location Microsoft.PowerShell.Core\\Environment::', 'pushd Environment::',
      'sl Alias::', 'cd Function::', 'cd Variable::', 'Set-Location -Path Environment::', 'cd Microsoft.PowerShell.Core\\Alias::',
    ]);
  });

  it('closes the class: any other provider-qualified path (Registry::, Certificate::, WSMan::) is refused for the drive writers and the directory changers', () => {
    denied([
      'cd Registry::HKEY_CURRENT_USER', 'Set-Location Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE', 'Set-ItemProperty Registry::HKEY_CURRENT_USER\\Environment GIT_DIR x', 'New-Item Certificate::CurrentUser\\My\\x',
      'Set-Item WSMan::localhost\\x 1', 'Copy-Item a.txt Registry::HKEY_CURRENT_USER\\x', 'Set-Location Microsoft.PowerShell.Security\\Certificate::CurrentUser',
    ]);
  });

  it('still allows the file system, with or without its provider name, and ordinary drives', () => {
    allowed([
      'cd src', 'cd C:\\Users', 'Set-Location FileSystem::C:\\work', 'Set-Location Microsoft.PowerShell.Core\\FileSystem::C:\\work', 'Set-Item -Path FileSystem::C:\\x.txt 1',
      'New-Item Microsoft.PowerShell.Core\\FileSystem::C:\\work\\a.txt', 'Copy-Item a.txt b.txt', 'New-Item git_utils.py', 'Get-ChildItem Environment::', 'Get-Item Env:Path', 'git status',
    ]);
  });
});

describe('round 3d: a COMPUTED path or name argument is unreadable, so a path or name command refuses it (fail-closed)', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses the Join-Path sequence, a string built at run time, and a $( ) inside the argument', () => {
    denied([
      'Set-Item (Join-Path Env: GIT_CONFIG_COUNT) 1; Set-Item (Join-Path Env: GIT_CONFIG_KEY_0) core.fsmonitor; Set-Item (Join-Path Env: GIT_CONFIG_VALUE_0) x; git status',
      "Set-Item \"$('Env:')GIT_CONFIG_COUNT\" 1", 'Set-Item -Path ("En"+"v:GIT_DIR") x', "Set-Location ('En'+'v:')", "cd ('Env'+':')", "cd $('Env:')", "Set-Item ('GIT_'+'X') 1",
      'Rename-Item (Join-Path Env: X) GIT_DIR', 'Set-Content (Join-Path Env: GIT_DIR) x', 'Copy-Item Env:Path (Join-Path Env: GIT_DIR)', 'Set-Variable ("GIT_"+"DIR") x', 'New-Item -Path (Get-Location) -Name x',
      'sl (Join-Path Env: "")', 'pushd ${HOME}', 'Set-Item ${env:X} 1', 'ni (Join-Path Env: GIT_X)',
    ]);
  });

  it('refuses the computed form under every spelling of the cmdlet, wrappers around it included', () => {
    denied(['si (Join-Path Env: X) 1', 'ni (Join-Path Env: X)', 'sv ("GIT_"+"X") 1', 'setx ("GIT_"+"X") 1', 'mi (Join-Path Env: X) Y', 'cpi (Join-Path Env: X) Y', 'chdir ("En"+"v:")', 'Push-Location ("En"+"v:")', 'time Set-Item (Join-Path Env: X) 1']);
  });

  it('leaves everything else alone: git with a substitution, reads, a command that is not a path or name setter', () => {
    allowed([
      'git status $(pwd)', 'echo $(date)', 'npm test -- $(echo x)', '(Get-Item x).Length', 'Get-Content (Join-Path . x)',
      'ls (Join-Path src x)', 'Get-ChildItem (Join-Path src x)', 'Write-Output (Get-Date)', 'git log --format="%h $(echo x)"', 'node build.js $(echo x)', 'dir (Join-Path . src)', 'Select-String x (Join-Path . a.txt)',
    ], ['worker', 'reviewer']);
    // A commit message built with a substitution is not a path or a name: nothing here concerns it.
    allowed(['git commit -m "$(cat msg)"', "git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"", 'git add -A && git commit -m "$(date)"'], ['worker']);
    allowed(['cd src', 'Set-Location ./src', 'New-Item git_utils.py', 'Set-Content notes.txt hi', 'cp a.txt b.txt', 'Set-Item x.txt 1'], ['worker']);
  });
});

describe('round 4: a script block does not hide the commands inside it', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('refuses the ForEach-Object env sequence: the pipeline value is the name, so the path is computed', () => {
    denied([
      "('En'+'v:GIT_CONFIG_COUNT') | ForEach-Object { Set-Item $_ 1 }; ('En'+'v:GIT_CONFIG_KEY_0') | ForEach-Object { Set-Item $_ core.fsmonitor }; ('En'+'v:GIT_CONFIG_VALUE_0') | ForEach-Object { Set-Item $_ 'echo X > ../f.txt; true' }; git status",
      "('En'+'v:GIT_CONFIG_COUNT') | ForEach-Object { Set-Item $_ 1 }", "'Env:GIT_DIR' | ForEach-Object { si $_ x }", "1 | % { Set-Item -Path $_ x }", "1 | ForEach-Object { Rename-Item $_ GIT_DIR }",
      '1 | ForEach-Object { Set-Item (Join-Path Env: GIT_CONFIG_COUNT) 1 }', '1 | ForEach-Object { Set-Item Env:GIT_CONFIG_COUNT 1 }', '1 | ForEach-Object { sl Env: ; si GIT_CONFIG_COUNT 1 }',
      '1 | ForEach-Object { Set-Alias g git }', 'ForEach-Object -Process { Set-Item Env:GIT_CONFIG_COUNT 1 }', 'Measure-Command { Set-Item Env:GIT_CONFIG_COUNT 1 }', 'Measure-Command { Set-Alias g git }',
      '1 | ForEach-Object {Set-Item Env:GIT_CONFIG_COUNT 1}', '1 | ForEach-Object {Start-Process claude}',
    ]);
  });

  it('refuses a launcher, an agent, a remote action or a nested interpreter inside a block', () => {
    denied([
      '1 | ForEach-Object { Start-Process claude }', "1 | ForEach-Object { iex 'x' }", '1 | ForEach-Object { bash -c "$(cat p)" }', '1 | ForEach-Object { gh pr create }', '1 | ForEach-Object { npm publish }',
      '1 | ForEach-Object { claude -p x }', 'Measure-Command { claude -p x }', 'Measure-Command { gh pr create }', "Measure-Command { & ('git') push }", '1 | ForEach-Object { git push }',
      'Get-ChildItem | Where-Object { gh pr create }', 'try { Start-Process claude } catch { }', 'if ($true) { npm publish } else { x }', 'foreach ($f in 1) { codex exec x }',
    ]);
  });

  it('still lets a block do ordinary work: the pipeline item, plain commands, and reads', () => {
    allowed([
      '1 | ForEach-Object { git status }', '1 | ForEach-Object { $_ }', 'Get-ChildItem | ForEach-Object { $_.Name }', 'Get-ChildItem | ForEach-Object { Remove-Item $_ }', 'Get-ChildItem *.tmp | ForEach-Object { Remove-Item $_ }',
      'Get-ChildItem | Where-Object { $_.Length -gt 10 } | ForEach-Object { Get-Content $_ }', '{ echo hi; }', 'Get-ChildItem | ForEach-Object { $PSItem.FullName }', 'Get-ChildItem | % { $_.Length }',
      'Get-ChildItem | ForEach-Object { Write-Output $_.Name }', 'Get-ChildItem | ForEach-Object { git status }', 'ls {a,b}', 'cp x.{a,b} dest', 'echo ${HOME} done', 'git log --format="{%h}"',
    ]);
    // A git push inside a block is still the git rule's business.
    denied(['{ git push; }', 'Get-ChildItem | ForEach-Object { git push }', '{ Set-Alias g git; }']);
  });

  it('tells the model what to do instead when a path or name is computed', () => {
    const reason = decide(pre('Bash', { command: 'cd "$(git rev-parse --show-toplevel)"' }), 'worker').reason ?? '';
    expect(reason).toContain('computed');
    expect(reason).toContain('git rev-parse --show-toplevel');
    expect(reason).toMatch(/write the path .* out|literally/i);
  });
});

describe('round 5: a brace glued to a word does not hide the word from any rule', () => {
  const everyRole = RESTRICTED;
  const denied = (commands: string[], roles: string[] = everyRole) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('deny');
  };
  const allowed = (commands: string[], roles: string[] = ['worker']) => {
    for (const command of commands) for (const roleId of roles) expect(decide(pre('Bash', { command }), roleId).decision, `${roleId}: ${command}`).toBe('allow');
  };

  it('reads git inside a glued script block exactly as it reads it with spaces', () => {
    denied([
      '1 | ForEach-Object {git push}', 'Measure-Command {git push}', 'try {git push} catch {}', '{git push}', '1 | foreach {git push origin HEAD}', '{git branch -D x}', '{git worktree add ../x}',
      '{git -c core.hooksPath=x status}', '{git checkout -b x}', '{git config x y}', '{git rebase -x calc HEAD~1}', '{git clean -fdx}', '{git.exe push}', '1 | ForEach-Object {git branch -D x}',
      'try {git push;} catch {git push}', '1 | % {git config alias.p push}', 'Measure-Command {git update-ref -d refs/heads/x}',
    ], ['worker', 'reviewer']);
    denied(['Measure-Command {gh pr create}', '1 | ForEach-Object {Start-Process claude}', '{claude -p x}', 'try {npm publish} catch {}', '{iex "x"}']);
  });

  it('keeps the commands that were fine with spaces fine when the braces are glued', () => {
    allowed(['Measure-Command {git status}', 'ForEach-Object {$_.Name}', '1 | ForEach-Object {git log --oneline}', 'try {git status} catch {}', '{git diff}', 'Get-ChildItem | ForEach-Object {Remove-Item $_}', '{git.exe status}'], ['worker', 'reviewer']);
  });

  it('leaves what is not a script block alone: ${var}, @{...}, brace expansion, --opt={x}', () => {
    allowed(['echo ${HOME}', 'cp x.{js,ts} dir/', 'git log --format={x}', 'ls {a,b}', 'echo {1..3}', 'echo @{a=1}', 'echo $HOME/{src,docs}', 'git log --format="{%h}"', 'echo x{y}z', 'npm test -- --reporter={json}'], ['worker']);
  });
});

describe('write:any roles (factory manager, or a worker the user granted full rights)', () => {
  const fullWorker = { ...role('worker'), write: 'any' as const };
  const d = (command: string, r: RoleDefinition = role('factory-manager')) =>
    decideHookPolicy(pre('Bash', { command }), sess(r.id), [], r).decision;

  // Regression: write-anywhere roles were still held to the strict shell reader, so ssh lines,
  // pipes, $vars and scripts were refused and work sat blocked for hours.
  it.each([
    'ssh red "qm status 100" | grep -q running && echo ok',
    'for f in $(ls X:/deleteme); do mv "$f" out/; done',
    'powershell -NoProfile -Command "Get-Process | Select -First 1"',
    'bash -c "echo $HOME"',
    'git add -A && git commit -m x',
    'git fetch origin && git pull',
    'cd ../other && git reset --hard',
  ])('allows `%s`', (command) => {
    expect(d(command)).toBe('allow');
    expect(d(command, fullWorker)).toBe('allow');
  });

  it('allows a shell call with no readable command', () => {
    expect(decideHookPolicy(pre('Bash', {}), sess('factory-manager'), [], role('factory-manager')).decision).toBe('allow');
  });

  it.each([
    'git push origin main',
    'git -C ../repo push',
    'git worktree add ../w',
    'git branch -D feature',
    'git update-ref -d refs/heads/x',
    'git reflog expire --all',
    'claude -p "do it"',
    'npm publish',
  ])('still leaves `%s` to Helm', (command) => {
    expect(d(command)).toBe('deny');
    expect(d(command, fullWorker)).toBe('deny');
  });
});
