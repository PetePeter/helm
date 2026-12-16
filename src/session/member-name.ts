/**
 * A factory member's display name never repeats its role: the row's role badge already says it.
 * A name a manager passes is stripped of a leading role word ("Sequence manager SIP" → "SIP");
 * a missing or role-only name falls back to what the member works on.
 */
import type { RoleDefinition } from '../types/factory.js';

const ABBREVIATIONS: Record<string, string[]> = { 'factory-manager': ['FM'], 'sequence-manager': ['SM'] };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function memberName(role: Pick<RoleDefinition, 'id' | 'name'>, given: string | undefined, fallback: string): string {
  const prefixes = [role.name, role.id, role.id.replace(/-/g, ' '), ...(ABBREVIATIONS[role.id] ?? [])].map(escape).join('|');
  const stripped = (given ?? '').trim().replace(new RegExp(`^(?:${prefixes})(?:\\s*[:\\-–—]\\s*|\\s+|$)`, 'i'), '').trim();
  return stripped || fallback.trim() || role.name;
}
