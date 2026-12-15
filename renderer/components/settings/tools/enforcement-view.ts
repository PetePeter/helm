/**
 * How the Tools and Roles pages read factory:enforcement (per tool, per restricted role:
 * full | partial | none + reason). The level is derived in main; this only arranges it.
 */
import type { EnforcementLevel, RoleEnforcement, RoleEnforcementTable } from '../../../../src/types/factory.js';

export const ENFORCEMENT_LABELS: Record<EnforcementLevel, string> = { full: 'Full', partial: 'Partial', none: 'None' };
/** Badge tones: the level reads as ok / warn / error, never a hand-picked colour. */
export const ENFORCEMENT_TONES: Record<EnforcementLevel, 'ok' | 'warn' | 'error'> = { full: 'ok', partial: 'warn', none: 'error' };
const RANK: Record<EnforcementLevel, number> = { full: 2, partial: 1, none: 0 };

/** A tool's level for the status box: its weakest over the restricted roles. null = not in the table. */
export function toolEnforcement(table: RoleEnforcementTable, toolId: string): RoleEnforcement | null {
  const entries = Object.values(table[toolId]?.roles ?? {});
  if (entries.length === 0) return null;
  return entries.reduce((worst, entry) => RANK[entry.level] < RANK[worst.level] ? entry : worst);
}

export interface RunsOnRow extends RoleEnforcement { toolId: string; toolName: string }

/** The Runs-on matrix of one role. Empty for a role with no limit (Ad hoc): nothing to enforce. */
export function roleRunsOn(table: RoleEnforcementTable, roleId: string): RunsOnRow[] {
  return Object.entries(table).flatMap(([toolId, tool]) => {
    const entry = tool.roles[roleId];
    return entry ? [{ toolId, toolName: tool.name, ...entry }] : [];
  });
}

export function weakToolsNote(rows: readonly RunsOnRow[]): string | null {
  const weak = rows.filter(row => row.level !== 'full').length;
  if (weak === 0) return null;
  return `${weak} of ${rows.length} tools enforce this role only partly or not at all. You can still assign it to them; Helm warns each time.`;
}

/** Validation state: a restricted role that no tool in the profile can fully enforce. */
export function noFullEnforcementNote(roleName: string, rows: readonly RunsOnRow[]): string | null {
  if (rows.length === 0 || rows.some(row => row.level === 'full')) return null;
  const partial = rows.filter(row => row.level === 'partial').map(row => row.toolName);
  const fix = partial.length ? `install hooks for ${partial.join(', ')}.` : 'add a Claude Code or Codex tool with hooks installed.';
  return `No tool in this profile enforces "${roleName}" fully: ${fix}`;
}
