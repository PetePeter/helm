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
 */

/** Interpreters whose string arguments are themselves command lines. */
const INTERPRETER = /^(?:.*[\\/])?(?:eval|sh|bash|zsh|dash|ksh|fish|cmd|powershell|pwsh|xargs|start)(?:\.exe)?$/i;
const MAX_DEPTH = 6;

export function shellCommands(source: string, depth = 0): string[][] {
  const commands: string[][] = [];
  if (depth > MAX_DEPTH) return [[source]];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const pendingHeredocs: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];

  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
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
    if (ch === '$' && source[i + 1] === '(') {
      const [inner, next] = readParens(source, i + 2);
      nested(inner);
      i = next;
      continue;
    }
    if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      if (close === -1) { i++; continue; } // a lone backtick is PowerShell's escape: drop it
      nested(source.slice(i + 1, close));
      i = close + 1;
      continue;
    }
    if (ch === '\\') {
      // POSIX: the next character is literal. Kept as a pair so a Windows path survives, see unescaped().
      word += source[i + 1] === undefined ? '' : `\\${source[i + 1]}`;
      inWord = true;
      i += 2;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
      i = readHeredocStart(source, i + 2, pendingHeredocs);
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') {
      endCommand();
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord();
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
function expandInterpreterStrings(commands: string[][], depth: number): string[][] {
  const extra: string[][] = [];
  for (const words of commands) {
    if (!words.some(word => INTERPRETER.test(unescaped(word)))) continue;
    for (const word of words) {
      if (/\s/.test(word)) for (const command of shellCommands(word, depth + 1)) extra.push(command);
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
      i = next;
      continue;
    }
    if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      if (close !== -1) {
        nested(source.slice(i + 1, close));
        i = close + 1;
        continue;
      }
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
