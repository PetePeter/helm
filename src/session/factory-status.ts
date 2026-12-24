/**
 * factory_status: the factory -> manager -> sequence managers -> workers tree, as data.
 * Pure over what it is given, so the MCP tool and the IPC handler build the same shape.
 */
import { basename, dirname } from 'node:path';
import type { Factory, FactoryHuddle, FactoryIntakeItem, FactoryNode, FactoryStatus, MemberNode, RoleWriteScope } from '../types/factory.js';
import type { SessionInfo } from '../types/session.js';
import type { PlanItem } from '../types/plan.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';
import { samePath, worktreeRoot } from './factory-git.js';
import { huddleWorkers } from './huddle-members.js';
import { huddleRequestNodes } from './huddle-requests.js';
import { planHuddle } from './plan-huddle.js';
import { factoryEvents } from './factory-event-log.js';
import { worstFactoryCap, type FactoryCap } from './quota-cap.js';

export interface FactoryStatusSource {
  factories: readonly Factory[];
  sessions: readonly SessionInfo[];
  /** Write scope of a role id, when the role exists. */
  roleWrite: (roleId: string) => RoleWriteScope | undefined;
  /** Where the project's repository lives; absent when the project is gone. */
  /** The repository the factory works in (session/factory-repos.ts). */
  repoDir: (factory: Factory) => string | undefined;
  /** Plans of the project that could be started now. */
  startablePlans: (projectId: string) => readonly PlanItem[];
  /** The plan a session works on. */
  planOf: (sessionId: string) => PlanItem | null;
  /** The quota cap of the account a session bills to; null when it has none (API key, plain shell) or there is no ledger. */
  accountCap?: (session: SessionInfo) => FactoryCap | null;
}

export function buildFactoryStatus(source: FactoryStatusSource, filter: { projectId?: string; factoryId?: string } = {}): FactoryStatus {
  const factories = source.factories.filter(f =>
    (!filter.projectId || f.projectId === filter.projectId) && (!filter.factoryId || f.id === filter.factoryId));
  return { factories: factories.map(factory => nodeFor(factory, source)) };
}

function nodeFor(factory: Factory, source: FactoryStatusSource): FactoryNode {
  const members = source.sessions.filter(s => s.factoryId === factory.id);
  const projectDir = source.repoDir(factory);
  const memberNode = (session: SessionInfo): MemberNode => ({
    sessionId: session.id,
    name: session.name,
    roleId: session.factoryRoleId ?? ADHOC_ROLE_ID,
    ...(session.roleEnforcement ? { roleEnforcement: session.roleEnforcement } : {}),
    ...(session.currentPlanId ? { planId: session.currentPlanId } : {}),
    ...(session.factorySequenceId ? { sequenceId: session.factorySequenceId } : {}),
    ...branchOf(session, factory, projectDir),
    children: members.filter(child => child.createdBySessionId === session.id).map(memberNode),
  });
  const ids = new Set(members.map(s => s.id));
  // A member whose spawner is gone (or never a member) is a root too, so nothing drops out of the tree.
  const startable = source.startablePlans(factory.projectId);
  const intake = intakeOf(startable);
  const roots = members.filter(s => !s.createdBySessionId || !ids.has(s.createdBySessionId));
  return {
    id: factory.id,
    projectId: factory.projectId,
    name: factory.name,
    targetBranch: factory.targetBranch,
    maxWorkers: factory.maxWorkers,
    pushToRemote: factory.pushToRemote,
    ...(factory.keepWarmManagers ? { keepWarmManagers: true } : {}),
    ...(factory.keepWarmWorkers ? { keepWarmWorkers: true } : {}),
    ...(factory.toolPools ? { toolPools: structuredClone(factory.toolPools) } : {}),
    ...(factory.contextLimits ? { contextLimits: structuredClone(factory.contextLimits) } : {}),
    ...(factory.uatEvery !== undefined ? { uatEvery: factory.uatEvery } : {}),
    ...(factory.uatPrompt ? { uatPrompt: factory.uatPrompt } : {}),
    ...(factory.uatRounds ? { uatRounds: structuredClone(factory.uatRounds) } : {}),
    workerCount: members.filter(s => s.factoryRoleId && source.roleWrite(s.factoryRoleId) === 'worktree').length,
    readyCount: startable.length,
    intake,
    intakeCount: intake.length,
    paused: factory.paused === true,
    cap: worstFactoryCap(members.flatMap(s => source.accountCap?.(s) ?? [])),
    asks: (factory.asks ?? []).map(ask => ({ ...ask })),
    settledAsks: (factory.settledAsks ?? []).map(ask => ({ ...ask })),
    ...huddleRequestNodes(factory, id => source.sessions.find(s => s.id === id)?.name),
    ...huddlesOf(members, source),
    merges: (factory.merges ?? []).map(merge => ({ ...merge })),
    events: factoryEvents(factory, id => members.find(s => s.id === id)?.name),
    members: roots.map(memberNode),
    sequenceIds: [...(factory.sequenceIds ?? [])],
    ...(projectDir ? { projectDir } : {}),
  };
}

/** Every huddle has a joined worker, so those lead to the plans. */
function huddlesOf(members: readonly SessionInfo[], source: FactoryStatusSource): { huddles?: FactoryHuddle[] } {
  const plans = new Set(members.filter(s => s.factoryLeadBranch).map(s => source.planOf(s.id)).filter((plan): plan is PlanItem => !!plan));
  const nameOf = (id: string) => source.sessions.find(s => s.id === id)?.name;
  const huddles = [...plans].flatMap((plan): FactoryHuddle[] => {
    const workers = huddleWorkers(planHuddle(plan, id => source.sessions.find(s => s.id === id)).members);
    if (!workers.length) return [];
    const reason = plan.huddle;
    return [{
      planId: plan.id, plan: plan.humanId ?? plan.id, lead: workers[0]!.name, workers: workers.length,
      ...(reason ? { askedBy: nameOf(reason.askedBy) ?? reason.name, why: reason.why } : {}),
    }];
  });
  return huddles.length ? { huddles } : {};
}

/** A manager without a branch of its own works from the target branch; a branch session's is its worktree's name (the two are the same by construction). */
function branchOf(session: SessionInfo, factory: Factory, projectDir: string | undefined): { branch?: string } {
  if (session.factoryRoleId === FACTORY_MANAGER_ROLE_ID) return { branch: factory.targetBranch };
  if (session.factoryBranch) return { branch: session.factoryBranch };
  const dir = session.workingDir;
  if (dir && projectDir && samePath(dirname(dir), worktreeRoot(projectDir))) return { branch: basename(dir) };
  if (session.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID) return { branch: factory.targetBranch };
  return {};
}

/**
 * The factory's intake: startable plans nobody owns yet (no sequence, no claiming session, not an
 * operator task), oldest first. Derived, never stored: the factory manager allocates one with
 * sequence_assign, which takes it out of here.
 */
export function intakeOf(startable: readonly PlanItem[]): FactoryIntakeItem[] {
  return startable
    .filter(plan => !plan.sequenceId && !plan.sessionId && !plan.task)
    .map(plan => ({ planId: plan.humanId ?? plan.id, title: plan.title, dirPath: plan.dirPath, queuedAt: plan.stateUpdatedAt ?? plan.createdAt }))
    .sort((a, b) => a.queuedAt - b.queuedAt);
}
