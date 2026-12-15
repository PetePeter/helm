/**
 * Shared readers over a hook event's tool input, used by the deny-rule policy
 * and the factory role policy. Input shapes differ per CLI (a path is
 * `file_path` or `path`, a shell command a string or an argv array), so both
 * policies read them through here.
 */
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

export function isInside(base: string, candidate: string): boolean {
  const rel = path.relative(normCase(base), normCase(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Windows paths compare case-insensitively; everywhere else, exactly. */
function normCase(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}
