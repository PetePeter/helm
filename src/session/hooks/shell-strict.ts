/**
 * FAIL-CLOSED shell reading for a restricted role.
 *
 * Principle: a shell call is allowed only if the lexer (shell-words.ts) resolves it COMPLETELY into plain
 * commands. Anything that runs text the policy cannot see, or hides what a command is, is refused, with
 * a reason that tells the model what to do instead. Listing the bad commands one by one lost to every
 * new spelling, so the question asked here is "can I see exactly what runs?", not "is this one on my list?".
 *
 * Refused:
 *  - a command or program name that is not plain text: a command substitution, a variable, a backtick,
 *    a PowerShell escape, a cmd caret, a script block (`$(which git) push`, `$G push`, `g`it`, `gi^t`);
 *  - an interpreter run on inline text (`sh -c`, `bash -lc`, `pwsh -Command`, `cmd /c`, `python -c`,
 *    `node -e`, `perl -e`, `iex`, `Invoke-Expression`), or fed text by a pipe, a heredoc or a here-string
 *    (`echo ... | sh`, `sh <<EOF`): the text is a program this policy never reads;
 *  - launchers that run another command from somewhere this policy cannot see: `Start-Process`, `start`,
 *    `env -S` / `env -C`, `timeout`, `wsl`, `xargs`, `runas`, scheduled-task makers;
 *  - another AI CLI, however it is launched.
 * A script FILE (`bash build.sh`, `node tool.js`, `python -m pytest`) is allowed: what a script does is a
 * documented residual, not something a command-line reader can know.
 */
import { OPAQUE, wordVariants, type ShellCommand } from './shell-words.js';

/** The characters of a plain program word: letters, digits, path separators, drive colon, dot, dash, plus, @ and spaces of a quoted path. */
const PLAIN_PROGRAM = /^[A-Za-z0-9_.+\-/\\: @~()]+$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const AI_CLIS = new Set(['claude', 'codex', 'copilot', 'gemini', 'opencode', 'aider', 'cursor-agent', 'amp', 'goose', 'qwen', 'crush', 'cline', 'droid', 'kiro', 'kiro-cli', 'kimi', 'auggie', 'openhands', 'qodercli']);

/** Run the next word as a program and change nothing else that matters here. They are looked through, not refused. */
const TRANSPARENT = new Set(['env', 'sudo', 'doas', 'command', 'exec', 'nohup', 'time', 'nice', 'call', 'builtin', 'stdbuf', 'ionice', 'unbuffer']);
const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUNNER_VERBS = new Set(['exec', 'dlx', 'x']);

/** Run another command from somewhere this policy cannot read: refused outright. */
const REFUSED_LAUNCHERS = new Map<string, string>([
  ['start-process', 'Start-Process'], ['saps', 'Start-Process'], ['start', 'start'], ['iex', 'iex'], ['invoke-expression', 'Invoke-Expression'],
  ['invoke-command', 'Invoke-Command'], ['icm', 'Invoke-Command'], ['start-job', 'Start-Job'], ['timeout', 'timeout'], ['wsl', 'wsl'],
  ['xargs', 'xargs'], ['runas', 'runas'], ['setsid', 'setsid'], ['schtasks', 'schtasks'], ['at', 'at'], ['crontab', 'crontab'], ['watch', 'watch'],
  ['parallel', 'parallel'], ['eval', 'eval'],
  ['invoke-item', 'Invoke-Item'], ['ii', 'Invoke-Item'], ['conhost', 'conhost'], ['wt', 'wt'], ['forfiles', 'forfiles'], ['wmic', 'wmic'],
  ['invoke-cimmethod', 'Invoke-CimMethod'], ['invoke-wmimethod', 'Invoke-WmiMethod'],
]);

/** Remote actions an agent never takes: Helm lands work (factory_merge) and pushes it; nothing opens a pull request or publishes a package. ssh/scp/sftp are allowed (the user's call: factories test on VMs). */
const REMOTE_ACTIONS = new Map<string, string>([
  ['gh', 'The GitHub CLI (gh) is refused for your role: agents never push, open pull requests or call GitHub. Helm lands your work with factory_merge.'],
]);

