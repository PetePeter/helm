import { normalizePlanClaims } from '../../session/plan-persistence.js';
import type { PlanItem } from '../../types/plan.js';

export interface PlanClaimMember {
  id: string;
  name?: string;
  lead: boolean;
}

export function planClaimMembers(
  plan: PlanItem,
  sessionNameOf: (sessionId: string) => string | undefined,
): { members: PlanClaimMember[]; memberCount: number } {
  const claims = normalizePlanClaims(plan).sessionClaims ?? [];
  const members = claims.map((claim, index) => {
    const name = sessionNameOf(claim.sessionId);
    return { id: claim.sessionId, ...(name ? { name } : {}), lead: index === 0 };
  });
  return { members, memberCount: members.length };
}
