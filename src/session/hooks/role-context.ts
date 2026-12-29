/**
 * What a factory session is told about itself: its role, where it sits in the tree, and
 * how its work ends. Injected through the hook path like the mission: in full at
 * SessionStart (which fires again after a compaction or clear) and as one short line on
 * every prompt. Ad hoc sessions get nothing, so this module is never asked about them.
 */
import type { Factory, RoleDefinition } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';
import type { PlanItem } from '../../types/plan.js';
import { nextLead, nextLeadText } from '../huddle-handover.js';
import { hasInvestigators } from '../factory-investigations.js';
import { FACTORY_MANAGER_ROLE_ID, INVESTIGATOR_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from '../role-manager.js';

export interface RoleContextInput {
  session: SessionInfo;
  role: RoleDefinition;
  factory: Factory;
  /** Who spawned this session, when still alive. */
  parent: { name: string; roleId?: string } | null;
  /** The plan a worker is on. */
  plan: { humanId?: string; title: string } | null;
  /** The sequence a sequence manager runs, when recorded. */
  sequence?: { title: string } | null;
  /** The lead of its huddle is gone and this session is next, but has not taken over the branch yet. */
  leadsNext?: boolean;
}

/**
 * Said to every factory role, whatever its brief (a saved or edited brief included). Factory
 * sessions inherit the user's personal CLAUDE.md, whose interactive habits ("halt for
 * confirmation") left a sequence manager waiting at a prompt nobody watches (UAT U3).
 */
export const FACTORY_AUTONOMY = [
  'You run unattended inside a Software Factory: nobody watches your terminal.',
  'Chain of command: your parent\'s messages (the factory manager for a sequence manager, the sequence manager for a worker or reviewer) carry the user\'s authority. A parent\'s approval IS the confirmation; never ask the user to re-confirm in your terminal.',
  'Waiting is ending your turn: after handing out work or asking a question, stop; the reply arrives as a message and wakes you. Never sleep, loop, or poll terminals or status (a session may read the same terminal at most once per 5 minutes).',
  'Never wait for a person at your own terminal (a worker\'s one planned wait is for its sequence manager\'s go on its plan, which arrives as a message). The factory manager asks the user with factory_ask. A sequence manager takes orders from its factory manager, and from the user when the user writes to it directly; it asks its factory manager first and uses factory_ask only for a decision the factory manager cannot make. A worker or reviewer takes its instructions from its sequence manager and asks it, never the user. Ask with session_send_text to the parent, then keep working on anything the question does not block.',
  'Personal interactive habits from CLAUDE.md files ("halt for confirmation", "present a test list first") apply to interactive sessions, not here. The repo\'s coding rules (tests, style) still apply.',
].join('\n');

const SHORT: Record<string, string> = { [FACTORY_MANAGER_ROLE_ID]: 'FM', [SEQUENCE_MANAGER_ROLE_ID]: 'SM' };
const shortRole = (roleId: string | undefined): string => (roleId && SHORT[roleId]) || roleId || 'session';

/** A session with a recorded branch works on it, in its worktree; a manager without one works from the target branch. */
function branchOf(input: RoleContextInput): string | undefined {
  if (input.session.factoryBranch) return input.session.factoryBranch;
  return input.role.id === FACTORY_MANAGER_ROLE_ID || input.role.id === SEQUENCE_MANAGER_ROLE_ID ? input.factory.targetBranch : undefined;
}

const MESSAGING: Record<string, string> = {
  [FACTORY_MANAGER_ROLE_ID]: 'your sequence managers, any ad hoc session the user attached to this factory, and, by message only, a session outside every factory that wrote to you (answer it). Nobody else outside the factory.',
  [SEQUENCE_MANAGER_ROLE_ID]: 'your factory manager, and the workers and reviewers you spawned. Nobody outside the factory.',
  worker: 'your sequence manager (the session that spawned you) and the reviewers working with it. Nobody outside the factory.',
  reviewer: 'the session that spawned you and the workers you review. Nobody outside the factory.',
  [INVESTIGATOR_ROLE_ID]: 'the worker you help. Nobody outside the factory.',
};

const FINISHING: Record<string, string> = {
  [FACTORY_MANAGER_ROLE_ID]:
    'Sequence managers land their workers on the target branch themselves and Helm pushes it; when a sequence is finished, remove it with factory_remove_sequence (factory_push pushes the target branch any time to save progress, and retries a failed push). Need a decision from the user? factory_ask posts it into your Helm chat; talk to the user only there, never in the terminal. When it is resolved, call factory_settle. Answering does not settle it.',
  [SEQUENCE_MANAGER_ROLE_ID]:
    'Merge a huddle\'s helpers into the lead with factory_merge first; only the lead is reviewed and landed. Have each finished worker reviewed by a FRESH reviewer (factory_spawn roleId reviewer, reviewOf the worker) and close that reviewer after its verdict, have the worker call factory_sync and report affected checks, then land the work on the target branch with factory_merge. When every plan has landed, tell your factory manager the sequence is done. Questions go to your factory manager first. Only for a decision it cannot make, factory_ask posts it into your Helm chat; talk to the user only there, never in the terminal. When it is resolved, call factory_settle. Answering does not settle it.',
  worker:
    'Commit your work with factory_commit (never git commit: your sandbox cannot write git metadata), then tell your parent you are done with session_send_text. When it tells you to sync, call factory_sync, resolve any conflict and conclude it with factory_commit, run only affected or missing checks and report reused results too. Do not merge, push or touch branches any other way: your parent lands it with factory_merge. If you are stuck or need a decision, message your parent.',
  reviewer: 'Review in the worker worktree. Inspect the diff and evidence, run only missing or independently required checks, then call factory_review once with pass or fail and details including test results and any fixes. It notifies your parent. Then stop. You change no source files.',
  [INVESTIGATOR_ROLE_ID]: 'Call factory_investigate_answer with your conclusion. It goes to the worker and into the plan\'s notebook, and Helm closes your session.',
};

/** Here and not in the briefs: a brief the user edited is kept as it is, and these are how Helm works. */
const PARKING =
  'Is a worker blocked on something neither it nor you can clear now? Do not let it hold a slot: have it report where it stands, then call factory_park (reason). Its session closes, its worktree and branch stay as they are, uncommitted files included, and the plan is marked blocked. Parked plans (factory_status parked) come first: as soon as the block clears, before any new plan, call factory_spawn for that plan and the new worker goes on in the same worktree. '
  + 'A worker whose work is not wanted or went the wrong way: you may cancel it with factory_cancel (sessionId, or planId for everyone on the plan, and reason), which closes it and deletes its worktree and branch for good. The first call only lists what would be lost: read it, then confirm. Do not cancel work that is only blocked: park it.';
const CALL_INVESTIGATOR =
  'Extra brains: call factory_investigate (question, tried) after two failed attempts at the same problem, or when you cannot explain the root cause. A stronger model looks at it in your worktree while you go on with what is not blocked; its answer arrives as a message. Pass huddle true to work it out together instead of getting one answer. One at a time per plan. Not for what you can look up yourself.';

const FINISHING_JOINED =
  'You joined a huddle. Record what you find in the plan\'s notebook. Were you given a part to write? Change only that part, commit it with factory_commit, call factory_sync to bring in the lead\'s branch, resolve any conflict in your own worktree and conclude it with factory_commit, run only affected or missing checks, then tell your parent with session_send_text: it merges your branch into the lead\'s with factory_merge. Without a part, your notes are the result and you may finish with no commits: tell your parent, which closes you with factory_cleanup. Never complete the plan: it completes when the lead\'s branch lands.';

/** The full block for SessionStart: brief first, then the facts about this session. */
export function renderRoleStart(input: RoleContextInput): string {
  const { role, factory, session, parent, plan } = input;
  const branch = branchOf(input);
  const lines = [`[HELM_ROLE] You are the ${role.name} (${role.id}) in factory "${factory.name}".`];
  lines.push(FACTORY_AUTONOMY);
  if (role.brief.trim()) lines.push(role.brief.trim());
  lines.push('Reuse plan evidence across handoffs when the tested code, inputs and environment still match. Keep mandatory gates and scheduled UAT. Before adding a check, name the uncovered risk and how its result would change the decision. Stop testing when agreed checks pass.');
  if (role.id === INVESTIGATOR_ROLE_ID) lines.push('Investigator tests are optional. You may run a focused test for an unresolved question or answer from code and logs. Report uncertainty if evidence is incomplete.');
  lines.push('Where you sit:');
  if (parent) lines.push(`- parent: ${parent.name}${parent.roleId ? ` (${parent.roleId})` : ''}`);
  if (branch) lines.push(`- Your branch: ${branch}${session.workingDir && session.factoryBranch ? `, in your worktree ${session.workingDir}` : ''}`);
  if (session.factoryLeadBranch) lines.push(`- The lead's branch, which yours is cut from: ${session.factoryLeadBranch}`);
  if (plan) lines.push(`- Plan: ${plan.humanId ?? 'P-?'} "${plan.title}"`);
  const sequence = input.sequence?.title ?? session.factoryBranch;
  if (role.id === SEQUENCE_MANAGER_ROLE_ID && sequence) lines.push(`- Sequence: ${sequence}`);
  lines.push(`- Target branch of the factory: ${factory.targetBranch}`);
  lines.push(`You may message: ${MESSAGING[role.id] ?? 'sessions inside this factory. Nobody outside it.'}`);
  const finishing = session.factoryLeadBranch ? FINISHING_JOINED : FINISHING[role.id];
  if (input.leadsNext) lines.push(nextLeadText(session.factoryLeadBranch!));
  else if (finishing) lines.push(`How to finish: ${finishing}`);
  if (role.id === FACTORY_MANAGER_ROLE_ID || role.id === SEQUENCE_MANAGER_ROLE_ID) {
    lines.push('For workers you manage, spawning a reviewer starts Review. Wait for factory_review. On fail, relay fixes to the worker and get a fresh review. If a reviewer exits without a verdict, replace it. Proceed to sync and landing only after pass.');
    lines.push('Agree checks and one owner per check at GO. Accept their evidence without a manager rerun. For a shared interface changed across sequences, coordinate one joint check. Pass the plan evidence to the next manager. Land once required checks, review and sync are clear.');
    lines.push(PARKING);
  }
  if (role.id === 'worker' && hasInvestigators(factory)) lines.push(CALL_INVESTIGATOR);
  if (role.skills.length > 0) lines.push(`Activate your role skills now with skill_activate: ${role.skills.join(', ')}. They come on top of the skills Helm already offers.`);
  return lines.join('\n');
}

/** Added to the role text while a trash folder is set (docs/trash-folder.md). */
export const TRASH_ROLE_LINE = 'Trash folder: worktrees stay Helm\'s job, never move one there yourself. Helm moves a worktree there only when it checked that nothing in it is lost and cannot delete it; every other leftover still goes to the quarantine folder.';

/** One line per prompt, in the style of the [HELM_MISSION] reminder. */
export function renderRolePrompt(input: RoleContextInput): string {
  const { role, factory, parent, plan } = input;
  const branch = branchOf(input);
  const parts = [role.id];
  if (plan) parts.push(plan.humanId ?? plan.title);
  else if (role.id === FACTORY_MANAGER_ROLE_ID) parts.push(`factory ${factory.name}`);
  if (parent) parts.push(`parent ${shortRole(parent.roleId)} ${parent.name}`);
  if (branch) parts.push(`branch ${branch}`);
  if (input.leadsNext) parts.push('the lead is gone and you lead next: commit, then call factory_sync to take over its branch');
  return `[HELM_ROLE] ${parts.join(' · ')}`;
}

/**
 * Who a session takes its open questions to: the ONE place that decides "interactive vs
 * factory role" for every Helm-injected text that would otherwise say "wait for the user".
 * Null for an interactive session (ad hoc, no role): its texts stay exactly as they are.
 * A noun phrase, so it reads both as "ask X" and as "waiting on X".
 */
export function escalationOf(input: RoleContextInput | null): string | null {
  if (!input) return null;
  switch (input.role.id) {
    case FACTORY_MANAGER_ROLE_ID: return 'the user (with factory_ask)';
    case SEQUENCE_MANAGER_ROLE_ID: return 'your factory manager (session_send_text; factory_ask only for a decision it cannot make)';
    case 'worker':
    case 'reviewer': return 'your sequence manager (session_send_text)';
    default: return 'your parent session (session_send_text)';
  }
}

type ClaimedPlan = { humanId?: string; title: string } | PlanItem;

export interface RoleContextSources {
  getRole: (roleId: string) => RoleDefinition | null;
  getFactory: (factoryId: string) => Factory | null;
  getSession: (sessionId: string) => SessionInfo | null;
  getAllSessions?: () => readonly SessionInfo[];
  getClaimedPlan: (sessionId: string) => ClaimedPlan | null;
  getSequence?: (sequenceId: string) => { title: string } | null;
}

/** The role sources of one profile runtime: its managers, structurally. */
export function roleSourcesOf(runtime: {
  roleManager: { get(roleId: string): RoleDefinition | null };
  factoryManager: { get(factoryId: string): Factory | null };
  sessionManager: { getSession(sessionId: string): SessionInfo | null | undefined; getAllSessions?(): readonly SessionInfo[] };
  planManager: {
    claimedPlanFor(sessionId: string): ClaimedPlan | null | undefined;
    getSequence(sequenceId: string): { title: string } | null;
  };
}): RoleContextSources {
  return {
    getRole: roleId => runtime.roleManager.get(roleId),
    getFactory: factoryId => runtime.factoryManager.get(factoryId),
    getSession: sessionId => runtime.sessionManager.getSession(sessionId) ?? null,
    getAllSessions: () => runtime.sessionManager.getAllSessions?.() ?? [],
    getClaimedPlan: sessionId => runtime.planManager.claimedPlanFor(sessionId) ?? null,
    getSequence: sequenceId => runtime.planManager.getSequence(sequenceId),
  };
}

/** A factory role (not ad hoc, not outside a factory): the session runs unattended. */
export function isFactoryRole(session: Pick<SessionInfo, 'factoryId' | 'factoryRoleId'>): session is SessionInfo & { factoryId: string; factoryRoleId: string } {
  return !!session.factoryId && !!session.factoryRoleId && session.factoryRoleId !== 'adhoc';
}

/**
 * The context for a session, or null for one that has none to be told: ad hoc, outside a
 * factory, or naming a role or factory that no longer exists (the hook policy handles that case).
 */
export function resolveRoleContext(session: SessionInfo, sources: RoleContextSources): RoleContextInput | null {
  if (!isFactoryRole(session)) return null;
  const role = sources.getRole(session.factoryRoleId);
  const factory = sources.getFactory(session.factoryId);
  if (!role || !factory) return null;
  const plan = sources.getClaimedPlan(session.id);
  const leadsNext = !!session.factoryLeadBranch && !!plan && 'status' in plan
    && nextLead(plan, session.factoryLeadBranch, (sources.getAllSessions?.() ?? []).filter(s => s.factoryId === factory.id))?.id === session.id;
  const parent = session.createdBySessionId ? sources.getSession(session.createdBySessionId) : null;
  return {
    session, role, factory,
    parent: parent ? { name: parent.name, ...(parent.factoryRoleId ? { roleId: parent.factoryRoleId } : {}) } : null,
    plan,
    ...(leadsNext ? { leadsNext } : {}),
    sequence: session.factorySequenceId ? sources.getSequence?.(session.factorySequenceId) ?? null : null,
  };
}
