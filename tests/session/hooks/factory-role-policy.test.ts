/**
 * Factory role hook policy. Real HookEvent / SessionInfo / RoleDefinition in,
 * decision out. The load-bearing properties:
 * 1. A role's write limit holds for every write tool of every hooked CLI.
 * 2. Raw git worktree / branch delete / push is denied for ALL factory roles.
 * 3. FAIL CLOSED: anything the policy cannot read for a factory role denies,
 *    while an adhoc session keeps today's fail-open behaviour.
 * 4. Every deny names the Helm alternative.
 */
import { describe, expect, it } from 'vitest';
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
