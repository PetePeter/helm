/**
 * Factory role policy — the hook layer of the Software Factory's enforcement.
 *
 * Unlike the deny rules (user data, FAIL OPEN), this policy confines a session
 * to its role and FAILS CLOSED: a write whose target cannot be read, a shell
 * call with no readable command, a role that cannot be found, or any error all
 * deny. A model that reaches a dead end is told what to do instead; a model
 * that finds a hole in a fail-open check would be exactly the one it was for.
 *
 * Every reason names the Helm tool that does the job properly, because the CLI
 * feeds it back to the model.
 *
 * Known limit: a shell redirect (`echo x > file`) is not parsed. Codex roles are
 * sandboxed by their spawn args; for the others the write tools are the lever.
 */
import * as path from 'node:path';
import type { RoleDefinition } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';
import type { HookEvent } from './hook-normaliser.js';
import type { HookPolicyDecision } from './hook-policy.js';
import { COMMAND_KEYS, FILE_PATH_KEYS, isInside, toolString, toolText } from './hook-tool-input.js';

const WRITE_TOOLS = new Set([
  'edit', 'multiedit', 'write', 'notebookedit', 'apply_patch', 'create', 'str_replace_editor', 'write_file', 'edit_file', 'create_file',
]);
const SHELL_TOOLS = new Set(['bash', 'powershell', 'pwsh', 'shell', 'local_shell', 'exec_command', 'execute']);
const PATCH_KEYS = ['input', 'patch', 'diff', 'command', 'cmd'];
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/gm;
const PATCH_MOVE = /^\*\*\* Move to: (.+?)\s*$/gm;

const deny = (reason: string): HookPolicyDecision => ({ decision: 'deny', reason });
const WORKTREE_HELP = 'Helm manages worktrees and branches: the manager makes one with factory_spawn and lands it with factory_merge.';

/**
 * `null` means the policy has no opinion and the ordinary deny rules decide.
 * `role === null` is a session naming a role nobody could find: treated as
 * write:none, never as unrestricted.
 */
export function decideFactoryRole(
  event: HookEvent,
  session: SessionInfo,
  role: RoleDefinition | null,
): HookPolicyDecision | null {
  try {
    const effective = role ?? { id: session.factoryRoleId ?? 'unknown', write: 'none' as const };
    const tool = event.toolName?.toLowerCase();
    if (!tool) return null;
    const missingNote = role ? '' : ` (role "${effective.id}" is not defined, so Helm treats it as read-only)`;
    if (WRITE_TOOLS.has(tool)) return decideWrite(event, session, effective, tool, missingNote);
    if (SHELL_TOOLS.has(tool)) return decideShell(event);
    return null;
  } catch (error) {
    return deny(`Helm could not check this tool call against your role (${String(error)}); it is refused rather than guessed at.`);
  }
}

function decideWrite(
  event: HookEvent,
  session: SessionInfo,
  role: Pick<RoleDefinition, 'id' | 'write'>,
  tool: string,
  missingNote: string,
): HookPolicyDecision | null {
  if (role.write === 'any') return null;
  if (role.write === 'none') {
    return deny(
      `Your role "${role.id}" never changes files${missingNote}. Delegate the change: the manager spawns a worker with factory_spawn; a reviewer reports findings to its superior with session_send_text.`,
    );
  }
  const base = session.workingDir;
  if (!base) return deny(`Your worktree is unknown, so this write is refused. ${WORKTREE_HELP}`);
  const resolveFrom = event.cwd ?? base;
  const targets = tool === 'apply_patch' ? patchTargets(event) : singleTarget(event);
  if (targets.length === 0) return deny('Helm could not read which file this write touches, so it is refused. Edit one file at a time with a plain path inside your worktree.');
  const stray = targets.find(target => !isInside(path.resolve(base), path.resolve(resolveFrom, target)));
  if (stray) {
    return deny(
      `Your role "${role.id}" writes only inside its worktree (${base}); "${stray}" is outside it. If another file must change, ask your superior with session_send_text. ${WORKTREE_HELP}`,
    );
  }
  return null;
}

function singleTarget(event: HookEvent): string[] {
  const target = toolString(event, FILE_PATH_KEYS);
  return target ? [target] : [];
}

function patchTargets(event: HookEvent): string[] {
  const text = toolText(event, PATCH_KEYS);
  if (!text) return [];
  return [...text.matchAll(PATCH_FILE), ...text.matchAll(PATCH_MOVE)].map(match => match[1].replace(/^["']|["']$/g, ''));
}

function decideShell(event: HookEvent): HookPolicyDecision | null {
  const command = toolText(event, COMMAND_KEYS);
  if (!command) return deny('Helm could not read this shell command, so it is refused. Send it as a plain command string.');
  for (const segment of command.split(/[;&|\n]+/)) {
    const verdict = gitVerdict(segment);
    if (verdict) return verdict;
  }
  return null;
}

/** Git options that take a separate value, so the value is not mistaken for the subcommand. */
const GIT_OPTIONS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

function gitVerdict(segment: string): HookPolicyDecision | null {
  // `$(git push)`, backticks and subshells glue the opener to the word: peel them (and closers) off.
  const tokens = segment.trim().split(/\s+/).map(token => token.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=)?(?:\$\(|\$\{|[("'`])*|[)"'`}]+$/g, ''));
  for (let at = 0; at < tokens.length; at++) {
    if (!/^(?:.*[\\/])?git(?:\.exe)?$/i.test(tokens[at])) continue;
    let next = at + 1;
    while (next < tokens.length && tokens[next].startsWith('-')) {
      // An alias can rename push or worktree to anything, so no alias may be defined on the command line.
      if (tokens[next] === '-c' && /^alias\./i.test(tokens[next + 1] ?? '')) {
        return deny('Defining a git alias on the command line (`git -c alias.…`) is refused: it can hide push, worktree and branch deletion. Helm does those: factory_spawn, factory_merge.');
      }
      next += GIT_OPTIONS_WITH_VALUE.has(tokens[next]) ? 2 : 1;
    }
    const subcommand = tokens[next]?.toLowerCase();
    const rest = tokens.slice(next + 1);
    if (subcommand === 'update-ref') {
      return deny('`git update-ref` is refused: it moves and deletes branches behind Helm\'s back. Commit normally; factory_merge lands your branch.');
    }
    if (subcommand === 'worktree') {
      return deny(`Raw \`git worktree\` is refused: ${WORKTREE_HELP}`);
    }
    if (subcommand === 'push') {
      return deny('Raw `git push` is refused: nothing in a factory pushes except Helm, which pushes the target branch after factory_merge when the factory has pushToRemote on. Commit in your worktree and report to your superior.');
    }
    if (subcommand === 'branch' && rest.some(arg => arg === '--move' || /^-[A-Za-z]*[mM][A-Za-z]*$/.test(arg))) {
      return deny('Renaming a branch is refused: Helm finds your work by its branch name, so factory_merge could no longer land it. Keep the branch you were given.');
    }
    if (subcommand === 'branch' && rest.some(arg => arg === '--delete' || /^-[A-Za-z]*[dD][A-Za-z]*$/.test(arg))) {
      return deny('Deleting branches with `git branch -d/-D` is refused: factory_merge deletes a worker branch once it is merged and its worktree removed.');
    }
  }
  return null;
}
