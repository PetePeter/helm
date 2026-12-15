/**
 * A small, defensive shell lexer for the factory role policy: it splits a command line into
 * the commands it would run and their words, with quotes taken into account.
 *
 * It exists so the policy can tell a command from text. `git commit -m "explain git push"` runs
 * `git commit`; the quoted words are one argument. It also finds the commands that hide inside
 * `$(...)`, backticks (even within double quotes), subshells and strings handed to an interpreter
 * (`bash -c "git push"`, `eval "git push"`). Heredoc bodies are data (a quoted delimiter) or data
 * plus substitutions (an unquoted one), never commands.
 *
 * It is NOT a shell: variables, `eval` of built strings, encoded or script-generated commands are
 * out of reach, and the docs say so. It never throws; anything it cannot read it keeps as words.
 *
 * It is built for a FAIL-CLOSED reader (shell-strict.ts): wherever a word is made of something this
 * lexer cannot resolve (a command substitution, a lone backtick) the word carries OPAQUE, so a caller
 * that needs a plain word (a program name, a git subcommand) refuses it instead of guessing. Each
 * command also says whether a heredoc or here-string feeds it and whether a pipe does.
 */

/** Stands in a word for text this lexer cannot resolve (`$(...)`, a backtick). Never a legal character of a plain word. */
export const OPAQUE = '\u0000';

export interface ShellCommand {
  words: string[];
  /** A heredoc or here-string is attached to this command's input. */
  heredoc: boolean;
  /** This command reads the output of a previous one (`a | this`). */
  pipedFrom: boolean;
  /** A `(`, `$(` or `${` follows the program word: an argument is an expression whose value this lexer cannot know (`Set-Item (Join-Path Env: X) 1`). */
  computed?: boolean;
}

/** The next character that is not blank, or ''. */
function nextNonBlank(source: string, from: number): string {
  let i = from;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
  return source[i] ?? '';
}

/**
 * Whether the `{` at `at` opens a brace EXPANSION (`{a,b}`, `{1..3}`, `x.{js,ts}`): a close brace before any
 * blank, with a comma or `..` inside. Anything else at the start of a word is a script block or a group.
 */
function opensBraceExpansion(source: string, at: number): boolean {
  let depth = 0;
  let separated = false;
  for (let i = at; i < source.length; i++) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') return false;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return separated;
    } else if (depth === 1 && (ch === ',' || (ch === '.' && source[i + 1] === '.'))) separated = true;
  }
  return false;
}

/** A call operator (`&`) or dot-source (`.`) followed by an expression, a variable or a script block names the command by computing it. */
const DYNAMIC_COMMAND_START = '($ {`';

/** Interpreters whose string arguments are themselves command lines. */
const INTERPRETER = /^(?:.*[\\/])?(?:eval|sh|bash|zsh|dash|ksh|fish|cmd|powershell|pwsh|xargs|start)(?:\.exe)?$/i;
const MAX_DEPTH = 6;

