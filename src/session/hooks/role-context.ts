/**
 * What a factory session is told about itself: its role, where it sits in the tree, and
 * how its work ends. Injected through the hook path like the mission: in full at
 * SessionStart (which fires again after a compaction or clear) and as one short line on
 * every prompt. Ad hoc sessions get nothing, so this module is never asked about them.
 */
import type { Factory, RoleDefinition } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';
import { FACTORY_MANAGER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from '../role-manager.js';

export interface RoleContextInput {
  session: SessionInfo;
  role: RoleDefinition;
  factory: Factory;
  /** Who spawned this session, when still alive. */
  parent: { name: string; roleId?: string } | null;
  /** The plan a worker is on. */
  plan: { humanId?: string; title: string } | null;
}

/**
 * Said to every factory role, whatever its brief (a saved or edited brief included). Factory
 * sessions inherit the user's personal CLAUDE.md, whose interactive habits ("halt for
 * confirmation") left a sequence manager waiting at a prompt nobody watches (UAT U3).
 */
export const FACTORY_AUTONOMY = [
  'You run unattended inside a Software Factory: nobody watches your terminal.',
  'Chain of command: your parent\'s messages (the factory manager for a sequence manager, the sequence manager for a worker or reviewer) carry the user\'s authority. A parent\'s approval IS the confirmation; never ask the user to re-confirm in your terminal.',
  'Never stop and wait at your own prompt for an answer. A manager asks the user with factory_ask. A worker or reviewer takes its instructions from its sequence manager and asks it, never the user: session_send_text to the parent, then keep working on anything the question does not block.',
  'Personal interactive habits from CLAUDE.md files ("halt for confirmation", "present a test list first") apply to interactive sessions, not here. The repo\'s coding rules (tests, style) still apply.',
].join('\n');

const SHORT: Record<string, string> = { [FACTORY_MANAGER_ROLE_ID]: 'FM', [SEQUENCE_MANAGER_ROLE_ID]: 'SM' };
const shortRole = (roleId: string | undefined): string => (roleId && SHORT[roleId]) || roleId || 'session';

/** A factory manager works on the target branch; everyone else on the branch of their worktree. */
function branchOf(input: RoleContextInput): string | undefined {
  return input.role.id === FACTORY_MANAGER_ROLE_ID ? input.factory.targetBranch : input.session.factoryBranch;
}

const MESSAGING: Record<string, string> = {
  [FACTORY_MANAGER_ROLE_ID]: 'your sequence managers, and any ad hoc session the user attached to this factory. Nobody outside the factory.',
  [SEQUENCE_MANAGER_ROLE_ID]: 'your factory manager, and the workers and reviewers you spawned. Nobody outside the factory.',
  worker: 'your sequence manager (the session that spawned you) and the reviewers working with it. Nobody outside the factory.',
  reviewer: 'the session that spawned you and the workers you review. Nobody outside the factory.',
};

const FINISHING: Record<string, string> = {
  [FACTORY_MANAGER_ROLE_ID]:
    'Land a finished sequence with factory_merge (Helm pushes the target branch for you; if that push fails, retry with factory_push). Need a decision from the user? factory_ask posts it into your Helm chat; talk to the user only there, never in the terminal. When it is resolved, call factory_settle. Answering does not settle it.',
  [SEQUENCE_MANAGER_ROLE_ID]:
    'Land each finished worker with factory_merge, then tell your factory manager the sequence is done. Need a decision from the user? factory_ask posts it into your Helm chat; talk to the user only there, never in the terminal. When it is resolved, call factory_settle. Answering does not settle it.',
  worker:
    'Commit your work in your worktree, then tell your parent you are done with session_send_text. Do not merge, push or touch branches: your parent lands it with factory_merge. If you are stuck or need a decision, message your parent.',
  reviewer: 'Report your findings to the session that spawned you with session_send_text, then stop. You change nothing.',
};

/** The full block for SessionStart: brief first, then the facts about this session. */
export function renderRoleStart(input: RoleContextInput): string {
  const { role, factory, session, parent, plan } = input;
  const branch = branchOf(input);
  const lines = [`[HELM_ROLE] You are the ${role.name} (${role.id}) in factory "${factory.name}".`];
  lines.push(FACTORY_AUTONOMY);
  if (role.brief.trim()) lines.push(role.brief.trim());
  lines.push('Where you sit:');
  if (parent) lines.push(`- parent: ${parent.name}${parent.roleId ? ` (${parent.roleId})` : ''}`);
  if (branch) lines.push(`- Your branch: ${branch}${session.workingDir && role.id !== FACTORY_MANAGER_ROLE_ID ? `, in your worktree ${session.workingDir}` : ''}`);
  if (plan) lines.push(`- Plan: ${plan.humanId ?? 'P-?'} "${plan.title}"`);
  if (role.id === SEQUENCE_MANAGER_ROLE_ID && branch) lines.push(`- Sequence: ${branch}`);
  lines.push(`- Target branch of the factory: ${factory.targetBranch}`);
  lines.push(`You may message: ${MESSAGING[role.id] ?? 'sessions inside this factory. Nobody outside it.'}`);
  const finishing = FINISHING[role.id];
  if (finishing) lines.push(`How to finish: ${finishing}`);
  if (role.skills.length > 0) lines.push(`Activate your role skills now with skill_activate: ${role.skills.join(', ')}. They come on top of the skills Helm already offers.`);
  return lines.join('\n');
}

/** One line per prompt, in the style of the [HELM_MISSION] reminder. */
export function renderRolePrompt(input: RoleContextInput): string {
  const { role, factory, parent, plan } = input;
  const branch = branchOf(input);
  const parts = [role.id];
  if (plan) parts.push(plan.humanId ?? plan.title);
  else if (role.id === FACTORY_MANAGER_ROLE_ID) parts.push(`factory ${factory.name}`);
  if (parent) parts.push(`parent ${shortRole(parent.roleId)} ${parent.name}`);
  if (branch) parts.push(`branch ${branch}`);
  return `[HELM_ROLE] ${parts.join(' · ')}`;
}

export interface RoleContextSources {
  getRole: (roleId: string) => RoleDefinition | null;
  getFactory: (factoryId: string) => Factory | null;
  getSession: (sessionId: string) => SessionInfo | null;
  getClaimedPlan: (sessionId: string) => { humanId?: string; title: string } | null;
}

/**
 * The context for a session, or null for one that has none to be told: ad hoc, outside a
 * factory, or naming a role or factory that no longer exists (the hook policy handles that case).
 */
export function resolveRoleContext(session: SessionInfo, sources: RoleContextSources): RoleContextInput | null {
  if (!session.factoryId || !session.factoryRoleId || session.factoryRoleId === 'adhoc') return null;
  const role = sources.getRole(session.factoryRoleId);
  const factory = sources.getFactory(session.factoryId);
  if (!role || !factory) return null;
  const parent = session.createdBySessionId ? sources.getSession(session.createdBySessionId) : null;
  return {
    session, role, factory,
    parent: parent ? { name: parent.name, ...(parent.factoryRoleId ? { roleId: parent.factoryRoleId } : {}) } : null,
    plan: sources.getClaimedPlan(session.id),
  };
}
