/**
 * How the Tools and Roles pages read factory:enforcement (per tool, per restricted role:
 * full | partial | none + reason). The level is derived in main; this only arranges it.
 */
import type { EnforcementLevel, RoleDefinition, RoleEnforcement, RoleEnforcementTable, RoleWriteScope } from '../../../../src/types/factory.js';
import { roleEnforcementWarning, sessionCreateRoleBlock } from '../../../../src/session/role-enforcement.js';
import { roleIsLocked } from './role-form.js';

export const ENFORCEMENT_LABELS: Record<EnforcementLevel, string> = { full: 'Full', partial: 'Partial', none: 'None' };
/** Badge tones: the level reads as ok / warn / error, never a hand-picked colour. */
export const ENFORCEMENT_TONES: Record<EnforcementLevel, 'ok' | 'warn' | 'error'> = { full: 'ok', partial: 'warn', none: 'error' };
/** A role's write scope as a short tag (Roles page, New session role picker). */
export const ROLE_WRITE_TAGS: Record<RoleWriteScope, string> = { none: 'read only', worktree: 'worktree', any: 'any' };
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

/** A role's level on one tool; null when the tool or the role (one with no limit) is not in the table. */
export function roleLevelOn(table: RoleEnforcementTable, toolId: string, roleId: string): EnforcementLevel | null {
  return table[toolId]?.roles[roleId]?.level ?? null;
}

export interface RolePickerOption {
  id: string;
  name: string;
  /** The write scope tag; Ad hoc reads "no limits". */
  scope: string;
  /** The level on the chosen tool; null for a role with no limit to enforce (Ad hoc): the table lists restricted roles only. */
  level: EnforcementLevel | null;
  /** Set when session_create cannot start the role from the dialog: the option is disabled with this hint. */
  disabledHint?: string;
}

/** The New session role picker: every role with its scope and its level on `toolId`, Ad hoc first. */
export function rolePickerOptions(roles: readonly RoleDefinition[], table: RoleEnforcementTable, toolId: string): RolePickerOption[] {
  const ordered = [...roles].sort((a, b) => Number(roleIsLocked(b.id)) - Number(roleIsLocked(a.id)));
  return ordered.map(role => {
    const block = sessionCreateRoleBlock(role);
    return {
      id: role.id,
      name: role.name,
      scope: role.write === 'any' ? 'no limits' : ROLE_WRITE_TAGS[role.write],
      level: roleLevelOn(table, toolId, role.id),
      ...(block ? { disabledHint: block.hint } : {}),
    };
  });
}

/** The warning box for a role on a tool that cannot fully enforce it; null for Full or a role with no limit. */
export function rolePickerWarning(table: RoleEnforcementTable, toolId: string, role: Pick<RoleDefinition, 'id' | 'name'>): { level: 'partial' | 'none'; text: string } | null {
  const entry = table[toolId]?.roles[role.id];
  if (!entry || entry.level === 'full') return null;
  const level = entry.level;
  return { level, text: roleEnforcementWarning(table[toolId].name, role.name, { level, reason: entry.reason }) };
}