export function shellCommands(source: string, depth = 0): ShellCommand[] {
  const commands: ShellCommand[] = [];
  if (depth > MAX_DEPTH) return [{ words: [OPAQUE], heredoc: false, pipedFrom: false }];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const pendingHeredocs: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];
  let heredocSeen = false;
  let piped = false;
  let computedSeen = false;
  let braceDepth = 0;

  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
    braceDepth = 0;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push({ words, heredoc: heredocSeen, pipedFrom: piped, ...(computedSeen ? { computed: true } : {}) });
    words = [];
    heredocSeen = false;
    piped = false;
    computedSeen = false;
  };
  const nested = (text: string) => { for (const command of shellCommands(text, depth + 1)) commands.push(command); };

  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\n') {
      endCommand();
      i = readHeredocBodies(source, i + 1, pendingHeredocs, nested);
      continue;
    }
    if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      const end = close === -1 ? source.length : close;
      word += source.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      i = readDoubleQuoted(source, i + 1, text => { word += text; }, nested);
      inWord = true;
      continue;
    }
    if (ch === '$' && (source[i + 1] === '{') && (words.length > 0 || inWord)) computedSeen = true;
    if (ch === '$' && source[i + 1] === '(') {
      if (words.length > 0 || inWord) computedSeen = true;
      const [inner, next] = readParens(source, i + 2);
      nested(inner);
      word += OPAQUE; // what it prints becomes part of this word: unknowable here
      inWord = true;
      i = next;
      continue;
    }
    if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      // A pair is a command substitution (bash); a lone one is PowerShell's escape character. Neither resolves to a plain word.
      if (close !== -1) nested(source.slice(i + 1, close));
      word += OPAQUE;
      inWord = true;
      i = close === -1 ? i + 1 : close + 1;
      continue;
    }
    if (ch === '\\') {
      // POSIX: the next character is literal. Kept as a pair so a Windows path survives, see unescaped().
      word += source[i + 1] === undefined ? '' : `\\${source[i + 1]}`;
      inWord = true;
      i += 2;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<' && source[i + 2] === '<') {
      heredocSeen = true; // a here-string: the next word is fed to this command as its input
      i += 3;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<') {
      heredocSeen = true;
      i = readHeredocStart(source, i + 2, pendingHeredocs);
      continue;
    }
    if (ch === '|') {
      endCommand();
      const either = source[i + 1] === '|'; // `||` is a separator; a single `|` (or `|&`) feeds the next command
      i += either ? 2 : source[i + 1] === '&' ? 2 : 1;
      piped = !either;
      continue;
    }
    if (ch === '&' && source[i + 1] === '&') {
      endCommand(); // `&&` is AND, never a call operator: its second character must not be read as one
      i += 2;
      continue;
    }
    if (ch === '&' && DYNAMIC_COMMAND_START.includes(nextNonBlank(source, i + 1) || '\u0001')) {
      // `& ('gi'+'t') push`, `& $git push`, `&{ git push }`, also inside a script block (`{ & (...) push }`): the command is computed, so it is opaque, not "git".
      endCommand();
      commands.push({ words: [OPAQUE], heredoc: false, pipedFrom: false });
      i++;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '(' || ch === ')') {
      // `Set-Item (Join-Path Env: X) 1`: the expression after the program word is an argument this lexer cannot evaluate.
      if (ch === '(' && (words.length > 0 || inWord)) computedSeen = true;
      endCommand();
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      // `. ('gi'+'t') push`: dot-sourcing a computed name.
      // (At the start of a command or of a script block: `cp -r . $DEST` is an ordinary argument.)
      if (inWord && word === '.' && (words.length === 0 || words[words.length - 1] === '{') && DYNAMIC_COMMAND_START.includes(nextNonBlank(source, i) || '\u0001')) {
        commands.push({ words: [OPAQUE], heredoc: false, pipedFrom: piped });
      }
      endWord();
      i++;
      continue;
    }
    if (ch === '{') {
      // Mid-word (`${var}`, `@{...}`, `x.{js,ts}`, `--opt={x}`) or a brace expansion at a word start: part of the word.
      if (inWord || opensBraceExpansion(source, i)) { braceDepth++; word += ch; inWord = true; i++; continue; }
      // Otherwise a script block or a group opens here, glued or not: `{` is a word of its own, so `{git push}` is `{`, `git`, `push`, `}`.
      endWord();
      words.push('{');
      i++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) { braceDepth--; word += ch; inWord = true; i++; continue; }
      endWord();
      words.push('}');
      i++;
      continue;
    }
    word += ch;
    inWord = true;
    i++;
  }
  endCommand();
  return expandInterpreterStrings(commands, depth);
}

