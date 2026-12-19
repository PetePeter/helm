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
 * A write:any role is trusted: its shell calls skip the strict reader and keep
 * only the Helm-owned guards (git push/worktree/branch/ref, AI CLIs, publish).
 *
 * Known limit: a shell redirect (`echo x > file`) is not parsed. Codex roles are
 * sandboxed by their spawn args; for the others the write tools are the lever.
 */
import * as path from 'node:path';
import type { RoleDefinition } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';
import type { HookEvent } from './hook-normaliser.js';
import type { HookPolicyDecision } from './hook-policy.js';
import { COMMAND_KEYS, collectToolPaths, isInsideReal, toolText, touchesGitMetadata } from './hook-tool-input.js';
import { OPAQUE, shellCommands, wordVariants, type ShellCommand } from './shell-words.js';
import { changesDirectory, fullRightsShellRefusal, strictShellRefusal } from './shell-strict.js';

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
    const missingNote = role ? '' : ` (role "${effective.id}" is not defined, so Helm treats it as read-only)`;
    if (!tool) {
      // A tool call that names no tool cannot be checked against anything: a restricted role does not get to make one.
      return effective.write === 'any' ? null : deny(`Helm could not tell which tool this call is, so a restricted role (${effective.id}) may not make it${missingNote}.`);
    }
    if (WRITE_TOOLS.has(tool)) return decideWrite(event, session, effective, tool, missingNote);
    if (tool.startsWith('mcp__') && !isHelmTool(tool)) {
      const foreign = decideForeignMcp(event, session, effective, tool);
      if (foreign) return foreign;
      // A tool the user listed for the role is allowed to exist, not to run a shell: a command it carries is read like any other.
    }
    // Any tool whose input carries a command string is a shell, whatever its name (Monitor, shell_command, a future one).
    if (SHELL_TOOLS.has(tool) || (!isHelmTool(tool) && toolText(event, COMMAND_KEYS) !== undefined)) {
      if (effective.write === 'any') return decideFullRightsShell(event);
      return decideShell(event, session, effective.write === 'worktree' ? 'worktree' : 'none');
    }
    return null;
  } catch (error) {
    return deny(`Helm could not check this tool call against your role (${String(error)}); it is refused rather than guessed at.`);
  }
}

/** Helm's own MCP tools (plan_create, factory_spawn, ...) are how a factory works; they are gated by Helm's own MCP gates. */
const isHelmTool = (tool: string): boolean => tool.startsWith('mcp__helm__');

/**
 * Another MCP server's tool is a program Helm cannot see into (a file writer, a shell, a browser): a
 * restricted role gets none of them unless the role lists them in `mcpAllow` (exact names, or `prefix*`).
 * Guessing from a tool's name which ones write files was a list of holes. A listed tool that carries a
 * path is still held to the worktree for a worker.
 */
function decideForeignMcp(
  event: HookEvent,
  session: SessionInfo,
  role: Pick<RoleDefinition, 'id' | 'write' | 'extraWriteRoots'> & { mcpAllow?: string[] },
  tool: string,
): HookPolicyDecision | null {
  if (role.write === 'any') return null;
  const allowed = (role.mcpAllow ?? []).some(entry => {
    const pattern = entry.toLowerCase();
    return pattern.endsWith('*') ? tool.startsWith(pattern.slice(0, -1)) : tool === pattern;
  });
  if (!allowed) {
    return deny(
      `The tool ${event.toolName} belongs to an MCP server other than Helm, and your role "${role.id}" has not been given it: Helm cannot see what it does. ` +
      'Ask the user to list it in the role (role_set, mcpAllow), or use Helm\'s own tools.',
    );
  }
  return role.write === 'worktree' && collectToolPaths(event.toolInput).length > 0 ? decideWrite(event, session, role, tool, '') : null;
}

