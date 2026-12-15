/**
 * One gate in front of every MCP tool for a calling SESSION, so the factory's seal and a role's reach
 * are decided in one place instead of tool by tool (a tool added later is covered by default for the
 * session-ref rule, and a role holder's surface is a deny-list that is easy to read and to test).
 *
 * The user (no session, a phone, the shared bearer) is never gated here; neither is a call with no
 * factory around it: a session outside every factory meets the seal only when it names a factory member.
 */
import type { AuthContext } from './tools/types.js';

/** What the gate needs from the control service. */
export interface FactoryGateService {
  /** The calling local session's role and factory, or null for a phone, a peer proxy or an unknown id. */
  factoryCallerOf(sessionId: string): { roleId?: string; factoryId?: string } | null;
  /** Throws when the factory messaging boundary (and the profile wall) refuses `sender` reaching `targetRef`. */
  assertMayDeliver(senderSessionId: string | undefined, targetRef: string): void;
  lookupSession(ref: string): { id: string } | null;
}

/**
 * Tools that act on the session they name. `ownOnly`: a role holder may name only itself (a manager
 * does not set a worker's mission or claim plans for it: factory_spawn does that, inside Helm).
 */
const SESSION_REF_TOOLS: Record<string, { keys: string[]; ownOnly?: boolean }> = {
  session_get: { keys: ['sessionId', 'name'] },
  session_export: { keys: ['sessionId'] },
  session_read_terminal: { keys: ['sessionId', 'name'] },
  session_plan_claim: { keys: ['sessionId', 'name'], ownOnly: true },
  session_set_locked: { keys: ['sessionId', 'name'] },
  session_set_frozen: { keys: ['sessionId', 'name'] },
  session_set_keep_warm: { keys: ['sessionId'] },
  session_mission_set: { keys: ['sessionId'], ownOnly: true },
  session_close: { keys: ['sessionId', 'name'] },
  session_group_add: { keys: ['sessionId', 'name'] },
  session_group_remove: { keys: ['sessionId', 'name'] },
  notify_user: { keys: ['sessionId', 'name'] },
  call_transfer: { keys: ['sessionId', 'name'] },
  flash_attention: { keys: ['sessionId', 'name'] },
};

/**
 * What a role holder never does through MCP: pair or administer phones, restart Helm, administer
 * projects and skills, go out to peers, restore from the recycle bin (it would resurrect a session
 * with another role), or remove other people's schedules and rules.
 */
const ROLE_HOLDER_DENIED: Array<string | RegExp> = [
  /^mobile_/, 'helm_restart',
  'project_create', 'project_rename', 'project_delete', 'project_dir_add', 'project_dir_remove', 'project_dir_prune_missing', 'project_memory_private',
  'skill_create', 'skill_update', 'skill_delete', 'skill_clear_reviews',
  'peer_call', 'peer_attach', 'peer_spawn', 'peer_list', 'peer_tools',
  'recycle_bin_restore',
  'scheduler_cancel', 'scheduler_delete', 'mqtt_rule_delete', 'session_group_close',
];

function deniedForRoleHolder(tool: string): boolean {
  return ROLE_HOLDER_DENIED.some(entry => typeof entry === 'string' ? entry === tool : entry.test(tool));
}

export function assertFactoryToolAllowed(service: FactoryGateService, tool: string, args: Record<string, unknown>, authContext: AuthContext): void {
  const caller = authContext.sessionId;
  if (!caller || authContext.sharedBearer) return;
  // A test double of the service has no factory state to consult; the real HelmControlService always does.
  if (typeof service.factoryCallerOf !== 'function') return;
  const info = service.factoryCallerOf(caller);
  const roleHolder = Boolean(info?.roleId && info.roleId !== 'adhoc');
  if (roleHolder && deniedForRoleHolder(tool)) {
    throw new Error(`${tool} is not available under the factory role "${info!.roleId}": it reaches outside the factory (peers, phones, projects, skills, the recycle bin, other people's schedules). Ask the user.`);
  }
  const spec = SESSION_REF_TOOLS[tool];
  if (!spec) return;
  const ref = spec.keys.map(key => args[key]).find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (!ref) return; // defaults to the caller's own session
  const target = service.lookupSession(ref);
  if (target?.id === caller) return;
  service.assertMayDeliver(caller, ref);
  if (roleHolder && spec.ownOnly && target) {
    throw new Error(`${tool} on another session is not available under the factory role "${info!.roleId}": it applies to your own session only. Helm sets up a member's mission and plan when it spawns it.`);
  }
}