/** Defining an alias or a function can rename git, push or worktree to anything the policy never sees. */
const NAME_BINDERS = new Set(['set-alias', 'sal', 'new-alias', 'nal', 'alias', 'function', 'filter', 'import-alias', 'ipal']);

/**
 * Cmdlets that write to a PATH or by NAME. The Env:, Alias:, Function: and Variable: drives are an
 * environment, alias or function write (`Set-Item Env:GIT_DIR`); only those targets count for a path
 * (a file called git_utils.py is just a file). A BARE name is an environment write too once the shell
 * stands on one of those drives (`cd Env:; si GIT_CONFIG_COUNT 1`), so a GIT_* name given to a setter is
 * refused as well, and a directory change onto one of the drives is refused outright.
 */
const ITEM_WRITERS = new Set(['set-item', 'si', 'new-item', 'ni', 'set-itemproperty', 'sp', 'new-itemproperty', 'set-variable', 'sv', 'new-variable', 'nv', 'setx']);
/** Their text is content, not a name: only a drive PATH counts. */
const CONTENT_WRITERS = new Set(['set-content', 'sc', 'add-content', 'ac']);
/** Moving, renaming or copying onto a drive path creates the variable, alias or function there. */
const FILE_MOVERS = new Set(['rename-item', 'rni', 'ren', 'move-item', 'mi', 'mv', 'copy-item', 'cpi', 'cp', 'copy']);
/** The POSIX binaries among them: under bash a variable path for these is just a file path. */
const POSIX_MOVERS = new Set(['mv', 'cp']);
/** `Env:`, `Environment::` and `Microsoft.PowerShell.Core\Environment::` (also Alias, Function, Variable): the same place, spelled three ways. */
const DRIVE_TARGET = /^(?:-\w+:)?["']?(?:[\w.]+\\)?(?:env(?:ironment)?|alias|function|variable):/i;
/** The one provider a path command may name with `::`; every other provider (Registry::, Certificate::, WSMan::, ...) is refused without a list. */
const FILESYSTEM_PATH = /^(?:-\w+:)?["']?(?:[\w.]+\\)?filesystem::/i;
const usesOtherProvider = (args: readonly string[]): boolean => args.some(arg => arg.includes('::') && !FILESYSTEM_PATH.test(arg));
/** Setters that take a variable NAME, not a path: a `::` in their text is a .NET static (`[Environment]::NewLine`), not a provider. */
const VARIABLE_SETTERS = new Set(['set-variable', 'sv', 'new-variable', 'nv', 'setx']);
const GIT_NAME_ARG = /^(?:-[a-z]+:?)?["']?git_[a-z0-9_*?]+["']?$/i;
/** A PowerShell drive over the Environment provider (`New-PSDrive -PSProvider Environment`) would stand for Env: under another letter. */
const DRIVE_MAKERS = new Set(['new-psdrive', 'ndr', 'mount']);
const DIRECTORY_CHANGER_NAMES = new Set(['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location']);

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'csh', 'tcsh']);
const POWERSHELLS = new Set(['pwsh', 'powershell', 'powershell_ise']);
const CMD = new Set(['cmd']);

/**
 * How to find an interpreter's inline-code flag among its options. The options come BEFORE the script
 * or module, in any order, with values of their own (`python -W error -c`, `node -r x.js -e`,
 * `perl -I lib -e`, `bash -o pipefail -c`), and the flag can be glued to its code or clustered with
 * other letters (`-c"x"`, `-e1`, `-pe`, `-lc`). `valueFlags` take the next word as their value;
 * `glued` prefixes carry their value in the same word (`-Wignore`, `-Mstrict`); `stop` ends the options
 * (`python -m mod`: what follows is the module's own).
 */
interface InlineSpec {
  label: string;
  inlineLetters: string;
  inlineLong?: RegExp;
  valueFlags: Set<string>;
  glued: string[];
  stop?: Set<string>;
  stopLetters?: string;
  plusOptions?: boolean;
}
const INTERPRETERS: Array<{ names: RegExp; spec: InlineSpec }> = [
  { names: /^(?:sh|bash|zsh|dash|ksh|fish|ash|csh|tcsh)$/, spec: { label: 'sh -c', inlineLetters: 'c', valueFlags: new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']), glued: [], plusOptions: true } },
  { names: /^(?:python[0-9.]*|py|pypy[0-9]*)$/, spec: { label: 'python -c', inlineLetters: 'c', valueFlags: new Set(['-W', '-X', '-Q']), glued: ['-W', '-X', '-Q'], stop: new Set(['-m']), stopLetters: 'm' } },
  { names: /^(?:node|nodejs|bun|deno)$/, spec: { label: 'node -e', inlineLetters: 'ep', inlineLong: /^--(?:eval|print)(?:=|$)/, valueFlags: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--input-type', '--env-file']), glued: [] } },
  { names: /^(?:perl|ruby|lua|rscript)$/, spec: { label: 'perl/ruby -e', inlineLetters: 'eE', valueFlags: new Set(['-I', '-r', '-C']), glued: ['-M', '-m', '-I', '-r', '-x', '-C', '-d'] } },
  { names: /^php$/, spec: { label: 'php -r', inlineLetters: 'rRBE', valueFlags: new Set(['-d', '-c', '-z', '-f']), glued: ['-d', '-c', '-z', '-f'] } },
];

function hasInlineFlag(args: readonly string[], spec: InlineSpec): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (spec.stop?.has(arg)) return false;
    if (!(arg.startsWith('-') || (spec.plusOptions && arg.startsWith('+')))) return false; // the script or code: the rest is its own
    if (spec.valueFlags.has(arg)) { i++; continue; }
    if (spec.inlineLong?.test(arg)) return true;
    if (arg.startsWith('--') || arg.startsWith('+')) {
      // A long option with no `=` may take the next word as its value (`--max-old-space-size 4096 -e`, `--check-hash-based-pycs always -c`).
      if (arg.startsWith('--') && !arg.includes('=') && i + 1 < args.length && !/^[-+]/.test(args[i + 1])) i++;
      continue;
    }
    if (spec.glued.some(prefix => arg.startsWith(prefix) && arg.length > prefix.length)) continue;
    for (const letter of arg.slice(1)) {
      if (spec.inlineLetters.includes(letter)) return true;
      if (spec.stopLetters?.includes(letter)) return false;
    }
  }
  return false;
}

/** PowerShell takes any unambiguous prefix of -Command and -EncodedCommand (`-c`, `-com`, `-e`, `-ec`, `-enc`), with an optional `:value`. */
function powershellInline(args: readonly string[]): boolean {
  for (const arg of args) {
    const name = arg.toLowerCase().replace(/^[-/]/, '').replace(/:.*$/s, '');
    if (!/^[-/]/.test(arg) || name === '') continue;
    if ('file'.startsWith(name)) return false; // -File <script> [its own arguments]
    if ('command'.startsWith(name) || 'encodedcommand'.startsWith(name) || name === 'ec') return true;
  }
  return false;
}

export interface ShellRefusal { reason: string }

/** The program a word names, read as written (a Windows path keeps its backslashes) and as a shell would read it. */
function programNames(word: string): string[] {
  return wordVariants(word).map(variant => variant.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '').toLowerCase());
}

/** Skip leading `NAME=value` assignments. */
function firstProgramIndex(words: string[]): number {
  let index = 0;
  while (index < words.length && ASSIGNMENT.test(words[index])) index++;
  return index;
}

/** The program a command actually runs, looking through transparent wrappers (`env X=1 sudo -n git ...`); null when none. */
export function effectiveProgram(command: ShellCommand): { name: string; word: string; args: string[] } | null {
  let index = firstProgramIndex(command.words);
  for (let hops = 0; hops < 8 && index < command.words.length; hops++) {
    const name = programNames(command.words[index])[0];
    if (!TRANSPARENT.has(name)) return { name, word: command.words[index], args: command.words.slice(index + 1) };
    index++;
    // The wrapper's own flags and assignments, then the program.
    while (index < command.words.length && (command.words[index].startsWith('-') || ASSIGNMENT.test(command.words[index]))) index++;
  }
  return null;
}

/**
 * The words of a wrapper prefix, option values included. `env -u X $G push` and `nice -n 5 $G push` read
 * as "the program is X / 5" to anything that skips the options, so every word up to and including the
 * second literal word (a value, then the program) must be plain text: no substitution, no variable, no
 * backtick, no percent sign.
 */
function wrapperPrefixRefusal(command: ShellCommand): ShellRefusal | null {
  const words = command.words;
  let index = firstProgramIndex(words);
  if (index >= words.length || !TRANSPARENT.has(programNames(words[index])[0])) return null;
  let literals = 0;
  for (; index < words.length && literals < 2; index++) {
    const word = words[index];
    if (ASSIGNMENT.test(word)) continue; // FOO=1 is an assignment, not a program word
    const flag = word.startsWith('-');
    const plain = !word.includes(OPAQUE) && (flag ? !/[$%`]/.test(word) : PLAIN_PROGRAM.test(word));
    if (!plain) {
      return refuse(
        `Helm cannot tell what "${word.replace(OPAQUE, '$(...)')}" is: the words after a wrapper (env, time, command, nohup, sudo, doas, exec, nice, stdbuf), its option values included, must be plain text, not a substitution, a variable or a backtick. ` +
        'Write the command out as plain text.',
      );
    }
    if (!flag && !ASSIGNMENT.test(word) && !TRANSPARENT.has(programNames(word)[0])) literals++;
  }
  return null;
}

/** Flags whose next word is a PATH or a NAME, and flags whose next word is some other value (so it is not mistaken for the path). PowerShell takes any unambiguous prefix of a parameter name. */
const PATH_FLAG_NAMES = ['path', 'literalpath', 'name', 'destination', 'newname', 'pspath'];
const VALUE_FLAG_NAMES = ['value', 'itemtype', 'type', 'encoding', 'include', 'exclude', 'credential', 'attributes', 'propertytype'];
const HOLDS_VARIABLE = /\$|%[^%\s]+%|`/;

/** Does the word in a path or name position (the first positional, or what -Path/-Name/-Destination take) hold a variable? A later positional is a value, not a path. */
function pathArgIsVariable(args: readonly string[]): boolean {
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.length > 1 && arg.startsWith('-') && !/^-\d/.test(arg)) {
      const colon = arg.indexOf(':');
      const name = (colon === -1 ? arg : arg.slice(0, colon)).slice(1).toLowerCase();
      const glued = colon === -1 ? undefined : arg.slice(colon + 1);
      if (name && PATH_FLAG_NAMES.some(flag => flag.startsWith(name))) {
        const value = glued ?? args[i + 1];
        if (value !== undefined && HOLDS_VARIABLE.test(value)) return true;
        if (glued === undefined) i++;
      } else if (name && glued === undefined && VALUE_FLAG_NAMES.some(flag => flag.startsWith(name)) && i + 1 < args.length && !args[i + 1].startsWith('-')) {
        i++; // -Value x, -ItemType File: the next word is that flag's value
      }
      continue;
    }
    if (!positional) {
      positional = true;
      if (HOLDS_VARIABLE.test(arg)) return true;
    }
  }
  return false;
}

/** `env -S` runs a string as a command line and `env -C` changes directory: neither can be followed. */
function envRefusal(command: ShellCommand): ShellRefusal | null {
  let index = firstProgramIndex(command.words);
  for (let hops = 0; hops < 8 && index < command.words.length; hops++) {
    const name = programNames(command.words[index])[0];
    if (!TRANSPARENT.has(name)) return null;
    index++;
    while (index < command.words.length && (command.words[index].startsWith('-') || ASSIGNMENT.test(command.words[index]))) {
      const word = command.words[index].toLowerCase();
      if (name === 'env' && (/^--(?:split-string|chdir)(?:=|$)/.test(word) || /^-[a-z]*[sc][a-z]*(?:=|$)/.test(word) && word !== '-i')) {
        return refuse('`env -S` and `env -C` run text or change directory where Helm cannot follow, so they are refused for your role.');
      }
      index++;
    }
  }
  return null;
}

/** `cd`, `pushd`, `Set-Location` and the like: the rest of the call runs somewhere the policy cannot see. */
const DIRECTORY_CHANGERS = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location', 'pop-location']);

/**
 * A script block hides the commands inside it from the program-position checks: in
 * `1 | ForEach-Object { Start-Process claude }` the words are one command whose program is
 * ForEach-Object. The lexer gives every script-block brace a word of its own (glued or not: `{git push}`
 * is `{`, `git`, `push`, `}`; `${var}`, `@{...}` and `{a,b}` stay inside their word), so a command's
 * words are cut at those and each piece is checked as a command of its own.
 */
export function scriptBlockSegments(words: readonly string[]): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  const flush = () => { if (current.length > 0) segments.push(current); current = []; };
  for (const word of words) {
    if (word === '{' || word === '}') { flush(); continue; }
    current.push(word);
  }
  flush();
  return segments;
}

function segmentsOf(command: ShellCommand): ShellCommand[] {
  return scriptBlockSegments(command.words).map((words, index) => ({
    words,
    heredoc: index === 0 && command.heredoc,
    pipedFrom: index === 0 && command.pipedFrom,
    ...(command.computed ? { computed: true } : {}),
  }));
}

export function changesDirectory(commands: readonly ShellCommand[]): boolean {
  return commands.flatMap(segmentsOf).some(command => {
    const program = effectiveProgram(command);
    return program ? DIRECTORY_CHANGERS.has(program.name) : false;
  });
}

const refuse = (reason: string): ShellRefusal => ({ reason });

/** The first reason this call cannot be read completely, or null. */
/**
 * `posix`: the call runs in a POSIX shell (the Bash tool). There a variable path (`mv "$d" out/`) is just a
 * file path: Env:, Alias:, Function: and Variable: drives exist only in PowerShell, which is what the
 * variable-path refusal guards.
 */
export function strictShellRefusal(commands: readonly ShellCommand[], options: { posix?: boolean } = {}): ShellRefusal | null {
  for (const command of commands) {
    for (const segment of segmentsOf(command)) {
      const refusal = commandRefusal(segment, options.posix === true);
      if (refusal) return refusal;
    }
  }
  return null;
}

/**
 * The few refusals a write-anywhere role still gets, best-effort (what cannot be read is allowed):
 * starting another AI CLI (use factory_spawn) and publishing a package. Git is checked by the caller.
 */
export function fullRightsShellRefusal(commands: readonly ShellCommand[]): ShellRefusal | null {
  for (const command of commands) {
    for (const segment of segmentsOf(command)) {
      const ai = nestedAiCli(segment);
      if (ai) return refuse(`Starting another AI CLI (${ai}) from a shell is refused: it would run outside Helm. Spawn a session with factory_spawn instead.`);
      const program = effectiveProgram(segment);
      if (program && PACKAGE_RUNNERS.has(program.name) && program.args.filter(arg => !arg.startsWith('-')).slice(0, 2).some(arg => arg.toLowerCase() === 'publish')) {
        return refuse('Publishing a package is refused: agents never publish. Report to your superior.');
      }
    }
  }
  return null;
}

function commandRefusal(command: ShellCommand, posix: boolean): ShellRefusal | null {
  const start = firstProgramIndex(command.words);
  const programWord = command.words[start];
  if (programWord === undefined) return null; // only assignments: `FOO=bar`
  // `$_` and `$PSItem` (`ForEach-Object { $_.Name }`) are the pipeline item, not a program name; what follows them is not a command.
  if (/^\$(?:_|psitem)(?![A-Za-z0-9])/i.test(programWord)) return null;
  // `%` and `?` are PowerShell's own ForEach-Object and Where-Object.
  const pipelineAlias = programWord === '%' || programWord === '?';
  if (!pipelineAlias && (programWord.includes(OPAQUE) || !PLAIN_PROGRAM.test(programWord))) {
    return refuse(
      `Helm cannot tell which program "${programWord.replace(OPAQUE, '$(...)')}" is: a command name made of a substitution, a variable, a backtick, a caret or a script block is refused for your role. ` +
      'Write the command out as plain text.',
    );
  }
  const prefix = wrapperPrefixRefusal(command);
  if (prefix) return prefix;
  const program = effectiveProgram(command);
  if (!program) return null;
  // The same plain-word rule for the program a WRAPPER runs: `env $G push`, `time $(which git) push`, `sudo `git` push`.
  if (program.word !== programWord && (program.word.includes(OPAQUE) || !PLAIN_PROGRAM.test(program.word))) {
    return refuse(
      `Helm cannot tell which program "${program.word.replace(OPAQUE, '$(...)')}" is: the program a wrapper (env, time, command, nohup, sudo, exec, nice) runs must be plain text too, not a substitution, a variable or a backtick. ` +
      'Write the command out as plain text.',
    );
  }
  const { name, args } = program;

  const launcher = REFUSED_LAUNCHERS.get(name);
  if (launcher) {
    return refuse(`\`${launcher}\` runs another command from somewhere Helm cannot read, so it is refused for your role. Run the command directly, one plain command at a time.`);
  }
  const remote = REMOTE_ACTIONS.get(name);
  if (remote) return refuse(remote);
  if (PACKAGE_RUNNERS.has(name) && args.filter(arg => !arg.startsWith('-')).slice(0, 2).some(arg => arg.toLowerCase() === 'publish')) {
    return refuse('Publishing a package is refused for your role: agents never publish. Report to your superior.');
  }
  if (NAME_BINDERS.has(name)) {
    return refuse(`\`${name}\` defines an alias or function, which can rename git, push or worktree to anything Helm never sees, so it is refused for your role. Write the command out.`);
  }
  const onDrive = args.some(arg => DRIVE_TARGET.test(arg));
  const pathCommand = (ITEM_WRITERS.has(name) && !VARIABLE_SETTERS.has(name)) || CONTENT_WRITERS.has(name) || FILE_MOVERS.has(name) || DIRECTORY_CHANGER_NAMES.has(name);
  // A path or name that is computed (`Set-Item (Join-Path Env: X) 1`, `cd ('En'+'v:')`, `Set-Item "$('Env:')X" 1`) is unreadable, whatever it evaluates to.
  if ((pathCommand || VARIABLE_SETTERS.has(name)) && (command.computed || args.some(arg => arg.includes(OPAQUE)))) {
    return refuse(`\`${name}\`: its path or name is computed, which Helm cannot read, so it is refused for your role. Write the path or name out literally: for example run \`git rev-parse --show-toplevel\` first, then \`cd\` to the path it printed, and give the cmdlet that path as plain text.`);
  }
  // A VARIABLE in the path or name position (`Set-Item $_ 1` in `'Env:X' | ForEach-Object { ... }`) holds something this reader cannot see.
  if (!(posix && POSIX_MOVERS.has(name)) && (pathCommand || VARIABLE_SETTERS.has(name)) && pathArgIsVariable(args)) {
    return refuse(`\`${name}\`: its path or name is a variable (\`$_\`, \`$x\`), which Helm cannot read, so it is refused for your role. Write the path or name out literally, as plain text.`);
  }
  if (pathCommand && usesOtherProvider(args)) {
    return refuse(`\`${name}\` with a provider-qualified path (Environment::, Alias::, Registry::, Certificate::...) is refused for your role: only plain paths and FileSystem:: paths are allowed, because the other providers are the environment, the aliases, the registry and the rest of the machine's state.`);
  }
  const writesDrive = (ITEM_WRITERS.has(name) || CONTENT_WRITERS.has(name) || FILE_MOVERS.has(name)) && onDrive;
  const namesGit = ITEM_WRITERS.has(name) && args.some(arg => GIT_NAME_ARG.test(arg));
  if (writesDrive || namesGit) {
    return refuse(`\`${name}\` would set an environment variable, alias or function (an Env:/Alias:/Function:/Variable: path, or a GIT_* name): that reconfigures git and the shell behind the policy, so it is refused for your role.`);
  }
  if (DRIVE_MAKERS.has(name)) {
    return refuse(`\`${name}\` makes a drive that can stand for Env: (the Environment provider) under another letter, so it is refused for your role.`);
  }
  if (DIRECTORY_CHANGER_NAMES.has(name) && onDrive) {
    return refuse(`\`${name}\` onto the Env:, Alias:, Function: or Variable: drive is refused for your role: from there a bare name (\`si GIT_CONFIG_COUNT 1\`) sets an environment variable behind the policy.`);
  }
  const env = envRefusal(command);
  if (env) return env;
  if (name === 'find' && args.some(arg => /^-(?:exec|execdir|ok|okdir)$/.test(arg))) {
    return refuse('`find -exec` runs another command where Helm cannot read it, so it is refused for your role. List with find, then run the command directly.');
  }
  const ai = nestedAiCli(command);
  if (ai) {
    return refuse(`Starting another AI CLI (${ai}) from a shell is refused: it would run unconfined, outside your role's limits, hooks and sandbox. Ask your superior to spawn a session with factory_spawn instead.`);
  }
  const fedText = command.heredoc || command.pipedFrom;
  if (POSIX_SHELLS.has(name)) {
    if (fedText || args.length === 0) return refuse(`\`${name}\` reading commands from a pipe, a heredoc or its input is refused for your role: Helm cannot read what it would run. Put the commands in the call itself.`);
  }
  if (POWERSHELLS.has(name)) {
    if (powershellInline(args)) return refuse(inlineReason(name));
    if (fedText) return refuse(`\`${name}\` fed by a pipe or a heredoc is refused for your role: Helm cannot read what it would run.`);
  }
  if (CMD.has(name)) {
    // /c, /k, /r (and /s with them) run the rest of the line; the code is often glued (`cmd /cgit push`).
    if (args.some(arg => arg.startsWith('/') && /\/[ckrs]/i.test(arg))) return refuse(inlineReason(name));
    if (fedText) return refuse('`cmd` fed by a pipe or a heredoc is refused for your role.');
  }
  for (const { names, spec } of INTERPRETERS) {
    if (!names.test(name)) continue;
    if (hasInlineFlag(args, spec) || (spec.label === 'node -e' && args[0]?.toLowerCase() === 'eval')) return refuse(inlineReason(spec.label));
    if (fedText || (args[0] === '-' && !POSIX_SHELLS.has(name))) return refuse(`\`${name}\` reading its program from a pipe or a heredoc is refused for your role: Helm cannot read what it would run.`);
  }
  return null;
}

function inlineReason(what: string): string {
  return `\`${what}\` runs text Helm cannot read, so it is refused for your role. Run the plain commands directly, or put the work in a script file in your worktree and run that.`;
}

/**
 * The AI CLI a command starts, through launcher prefixes and package runners (`env X=1 claude`, `npx -y
 * @anthropic-ai/claude-code`, `pnpm dlx codex`, `gh copilot`); null otherwise. A mention (`grep codex`)
 * is not a launch: only the program position counts.
 */
function nestedAiCli(command: ShellCommand): string | null {
  const words = command.words;
  let index = firstProgramIndex(words);
  const nextProgram = () => {
    while (index < words.length && (ASSIGNMENT.test(words[index]) || words[index].startsWith('-'))) index++;
    return words[index];
  };
  for (let hops = 0; hops < 8; hops++) {
    const word = nextProgram();
    if (word === undefined) return null;
    const names = programNames(word);
    const ai = names.find(name => AI_CLIS.has(name));
    if (ai) return ai;
    const name = names[0];
    if (name === 'gh' && words.slice(index + 1).some(arg => programNames(arg).includes('copilot'))) return 'gh copilot';
    if (name === 'npx' || name === 'pnpx' || name === 'bunx') { index++; continue; }
    if (PACKAGE_RUNNERS.has(name)) {
      index++;
      const verb = nextProgram();
      if (verb === undefined) return null;
      // `yarn claude` and `pnpm claude` run a package's binary directly, as do the exec/dlx forms.
      const direct = programNames(verb).find(candidate => AI_CLIS.has(candidate));
      if (direct) return direct;
      if (RUNNER_VERBS.has(verb.toLowerCase())) { index++; continue; }
      return null;
    }
    if (TRANSPARENT.has(name)) { index++; continue; }
    // A package name: @google/gemini-cli, @anthropic-ai/claude-code, @openai/codex.
    const bare = name.replace(/^@[^/]+\//, '').replace(/-(?:cli|code)$/, '');
    if (word.startsWith('@') && AI_CLIS.has(bare)) return bare;
    return null;
  }
  return null;
}
