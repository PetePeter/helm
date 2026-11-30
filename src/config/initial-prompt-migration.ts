/**
 * One-time move of hooked CLI types' initial prompts into the
 * `sessionInstructions` SessionStart hook injection (docs/cli-hooks.md).
 *
 * Why: a hooked CLI already gets SessionStart context, and an initial prompt
 * typed into the PTY 2s after spawn duplicated it per CLI type. Hookless CLI
 * types keep theirs — nothing else reaches them. The field itself stays for
 * per-CLI first messages added afterwards; the ledger keeps this from rerunning.
 */
import * as fs from 'fs';
import * as YAML from 'yaml';
import type { SequenceListItem } from './loader.js';

export const INITIAL_PROMPT_MIGRATION_ID = 'initial-prompt-to-session-start-v1';

/** The prompt Helm used to ship; the injection's default already covers it. */
const LEGACY_HELM_INIT = 'Call session_info to get Helm MCP initial information.';

/** Sequence keys mean nothing in injected context; drop them. */
function toInstructionText(items: SequenceListItem[]): string {
  return items
    .map(item => (item.sequence ?? '').replace(/\{(?:NoSend|Send|Enter|Wait \d+)\}/g, ''))
    .join('\n')
    .trim();
}

interface MigratableCliType { hooks?: unknown; initialPrompt?: SequenceListItem[] }

/**
 * Zero the initial prompt of every hooked CLI type and return the text to use
 * as the injection override: the most common one, or null when there is none
 * or it is Helm's old default. Mutates `entries`; returns the ids it changed.
 */
export function moveInitialPromptsToSessionStart(entries: Record<string, MigratableCliType>): {
  instructions: string | null;
  changedIds: string[];
} {
  const counts = new Map<string, number>();
  const changedIds: string[] = [];
  for (const [id, entry] of Object.entries(entries)) {
    if (!entry?.hooks || !entry.initialPrompt?.length) continue;
    const text = toInstructionText(entry.initialPrompt);
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
    entry.initialPrompt = [];
    changedIds.push(id);
  }
  let best: string | null = null;
  for (const [text, count] of counts) if (best === null || count > counts.get(best)!) best = text;
  return { instructions: best === LEGACY_HELM_INIT ? null : best, changedIds };
}

export function readAppliedMigrations(file: string): string[] {
  try {
    const state = YAML.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(state?.applied) ? state.applied.filter((x: unknown) => typeof x === 'string') : [];
  } catch { return []; }
}

export function markMigrationApplied(file: string, id: string): void {
  let state: Record<string, unknown> = {};
  try { state = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { /* fresh ledger */ }
  const applied = readAppliedMigrations(file);
  fs.writeFileSync(file, YAML.stringify({ ...state, applied: [...new Set([...applied, id])] }), 'utf8');
}