/** `bash -c "git push"`: a word with whitespace in a command that runs interpreters is a command line too. */
function expandInterpreterStrings(commands: ShellCommand[], depth: number): ShellCommand[] {
  const extra: ShellCommand[] = [];
  for (const command of commands) {
    if (!command.words.some(word => INTERPRETER.test(unescaped(word)))) continue;
    for (const word of command.words) {
      if (/\s/.test(word)) for (const inner of shellCommands(word, depth + 1)) extra.push(inner);
    }
  }
  return [...commands, ...extra];
}

/** A word as the shell would read it, and as a Windows path would read it: callers test both. */
export function wordVariants(word: string): string[] {
  const stripped = unescaped(word);
  return stripped === word ? [word] : [word, stripped];
}

/** POSIX reading of backslashes: `g\it` is `git`. */
function unescaped(word: string): string {
  return word.replace(/\\(.)/g, '$1');
}

function readDoubleQuoted(source: string, start: number, emit: (text: string) => void, nested: (text: string) => void): number {
  let i = start;
  while (i < source.length && source[i] !== '"') {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length) {
      // Inside double quotes a backslash only escapes these; otherwise it is a literal (a Windows path).
      emit('$`"\\'.includes(source[i + 1]) ? source[i + 1] : `\\${source[i + 1]}`);
      i += 2;
      continue;
    }
    if (ch === '$' && source[i + 1] === '(') {
      const [inner, next] = readParens(source, i + 2);
      nested(inner);
      emit(OPAQUE);
      i = next;
      continue;
    }
    if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      if (close !== -1) nested(source.slice(i + 1, close));
      emit(OPAQUE);
      i = close === -1 ? i + 1 : close + 1;
      continue;
    }
    emit(ch);
    i++;
  }
  return i + 1;
}

/** Text of a `$( ... )`, balanced, quote- and nesting-aware; and the index after its closing paren. */
function readParens(source: string, start: number): [string, number] {
  let depth = 1;
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      i = close === -1 ? source.length : close + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < source.length && source[i] !== '"') i += source[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(') depth++;
    if (ch === ')') {
      depth--;
      if (depth === 0) return [source.slice(start, i), i + 1];
    }
    i++;
  }
  return [source.slice(start), source.length];
}

function readHeredocStart(source: string, start: number, pending: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }>): number {
  let i = start;
  const stripTabs = source[i] === '-';
  if (stripTabs) i++;
  while (source[i] === ' ' || source[i] === '\t') i++;
  let delimiter = '';
  let quoted = false;
  while (i < source.length && !/[\s;&|()<>]/.test(source[i])) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      quoted = true;
      const close = source.indexOf(ch, i + 1);
      const end = close === -1 ? source.length : close;
      delimiter += source.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === '\\') { quoted = true; delimiter += source[i + 1] ?? ''; i += 2; continue; }
    delimiter += ch;
    i++;
  }
  if (delimiter) pending.push({ delimiter, quoted, stripTabs });
  return i;
}

/** Consume the bodies of heredocs opened on the previous line. An unquoted body still expands `$(...)` and backticks. */
function readHeredocBodies(
  source: string,
  start: number,
  pending: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }>,
  nested: (text: string) => void,
): number {
  let i = start;
  while (pending.length > 0) {
    const heredoc = pending.shift()!;
    const body: string[] = [];
    while (i < source.length) {
      const lineEnd = source.indexOf('\n', i);
      const end = lineEnd === -1 ? source.length : lineEnd;
      const line = source.slice(i, end).replace(/\r$/, '');
      i = lineEnd === -1 ? source.length : lineEnd + 1;
      if ((heredoc.stripTabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) break;
      body.push(line);
    }
    if (!heredoc.quoted) {
      const text = body.join('\n');
      for (const match of text.matchAll(/\$\(/g)) nested(readParens(text, match.index! + 2)[0]);
      for (const match of text.matchAll(/`([^`]*)`/g)) nested(match[1]);
    }
  }
  return i;
}
