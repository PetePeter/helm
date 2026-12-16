/**
 * Roles page edit rules (docs/tools-and-roles.md). The backend RoleManager is the
 * authority and re-validates every write; these give the same answer before the
 * write, so a bad edit is shown in place and never sent.
 */
import { BUILTIN_ROLE_IDS, MAX_ROLE_BRIEF_CHARS, ROLE_ID_PATTERN, type RoleDefinition } from '../../../../src/types/factory.js';

/** The built-in "no role": no limit to enforce, and the New session picker's default. */
export const ADHOC = 'adhoc';
const MAX_ID = 32;

/** Ad hoc is the unrestricted default: shown, never edited. */
export const roleIsLocked = (id: string): boolean => id === ADHOC;
/** Built-ins can be edited but not deleted. */
export const roleIsDeletable = (id: string): boolean => !BUILTIN_ROLE_IDS.includes(id);
/** A built-in the user changed goes back to the shipped one through the same menu item. */
export const roleIsResettable = (role: RoleDefinition): boolean => BUILTIN_ROLE_IDS.includes(role.id) && role.customised === true;

/** A stable id from the name: lowercase, dash-separated, starting with a letter, unique. */
export function newRoleId(name: string, roles: readonly RoleDefinition[]): string {
  let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(base)) base = base ? `role-${base}` : 'role';
  base = base.slice(0, MAX_ID).replace(/-+$/, '');
  const taken = new Set(roles.map(role => role.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, MAX_ID - String(n).length - 1)}-${n}`;
  return ROLE_ID_PATTERN.test(id) ? id : 'role';
}

export function roleNameError(name: string, roles: readonly RoleDefinition[], selfId: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'A role needs a name.';
  const clash = roles.find(role => role.id !== selfId && role.name.trim().toLowerCase() === trimmed.toLowerCase());
  return clash ? `A role named "${clash.name}" already exists.` : null;
}

export function roleBriefError(brief: string): string | null {
  return brief.length > MAX_ROLE_BRIEF_CHARS ? `The brief is ${brief.length} characters; the limit is ${MAX_ROLE_BRIEF_CHARS}.` : null;
}

/** Clone keeps everything but the identity. */
export function cloneRoleDraft(role: RoleDefinition, roles: readonly RoleDefinition[]): RoleDefinition {
  let name = `${role.name} copy`;
  for (let n = 2; roleNameError(name, roles, '') !== null; n++) name = `${role.name} copy ${n}`;
  return { ...role, skills: [...role.skills], ...(role.mcpAllow ? { mcpAllow: [...role.mcpAllow] } : {}), id: newRoleId(name, roles), name };
}

/** Shown in place of the first Delete press when sessions still use the role. */
export function deleteWarning(roleName: string, sessions: number): string | null {
  if (sessions <= 0) return null;
  return sessions === 1
    ? `1 saved session uses ${roleName}. If you delete it, it will not resume.`
    : `${sessions} saved sessions use ${roleName}. If you delete it, they will not resume.`;
}