function decideWrite(
  event: HookEvent,
  session: SessionInfo,
  role: Pick<RoleDefinition, 'id' | 'write' | 'extraWriteRoots'>,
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
  const targets = tool === 'apply_patch' ? patchTargets(event) : collectToolPaths(event.toolInput);
  if (targets.length === 0) return deny('Helm could not read which file this write touches, so it is refused. Edit one file at a time with a plain path inside your worktree.');
  const root = path.resolve(base);
  // Folders the user granted the role outside its worktree (role_set extraWriteRoots): staging, evidence.
  const extraRoots = (role.extraWriteRoots ?? []).map(entry => path.resolve(entry));
  // EVERY path the call names must be inside (a second key can carry a second file), by real path
  // (a link inside the worktree must not lead out of it), and none may be git's own metadata.
  for (const target of targets) {
    // Whether the CLI expands `~`, `$HOME` or `%USERPROFILE%` itself is not something this policy can know: a path that leans on it is refused.
    if (/^~|\$|%[^%]+%|`/.test(target)) {
      return deny(`"${target}" uses a shell shorthand (~, $VAR, %VAR%) that Helm cannot resolve the way your CLI would: write the full path inside your worktree (${base}).`);
    }
    const absolute = path.resolve(resolveFrom, target);
    if (!isInsideReal(root, absolute)) {
      if (extraRoots.some(extra => isInsideReal(extra, absolute))) continue;
      const granted = extraRoots.length ? ` or its granted folders (${extraRoots.join(', ')})` : '';
      return deny(
        `Your role "${role.id}" writes only inside its worktree (${base})${granted}; "${target}" is outside it. If another file must change, ask your superior with session_send_text. ${WORKTREE_HELP}`,
      );
    }
    if (touchesGitMetadata(root, absolute)) {
      return deny(`"${target}" is git metadata (.git): hooks and config there would run with Helm's own git calls. Commit with plain git; Helm lands the branch. ${WORKTREE_HELP}`);
    }
  }
  return null;
}

