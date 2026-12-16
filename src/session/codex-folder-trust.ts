/**
 * Codex folder trust for confined sessions. A fresh codex asks "Trust this folder?" and Helm answers it
 * (startup-prompt-rules.ts), but `codex resume` with `--add-dir` in an untrusted folder exits with
 * "Cannot confirm --add-dir in the current workspace before resuming" before any prompt, so a factory
 * worker could not survive a Helm restart. `-c projects.'<dir>'.trust_level` is no way round it: codex
 * splits -c keys on every dot, and worktree roots (`<repo>.helm-worktrees`) have one.
 *
 * So Helm records the trust in the login folder's config.toml, exactly as codex's own prompt would,
 * and only when the folder has no entry yet: an existing one (even "untrusted") is the user's call.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The TOML key codex would read for `dir`: a literal string, or a basic one when the path holds a quote. */
function projectKey(dir: string): string {
  return dir.includes("'") ? `"${dir.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `'${dir}'`;
}

/** Folders named by `[projects.<key>]` headers, keys unquoted to the path they name. */
function projectHeaders(toml: string): Set<string> {
  const dirs = new Set<string>();
  for (const match of toml.matchAll(/^\s*\[\s*projects\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*\]/gm)) {
    dirs.add(match[1] ?? match[2]!.replace(/\\(.)/g, '$1'));
  }
  return dirs;
}

/** Marks `dir` trusted in `<codexHome>/config.toml` unless it already has an entry. True when it wrote one. */
export function ensureCodexFolderTrusted(codexHome: string, dir: string): boolean {
  const file = join(codexHome, 'config.toml');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (projectHeaders(current).has(dir)) return false;
  const separator = current === '' ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  mkdirSync(codexHome, { recursive: true });
  // Append, never rewrite: codex rewrites this file itself, and a write of the copy read above would
  // drop whatever it saved in between. The worst a race leaves is a missing entry, added next launch;
  // Helm's own calls cannot interleave (synchronous, one main process), so no duplicate header.
  appendFileSync(file, `${separator}[projects.${projectKey(dir)}]\ntrust_level = "trusted"\n`, 'utf8');
  return true;
}
