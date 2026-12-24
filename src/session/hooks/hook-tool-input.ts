/**
 * Shared readers over a hook event's tool input, used by the deny-rule policy
 * and the factory role policy. Input shapes differ per CLI (a path is
 * `file_path` or `path`, a shell command a string or an argv array), so both
 * policies read them through here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HookEvent } from './hook-normaliser.js';

/** Tool-input keys holding a shell command, in preference order. */
export const COMMAND_KEYS = ['command', 'cmd', 'script'];
/** Tool-input keys holding a written file path, in preference order. */
export const FILE_PATH_KEYS = ['file_path', 'filePath', 'path', 'file', 'notebook_path', 'notebookPath'];

export function toolString(event: HookEvent, keys: string[]): string | undefined {
  const input = event.toolInput;
  if (!input) return undefined;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** Like toolString, but also accepts an argv array (codex shell calls) and joins it. */
export function toolText(event: HookEvent, keys: string[]): string | undefined {
  const input = event.toolInput;
  if (!input) return undefined;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (Array.isArray(value) && value.length > 0 && value.every(part => typeof part === 'string')) return value.join(' ');
  }
  return undefined;
}

const PATCH_KEYS = ['input', 'patch', 'diff', 'command', 'cmd'];
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/gm;
const PATCH_MOVE = /^\*\*\* Move to: (.+?)\s*$/gm;

/** The files an apply_patch call names in its headers. */
export function patchTargets(event: HookEvent): string[] {
  const text = toolText(event, PATCH_KEYS);
  if (!text) return [];
  return [...text.matchAll(PATCH_FILE), ...text.matchAll(PATCH_MOVE)].map(match => match[1].replace(/^["']|["']$/g, ''));
}

const CLAUDE_FILE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * The files a tool call read or edited, as the CLI names them. Codex reads through
 * its shell, and shell commands are not parsed, so for Codex only patches count.
 */
export function touchedFiles(event: HookEvent): string[] {
  if (event.cli === 'codex') return event.toolName === 'apply_patch' ? patchTargets(event) : [];
  if (event.cli !== 'claude' || !CLAUDE_FILE_TOOLS.has(event.toolName ?? '')) return [];
  const file = toolString(event, ['file_path', 'notebook_path']);
  return file ? [file] : [];
}

export function isInside(base: string, candidate: string): boolean {
  const rel = path.relative(normCase(base), normCase(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Windows paths compare case-insensitively; everywhere else, exactly. */
function normCase(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/**
 * Like isInside, but by REAL path: a link, junction or symlinked directory inside `base` that
 * leads out of it must not count as inside. A path that does not exist yet (a new file) is judged
 * by its nearest existing ancestor, with the rest appended.
 */
export function isInsideReal(base: string, candidate: string): boolean {
  return isInside(realPathOf(base), realPathOf(candidate));
}

export function realPathOf(target: string): string {
  const resolved = path.resolve(target);
  const missing: string[] = [];
  let probe = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(probe), ...missing.reverse());
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return resolved; // nothing on the path exists: nothing to resolve
      missing.push(path.basename(probe));
      probe = parent;
    }
  }
}

/** A tool-input key that names a file or directory: file_path, filePath, notebook_path, target, dest, paths, files... */
const PATH_KEY = /(?:^|_)(?:path|paths|file|files|filename|filepath|dir|directory|dest|destination|target|source|src|from|to)$/;
const MAX_INPUT_DEPTH = 5;

/**
 * EVERY file path a tool input names, wherever it sits (a second key, an `edits` list, a `files`
 * array), so a check on "the" path cannot be dodged by naming another one beside it.
 */
export function collectToolPaths(input: Record<string, unknown> | undefined): string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string, depth: number): void => {
    if (depth > MAX_INPUT_DEPTH || value === null || value === undefined) return;
    const named = PATH_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
    if (typeof value === 'string') {
      if (named && value.length > 0) found.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) walk(child, childKey, depth + 1);
    }
  };
  if (input) for (const [key, value] of Object.entries(input)) walk(value, key, 0);
  return found;
}

/**
 * Any path segment that names git's own metadata: `.git` as the file of a linked worktree, as a
 * directory, or in a nested repository. Read from the REAL path (an 8.3 alias such as GIT~1 resolves to
 * the long name), with every segment normalised the way Windows would: trailing dots and spaces dropped
 * (`.git.`, `.git `) and an NTFS stream suffix cut (`.git::$DATA`). A short-name alias that cannot be
 * resolved because nothing exists there yet is refused by shape.
 */
export function touchesGitMetadata(root: string, absolute: string): boolean {
  const relative = path.relative(realPathOf(root), realPathOf(absolute));
  return relative.split(/[\\/]+/).some(segment => {
    const name = segment.replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase();
    return name === '.git' || /^git~\d+$/.test(name);
  });
}