function patchTargets(event: HookEvent): string[] {
  const text = toolText(event, PATCH_KEYS);
  if (!text) return [];
  return [...text.matchAll(PATCH_FILE), ...text.matchAll(PATCH_MOVE)].map(match => match[1].replace(/^["']|["']$/g, ''));
}

/**
 * A write-anywhere role (factory/sequence manager, worker) runs any command: ssh, pipes, $vars, scripts.
 * Strict parsing cost hours of blocked work, so it is not applied here. The only guard left is the
 * git Helm owns (push, worktree, branch delete), checked best-effort: what cannot be parsed is allowed.
 */
function decideFullRightsShell(event: HookEvent): HookPolicyDecision | null {
  const command = toolText(event, COMMAND_KEYS);
  if (!command) return null;
  let commands: ShellCommand[];
  try { commands = shellCommands(command); } catch { return null; }
  const refusal = fullRightsShellRefusal(commands);
  if (refusal) return deny(refusal.reason);
  for (const { words } of commands) {
    const verdict = helmOwnedGitVerdict(words);
    if (verdict) return verdict;
  }
  return null;
}

/** Git a write-anywhere role still leaves to Helm: push, worktrees, branch and ref surgery, history deletion. */
function helmOwnedGitVerdict(words: string[]): HookPolicyDecision | null {
  const tokens = words.map(word => wordVariants(word));
  const text = (index: number): string => tokens[index]?.[tokens[index].length - 1] ?? '';
  for (let at = 0; at < tokens.length; at++) {
    if (!tokens[at].some(variant => GIT_WORD.test(variant))) continue;
    let next = at + 1;
    // Skip global options; -C/-c take a value.
    while (next < tokens.length && text(next).startsWith('-')) next += /^-[Cc]$/.test(text(next)) ? 2 : 1;
    const subcommand = text(next).toLowerCase();
    const args = tokens.slice(next + 1).map((_, index) => text(next + 1 + index));
    if (subcommand === 'push' || subcommand === 'worktree' || subcommand === 'update-ref') return refusedByName(subcommand);
    if (subcommand === 'branch') {
      const verdict = branchVerdict(args);
      if (verdict) return verdict;
    }
    if (subcommand === 'reflog' && args.some(arg => /^(?:expire|delete)$/.test(arg))) return deny('`git reflog expire/delete` is refused: it destroys history Helm relies on.');
  }
  return null;
}

function decideShell(event: HookEvent, session: SessionInfo, scope: 'none' | 'worktree'): HookPolicyDecision | null {
  const command = toolText(event, COMMAND_KEYS);
  if (!command) return deny('Helm could not read this shell command, so it is refused. Send it as a plain command string.');
  const commands = shellCommands(command);
  // FAIL CLOSED: the call is allowed only if it resolves completely into plain commands (shell-strict.ts).
  const unreadable = strictShellRefusal(commands, { posix: event.toolName?.toLowerCase() === 'bash' });
  if (unreadable) return deny(unreadable.reason);
  // A directory change anywhere in the call moves every later git command somewhere this policy cannot see.
  const moves = changesDirectory(commands);
  // Where the shell starts: a worktree role's state-changing git must run from inside its worktree.
  const base = session.workingDir;
  const inWorktree = scope !== 'worktree' || !base || !event.cwd || isInsideReal(path.resolve(base), path.resolve(event.cwd));
  for (const words of commands.map(entry => entry.words)) {
    const verdict = gitEnvironmentVerdict(words) ?? gitVerdict(words, { scope, changesDirectory: moves, inWorktree });
    if (verdict) return verdict;
  }
  return null;
}

/** GIT_* environment variables reconfigure git without a flag: config keys, the git dir, the work tree, helper programs. */
const GIT_ENVIRONMENT = /(?:^|[^A-Za-z0-9_])\$?(?:env:)?GIT_[A-Z0-9_]+\s*=|env:\s*GIT_/i;
const GIT_ENVIRONMENT_NAME = /^\$env:GIT_[A-Z0-9_]+$/i;

function gitEnvironmentVerdict(words: string[]): HookPolicyDecision | null {
  if (words.some(word => GIT_ENVIRONMENT.test(word) || GIT_ENVIRONMENT_NAME.test(word))) {
    return deny('Setting a GIT_* environment variable (GIT_CONFIG_*, GIT_DIR, GIT_WORK_TREE, ...) is refused: it reconfigures git behind the policy. Run git plainly in your worktree.');
  }
  return null;
}

const GIT_WORD = /^(?:.*[\\/])?git(?:\.exe)?$/i;

/** Global options that only change how output is shown. Every other option before the subcommand is refused (`-c`, `-C`, `--config-env`, `--git-dir`, ...). */
const GIT_SAFE_GLOBAL_OPTIONS = new Set(['--no-pager', '-P', '--paginate', '-p', '--no-optional-locks', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-replace-objects', '--version', '--help']);

/** Read-only subcommands: every factory role may run them (a reviewer reads diffs; a manager reads status). */
const GIT_READ_ONLY = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe', 'shortlog', 'cat-file',
  'for-each-ref', 'show-ref', 'name-rev', 'merge-base', 'diff-tree', 'diff-index', 'diff-files', 'whatchanged', 'count-objects', 'check-ignore',
  'check-attr', 'version', 'help', 'branch', 'tag', 'reflog', 'range-diff', 'cherry', 'verify-commit',
]);
/** What a role with its own worktree adds: it changes its own checkout and branch, nothing shared. */
const GIT_WORKTREE_WRITES = new Set(['add', 'commit', 'restore', 'stash', 'rm', 'mv', 'checkout', 'merge', 'rebase', 'cherry-pick', 'revert', 'reset', 'apply', 'am']);

/** Flags that write a file wherever they are pointed, or run a program, on an otherwise read-only subcommand. */
const GIT_ESCAPE_LONG_OPTIONS = ['open-files-in-pager', 'exec', 'output', 'unsafe-paths', 'upload-pack', 'receive-pack', 'ext-diff'];

/**
 * A flag that writes a file wherever it is pointed, runs a program, or lifts a path check. Git accepts any
 * unambiguous abbreviation of a long option (`--out`, `--exe`, `--open`), so every prefix of three or more
 * characters counts. Short options come in CLUSTERS and take their value glued on (`-nO'cmd'`, `-mx"cmd"`),
 * so a cluster is walked letter by letter, as git reads it: a letter that takes a value swallows the REST
 * of the word (that is the value, not more letters), every other letter is a flag of its own. The escape
 * letters are `O` (a pager, for grep and the diff family) and `x` (an exec, for rebase).
 */
/** Per subcommand: which short letters take a value, and which letter is an escape. Only these subcommands have one (`commit -m"Oops"` has none). */
const GIT_SHORT_CLUSTERS: Record<string, { valueLetters: string; escapeLetters: string }> = {
  grep: { valueLetters: 'ABCefm', escapeLetters: 'O' },
  rebase: { valueLetters: 'sXC', escapeLetters: 'x' },
};
/** The diff family: -O is an order file (read-only there, refused anyway); -S, -G and -L take a glued value. */
for (const diffLike of ['diff', 'log', 'show', 'diff-tree', 'diff-index', 'diff-files', 'whatchanged', 'range-diff', 'shortlog', 'blame']) {
  GIT_SHORT_CLUSTERS[diffLike] = { valueLetters: 'SGL', escapeLetters: 'O' };
}

function isEscapeFlag(arg: string, subcommand: string): boolean {
  if (arg.startsWith('--')) {
    const name = arg.slice(2).split('=')[0].toLowerCase();
    return name.length >= 3 && GIT_ESCAPE_LONG_OPTIONS.some(option => option.startsWith(name));
  }
  if (!/^-[^-]/.test(arg)) return false;
  const cluster = GIT_SHORT_CLUSTERS[subcommand];
  if (!cluster) return false;
  for (const letter of arg.slice(1)) {
    if (cluster.escapeLetters.includes(letter)) return true;
    if (cluster.valueLetters.includes(letter)) return false; // the rest of the word is this flag's value
  }
  return false;
}
function gitVerdict(words: string[], context: { scope: 'none' | 'worktree'; changesDirectory: boolean; inWorktree: boolean }): HookPolicyDecision | null {
  const tokens = words.map(word => wordVariants(word));
  const text = (index: number): string => tokens[index]?.[tokens[index].length - 1] ?? '';
  for (let at = 0; at < tokens.length; at++) {
    if (!tokens[at].some(variant => GIT_WORD.test(variant))) continue;
    let next = at + 1;
    while (next < tokens.length && text(next).startsWith('-')) {
      if (!GIT_SAFE_GLOBAL_OPTIONS.has(text(next))) {
        return deny(`The git option \`${text(next)}\` before the subcommand is refused: -c, -C, --config-env, --git-dir and --work-tree reconfigure git or point it at another repository. Run git plainly from your worktree.`);
      }
      next++;
    }
    const subcommand = text(next).toLowerCase();
    const args = tokens.slice(next + 1).map((_, index) => text(next + 1 + index));
    if (!subcommand) continue; // `git`, `git --version`: nothing to run
    const refused = refusedByName(subcommand);
    if (refused) return refused;
    const readOnly = GIT_READ_ONLY.has(subcommand);
    const worktreeWrite = context.scope === 'worktree' && GIT_WORKTREE_WRITES.has(subcommand);
    if (!readOnly && !worktreeWrite) {
      return deny(
        `\`git ${subcommand.replace(OPAQUE, '$(...)')}\` is not on the list of git commands your role may run${context.scope === 'none' ? ' (read-only: status, log, diff, show, blame, grep, branch --list ...)' : ' (read-only ones, plus add, commit, restore, stash, rm, mv, checkout -- <paths>, merge, rebase, cherry-pick, revert, reset)'}. ` +
        'Aliases, config, remotes and anything unlisted are refused. Helm creates worktrees and branches (factory_spawn), lands and pushes them (factory_merge).',
      );
    }
    const escape = args.find(arg => isEscapeFlag(arg, subcommand));
    if (escape) return deny(`\`git ${subcommand} ${escape}\` is refused: that flag writes a file outside the repository or runs a program. Redirect output inside your worktree instead.`);
    if (subcommand === 'branch') {
      const verdict = branchVerdict(args);
      if (verdict) return verdict;
    }
    if (subcommand === 'tag') {
      const verdict = tagVerdict(args);
      if (verdict) return verdict;
    }
    if (subcommand === 'reflog' && args.some(arg => /^(?:expire|delete)$/.test(arg))) return deny('`git reflog expire/delete` is refused: it destroys history Helm relies on.');
    if (worktreeWrite) {
      const verdict = worktreeWriteVerdict(subcommand, args, context);
      if (verdict) return verdict;
    }
  }
  return null;
}

/** Subcommands with a specific, useful refusal (the Helm tool that does the job). Everything else unlisted gets the generic allow-list message. */
function refusedByName(subcommand: string): HookPolicyDecision | null {
  switch (subcommand) {
    case 'update-ref':
      return deny('`git update-ref` is refused: it moves and deletes branches behind Helm\'s back. Commit normally; factory_merge lands your branch.');
    case 'worktree':
      return deny(`Raw \`git worktree\` is refused: ${WORKTREE_HELP}`);
    case 'push':
      return deny('Raw `git push` is refused: nothing in a factory pushes except Helm, which pushes the target branch after factory_merge when the factory has pushToRemote on. Commit in your worktree and report to your superior.');
    case 'clean':
      return deny('`git clean` is refused: it deletes untracked files, and it is not on the list of git commands your role may run.');
    case 'config': case 'remote': case 'send-pack': case 'alias': case 'fetch': case 'pull': case 'clone': case 'init':
      return deny(`\`git ${subcommand}\` is not on the list of git commands your role may run: it changes configuration or talks to a remote. Helm does that (factory_spawn, factory_merge).`);
    default:
      return null;
  }
}

const GIT_BRANCH_SHOW_FLAGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current', '--no-color', '--color', '--column', '--no-column', '-i', '--ignore-case', '--abbrev', '--no-abbrev']);
/** Filters that take a commit or a format as their value (the next word, or glued with =). */
const GIT_BRANCH_VALUE_FILTERS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format']);

function branchVerdict(args: string[]): HookPolicyDecision | null {
  let list = false;
  const positional: string[] = [];
  const refuse = (arg: string) => deny(`\`git branch ${arg}\` is refused: renaming, copying, deleting, forcing or re-pointing a branch is Helm's job (factory_merge removes a merged worker branch). Listing is allowed: git branch --list, -a, -v.`);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const name = arg.split('=')[0];
    if (arg === '--list' || arg === '-l') { list = true; continue; }
    // The commit or format it takes is its value, not a name; but the value is optional, so a following flag (-D) is a flag, not a value.
    if (GIT_BRANCH_VALUE_FILTERS.has(name)) { if (!arg.includes('=') && i + 1 < args.length && !args[i + 1].startsWith('-')) i++; continue; }
    if (GIT_BRANCH_SHOW_FLAGS.has(name) || /^--(?:color|abbrev)=/.test(arg)) continue;
    if (/^-[^-]/.test(arg)) {
      // A cluster (-vv, -av, -vl): every letter must be a listing flag.
      const letters = arg.slice(1);
      if (![...letters].every(letter => 'avril'.includes(letter))) return refuse(arg);
      if (letters.includes('l')) list = true;
      continue;
    }
    if (arg.startsWith('-')) return refuse(arg);
    positional.push(arg);
  }
  if (positional.length > 0 && !list) {
    return deny('`git branch <name>` creates a branch, which is refused whatever listing flags come with it: Helm gives you your branch (factory_spawn). To list by pattern: git branch --list "<pattern>".');
  }
  return null;
}

/** Tags are shared, and a tag named like a branch changes what a bare `git merge <name>` means: listing only. */
const GIT_TAG_LIST_FLAGS = /^(?:-l|--list|-n\d*|--column|--no-column|--color(?:=.*)?|--no-color|-i|--ignore-case|-v|--verify|--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format)(?:=.*)?$/;

function tagVerdict(args: string[]): HookPolicyDecision | null {
  const positional: string[] = [];
  let listing = false;
  for (const arg of args) {
    if (GIT_TAG_LIST_FLAGS.test(arg)) { listing = listing || /^(?:-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)/.test(arg); continue; }
    if (arg.startsWith('-')) return deny(`\`git tag ${arg}\` is refused: creating, moving or deleting a tag is not part of your role (tags are shared). List them with git tag --list.`);
    positional.push(arg);
  }
  if (positional.length > 0 && !listing) return deny('`git tag <name>` creates a tag, which is refused: tags are shared. List them with git tag --list "<pattern>".');
  return null;
}

/** What `git checkout` may be told besides paths: exact names only, so no abbreviation can stand for a branch-changing one (--det, --orph, --tra). */
const GIT_CHECKOUT_LONG = new Set(['--force', '--quiet', '--ours', '--theirs', '--patch', '--overlay', '--no-overlay', '--progress', '--no-progress']);
const GIT_CHECKOUT_SHORT = new Set(['f', 'q', 'p']);

/**
 * `git checkout [<tree-ish>] -- <paths>` and nothing else. `git checkout other --` has the separator and
 * still switches branch, so paths must follow it, and at most one word may stand before it (a tree-ish to
 * restore from). Every flag is checked against an allow-list, letter by letter in a cluster.
 */
function checkoutVerdict(args: string[]): HookPolicyDecision | null {
  const refuse = () => deny('`git checkout` may only restore files in your worktree: `git checkout [<tree-ish>] -- <paths>`, with at least one path after `--`. Switching or creating branches (-b, -B, --detach, --orphan, --track, a branch name) is refused: Helm records your branch and factory_merge lands only that one.');
  const separator = args.indexOf('--');
  if (separator === -1 || separator === args.length - 1) return refuse();
  let positional = 0;
  for (const arg of args.slice(0, separator)) {
    if (arg.startsWith('--')) { if (!GIT_CHECKOUT_LONG.has(arg)) return refuse(); continue; }
    if (/^-[^-]/.test(arg)) { if (![...arg.slice(1)].every(letter => GIT_CHECKOUT_SHORT.has(letter))) return refuse(); continue; }
    positional++;
  }
  return positional > 1 ? refuse() : null;
}

function worktreeWriteVerdict(subcommand: string, args: string[], context: { changesDirectory: boolean; inWorktree: boolean }): HookPolicyDecision | null {
  if (context.changesDirectory) {
    return deny(`\`git ${subcommand}\` after a cd/pushd/Set-Location is refused: Helm cannot tell which checkout it would change. Run it from your worktree without changing directory.`);
  }
  if (!context.inWorktree) {
    return deny(`\`git ${subcommand}\` is refused because your shell is not inside your worktree: it could change the user's own checkout. Start the shell in your worktree.`);
  }
  if (subcommand === 'checkout') {
    const verdict = checkoutVerdict(args);
    if (verdict) return verdict;
  }
  if (subcommand === 'rebase' && args.some(arg => /^(?:--exec|-x)(?:=.*)?$/.test(arg))) return deny('`git rebase --exec` runs arbitrary commands and is refused.');
  if (subcommand === 'stash') {
    const action = args.find(arg => !arg.startsWith('-')) ?? 'push';
    if (!['push', 'pop', 'apply', 'list', 'show', 'save'].includes(action)) {
      return deny(`\`git stash ${action}\` is refused: it deletes stashes or creates branches. push, pop, apply, list, show are allowed.`);
    }
  }
  if (subcommand === 'rebase') {
    // `git rebase <upstream> <branch>` switches to <branch> first: only the current branch is ever rebased.
    const valueFlags = new Set(['--onto', '-s', '--strategy', '-X', '--strategy-option', '-C', '--exec', '-x']);
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (valueFlags.has(args[i])) { i++; continue; }
      if (!args[i].startsWith('-')) positional.push(args[i]);
    }
    if (positional.length > 1) return deny('`git rebase <upstream> <branch>` would switch you to another branch, which is refused: rebase only your current branch, `git rebase <upstream>`.');
  }
  return null;
}
