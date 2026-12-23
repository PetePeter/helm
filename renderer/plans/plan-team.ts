/**
 * Who is on a plan, by name. Claims hold only session ids; names come from the
 * live session list, so a rename shows at once and a closed session, which has
 * no name any more, never leaks its raw id.
 */
import type { PlanItem } from '../../src/types/plan.js';
import type { Session } from '../state.js';
import { getCliDisplayName } from '../utils.js';

export const UNKNOWN_SESSION = 'Unknown session';

export type PlanClaims = Pick<PlanItem, 'sessionId' | 'sessionClaims'>;

export interface PlanMember {
  sessionId: string;
  name: string;
}

/** Everyone on the plan in claim order; the first is the lead. */
export function planMembers(plan: PlanClaims, sessions: readonly Session[]): PlanMember[] {
  const ids = plan.sessionClaims?.length
    ? plan.sessionClaims.map(claim => claim.sessionId)
    : plan.sessionId ? [plan.sessionId] : [];
  return ids.map(sessionId => {
    const session = sessions.find(entry => entry.id === sessionId);
    const name = session?.name?.trim();
    // Same rule as the session row: a session still named after its CLI shows the CLI's display name.
    return { sessionId, name: !name ? UNKNOWN_SESSION : name === session!.cliType ? getCliDisplayName(name) : name };
  });
}
