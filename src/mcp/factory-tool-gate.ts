/**
 * One gate in front of every MCP tool for a calling SESSION, so the factory's seal and a role's reach
 * are decided in one place instead of tool by tool (a tool added later is covered by default for the
 * session-ref rule, and a role holder's surface is a deny-list that is easy to read and to test).
 *
 * The user (no session, a phone, the shared bearer) is never gated here; neither is a call with no
 * factory around it: a session outside every factory meets the seal only when it names a factory member.
 */
import { resolve } from 'node:path';
import type { AuthContext } from './tools/types.js';
import { isInsideReal, touchesGitMetadata } from '../session/hooks/hook-tool-input.js';
import { FACTORY_MANAGER_ROLE_ID } from '../session/role-manager.js';

/** What the gate needs from the control service. */
export interface FactoryGateService {
  /** The calling local session's role and factory, or null for a phone, a peer proxy or an unknown id. */
  factoryCallerOf(sessionId: string): { roleId?: string; factoryId?: string; workingDir?: string } | null;
  /** Throws when the factory messaging boundary (and the profile wall) refuses `sender` reaching `targetRef`. */
  assertMayDeliver(senderSessionId: string | undefined, targetRef: string, options?: { message?: boolean }): void;
  lookupSession(ref: string): { id: string } | null;
}

/**
 * The seal is DEFAULT-COVERING: any tool with a `sessionId` argument runs it, unless listed in EXEMPT,
 * so a tool added later, or one this list forgot (session_artifact_*, session_rename, ...), is sealed
 * without anyone remembering to. A few tools also accept the session by `name`.
 */
const NAME_REF_TOOLS = new Set([
  'session_get', 'session_read_terminal', 'session_plan_claim', 'session_set_locked', 'session_set_frozen', 'session_close',
  'session_group_add', 'session_group_remove', 'notify_user', 'call_transfer', 'flash_attention', 'session_rename',
]);
/** Tools whose `sessionId` is not a session reference to seal. Keep this list short and justified. */
const EXEMPT = new Set<string>([
  'session_info',
  // Attaching names a session OUTSIDE a factory by design, and the service gives the precise refusal (role holders, self-attach).
  'factory_attach',
]);
/**
 * A role holder may name only itself: a manager does not set a worker's mission or claim plans for it
 * (factory_spawn does that, inside Helm).
 */
const OWN_ONLY = new Set(['session_mission_set', 'session_plan_claim']);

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
  'recycle_bin_empty', 'recycle_bin_restore',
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
  // The factory manager has full access (the user's call): the deny-list and the worktree file rule are for the roles below it; the seal still binds it.
  if (info?.factoryId && tool === 'plan_set_state' && args.status === 'review') {
    throw new Error('Spawn a reviewer with factory_spawn to start a Factory review.');
  }
  const fullAccess = info?.roleId === FACTORY_MANAGER_ROLE_ID;
  if (roleHolder && !fullAccess && deniedForRoleHolder(tool)) {
    throw new Error(`${tool} is not available under the factory role "${info!.roleId}": it reaches outside the factory (peers, phones, projects, skills, the recycle bin, other people's schedules). Ask the user, or use session_send_text.`);
  }
  assertSealed(service, caller, tool, args, roleHolder ? info!.roleId : undefined);
  if (roleHolder && !fullAccess) assertFilesStayInWorktree(tool, args, info!);
}

/** Tools that use the messaging boundary: an outside session may use them on any factory manager (and it back). */
const MESSAGE_TOOLS = new Set(['session_send_text', 'session_send_input', 'session_draft_get', 'session_draft_set', 'session_draft_append']);

/** The session this call names, run through the factory seal and the profile wall (the seal's message wins over any other refusal). */
function assertSealed(service: FactoryGateService, caller: string, tool: string, args: Record<string, unknown>, roleHolderId: string | undefined): void {
  if (EXEMPT.has(tool)) return;
  const named = [args.sessionId, NAME_REF_TOOLS.has(tool) ? args.name : undefined];
  const ref = named.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (!ref) return; // defaults to the caller's own session
  const target = service.lookupSession(ref);
  if (target?.id === caller) return;
  service.assertMayDeliver(caller, ref, { message: MESSAGE_TOOLS.has(tool) });
  if (roleHolderId && OWN_ONLY.has(tool) && target) {
    throw new Error(`${tool} on another session is not available under the factory role "${roleHolderId}": it applies to your own session only. Helm sets up a member's mission and plan when it spawns it.`);
  }
}

/**
 * A role holder's tools that read a file from disk (`filePath`: artifacts, chat attachments, plan and
 * memory attachments, task attachments) or write one (`session_export`'s `path`) touch only its own
 * worktree: otherwise artifact_create is a way to read any file the user can, Helm's config included.
 */
function assertFilesStayInWorktree(tool: string, args: Record<string, unknown>, info: { roleId?: string; workingDir?: string }): void {
  const paths = [...collectFilePaths(args, 'filePath'), ...(tool === 'session_export' && typeof args.path === 'string' ? [args.path] : [])];
  if (paths.length === 0) return;
  const base = info.workingDir;
  const refuse = (path: string, why: string) => new Error(`${tool}: "${path}" ${why}. Under the factory role "${info.roleId}" files are read and written only inside your own worktree${base ? ` (${base})` : ''}.`);
  for (const path of paths) {
    if (!base) throw refuse(path, 'cannot be checked because your worktree is unknown');
    if (/^~|\$|%[^%]+%|`/.test(path)) throw refuse(path, 'uses a shell shorthand (~, $VAR, %VAR%) that Helm cannot resolve');
    const absolute = resolve(base, path);
    if (!isInsideReal(resolve(base), absolute)) throw refuse(path, 'is outside it');
    if (touchesGitMetadata(resolve(base), absolute)) throw refuse(path, 'is git metadata');
  }
}

/** Every string under a key of this name, however deep (task attachments sit in `attach: [{ filePath }]`). */
function collectFilePaths(value: unknown, key: string, depth = 0): string[] {
  if (depth > 5 || value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(item => collectFilePaths(item, key, depth + 1));
  return Object.entries(value as Record<string, unknown>).flatMap(([name, child]) =>
    name === key && typeof child === 'string' && child.length > 0 ? [child] : collectFilePaths(child, key, depth + 1));
}
