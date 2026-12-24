/**
 * Who is on a plan, by name. Claims hold only session ids; names come from the
 * live session list, so a rename shows at once and a closed session, which has
 * no name any more, never leaks its raw id.
 */
import { huddleWorkers } from '../../src/session/huddle-members.js';
import type { PlanItem } from '../../src/types/plan.js';
import type { Session } from '../state.js';
import { getCliDisplayName } from '../utils.js';

export const UNKNOWN_SESSION = 'Unknown session';

export type PlanClaims = Pick<PlanItem, 'sessionId' | 'sessionClaims' | 'huddle'>;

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
    return { sessionId, name: shownName(session) ?? UNKNOWN_SESSION };
  });
}

/** Same rule as the session row: a session still named after its CLI shows the CLI's display name. */
export function shownName(session: Session | undefined): string | undefined {
  const name = session?.name?.trim();
  return name && name === session!.cliType ? getCliDisplayName(name) : name || undefined;
}

/**
 * A worker named by Helm is "P-7 <plan title> (huddle 2)". Next to that title it repeats it, and an ellipsis then
 * cuts off the one part that tells the workers apart; so there it is "P-7 (huddle 2)". Other names stay.
 */
export function nameBesideTitle(name: string, title: string): string {
  const id = /^P-\d+(?= )/.exec(name)?.[0];
  const full = `${id} ${title}`;
  return id && title && name.startsWith(full) ? id + name.slice(full.length) : name;
}

/** How many factory workers are in the plan's huddle; 0 when it has none. */
function huddleSize(plan: PlanClaims, sessions: readonly Session[]): number {
  return huddleWorkers(planMembers(plan, sessions).flatMap(member => sessions.find(entry => entry.id === member.sessionId) ?? [])).length;
}

/** "Huddle, 3 workers"; null when the plan has no huddle. */
export function huddleText(plan: PlanClaims, sessions: readonly Session[]): string | null {
  const workers = huddleSize(plan, sessions);
  return workers ? `Huddle, ${workers} workers` : null;
}

/** Who asked for the huddle and why; null for one its manager started. */
export function huddleReason({ huddle }: PlanClaims, sessions: readonly Session[]): string | null {
  if (!huddle) return null;
  return `Asked for by ${shownName(sessions.find(entry => entry.id === huddle.askedBy)) ?? huddle.name}: ${huddle.why}`;
}
