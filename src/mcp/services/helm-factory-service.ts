/**
 * Software Factory operations over MCP: spawning team members (and the worktree
 * a worker needs), landing finished work, and reporting status. See
 * docs/software-factory.md.
 *
 * Helm owns the whole lifecycle of a worktree and its branch; the hook policy
 * denies the raw git commands to every factory role, so this is the only way
 * one comes or goes.
 */
import { logger } from '../../utils/logger.js';
import type { PlanItem } from '../../types/plan.js';
import type { Factory, RoleDefinition } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';
import type { FactoryManager } from '../../session/factory-manager.js';
import { ADHOC_ROLE_ID, type RoleManager } from '../../session/role-manager.js';
import type { ProjectStore } from '../../session/project-store.js';
import type { SessionManager } from '../../session/manager.js';
import type { PlanManager } from '../../session/plan-manager.js';
import { isFreshQuotaUsageSnapshot, SESSION_QUOTA_USAGE_MAX_AGE_MS } from '../../session/quota-usage.js';
import * as factoryGit from '../../session/factory-git.js';
import type { HelmSessionService } from './helm-session-service.js';

/** Refuse to start more work on an account whose weekly quota is this used. */
export const QUOTA_SPAWN_CAP_PERCENT = 85;

export interface FactorySpawnParams {
  /** Optional when the caller is itself in a factory; the worker joins that one. */
  factoryId?: string;
  planId: string;
  roleId: string;
  cliTypeId: string;
  name?: string;
  /** Extra instruction after the role brief; a default naming the plan is used when absent. */
  prompt?: string;
}

export interface FactorySpawnResult {
  sessionId: string;
  factoryId: string;
  roleId: string;
  planId: string;
  worktree?: { path: string; branch: string; baseBranch: string };
}

export interface FactoryServiceDeps {
  sessionManager: SessionManager;
  sessionService: HelmSessionService;
  planManager: PlanManager;
  projectStore: ProjectStore | undefined;
  roles: () => RoleManager | null;
  factories: () => FactoryManager | null;
  resolveCliTypeId: (ref: string) => string | null;
  claimPlan: (sessionId: string, planId: string) => void;
  now?: () => number;
}

export class HelmFactoryService {
  constructor(private readonly deps: FactoryServiceDeps) {}

  async spawn(callerSessionId: string | undefined, params: FactorySpawnParams): Promise<FactorySpawnResult> {
    const caller = callerSessionId ? this.deps.sessionManager.getSession(callerSessionId) : null;
    if (!caller) throw new Error('factory_spawn must be called from a session: the caller becomes the new session\'s superior');
    const callerRole = this.roles().get(caller.factoryRoleId ?? ADHOC_ROLE_ID);
    if (!callerRole?.canSpawn) throw new Error(`Your role "${caller.factoryRoleId}" may not create sessions. Ask your superior.`);

    const factory = this.factoryFor(caller, params.factoryId);
    const role = this.roles().resolve(params.roleId);
    if (role.id === ADHOC_ROLE_ID) throw new Error('factory_spawn creates factory roles; use session_create for an ad hoc session');
    const cliTypeId = this.deps.resolveCliTypeId(params.cliTypeId);
    if (!cliTypeId) throw new Error(`Unknown CLI type: ${params.cliTypeId}`);
    const project = this.deps.projectStore?.getById(factory.projectId);
    if (!project) throw new Error(`The factory's project no longer exists: ${factory.projectId}`);
    const plan = this.planFor(params.planId, factory);

    this.checkWorkerCap(factory, role);
    this.checkQuota(cliTypeId);

    const prompt = params.prompt?.trim() || defaultPrompt(role, plan);
    const spawnOptions = {
      creatorSessionId: caller.id,
      roleId: role.id,
      factoryId: factory.id,
      initialPrompt: prompt,
      expectsResponse: true,
    };
    if (role.write !== 'worktree') {
      const created = this.deps.sessionService.spawnCli(cliTypeId, project.canonicalPath, params.name ?? `${role.name} ${plan.humanId}`, spawnOptions);
      this.deps.sessionManager.updateSession(created.id, { reportsTo: caller.id });
      return { sessionId: created.id, factoryId: factory.id, roleId: role.id, planId: plan.id };
    }
    return this.spawnWorker({ caller, factory, role, cliTypeId, plan, projectDir: project.canonicalPath, projectId: project.id, name: params.name, spawnOptions });
  }

  private async spawnWorker(input: {
    caller: SessionInfo; factory: Factory; role: RoleDefinition; cliTypeId: string; plan: PlanItem;
    projectDir: string; projectId: string; name?: string; spawnOptions: Parameters<HelmSessionService['spawnCli']>[3];
  }): Promise<FactorySpawnResult> {
    const { factory, plan, projectDir, projectId } = input;
    const branch = `${plan.humanId}-${slugify(plan.title)}`;
    const path = factoryGit.worktreePathFor(projectDir, branch);
    await factoryGit.createWorktree({ repoDir: projectDir, targetBranch: factory.targetBranch, branch, path });
    // A worktree is one more directory of its project while it lives, so the usual
    // working-directory gate, project grouping and plan claim all accept it.
    const store = this.deps.projectStore!;
    store.addDirectory(projectId, path);
    store.save();
    let sessionId: string | undefined;
    try {
      const created = this.deps.sessionService.spawnCli(input.cliTypeId, path, input.name ?? `${input.role.name} ${plan.humanId}`, input.spawnOptions);
      sessionId = created.id;
      this.deps.sessionManager.updateSession(sessionId, { reportsTo: input.caller.id });
      this.deps.claimPlan(sessionId, plan.id);
    } catch (error) {
      await this.rollbackWorker(projectDir, projectId, path, branch, sessionId);
      throw error;
    }
    logger.info(`[Factory] ${factory.name}: worker ${sessionId} on ${branch} (${path})`);
    return { sessionId, factoryId: factory.id, roleId: input.role.id, planId: plan.id, worktree: { path, branch, baseBranch: factory.targetBranch } };
  }

  private async rollbackWorker(projectDir: string, projectId: string, path: string, branch: string, sessionId?: string): Promise<void> {
    try {
      if (sessionId && this.deps.sessionManager.hasSession(sessionId)) this.deps.sessionService.hardCloseSession(sessionId);
    } catch (error) {
      logger.error(`[Factory] Rollback could not close ${sessionId}: ${error}`);
    }
    try {
      this.deps.projectStore?.removeDirectory(projectId, path);
      this.deps.projectStore?.save();
      await factoryGit.removeWorktree(projectDir, path);
      await factoryGit.git(projectDir, ['branch', '-D', branch]);
    } catch (error) {
      logger.error(`[Factory] Rollback could not remove worktree ${path}: ${error}`);
    }
  }

  private factoryFor(caller: SessionInfo, requested: string | undefined): Factory {
    if (requested && caller.factoryId && requested !== caller.factoryId) {
      throw new Error(`You work in factory ${caller.factoryId}; you cannot spawn into ${requested}`);
    }
    const id = requested ?? caller.factoryId;
    if (!id) throw new Error('factoryId is required: you are not in a factory (see factory_list)');
    return this.factories().mustGet(id);
  }

  /** The plan must exist, belong to the factory's project, and have a human id (P-1234) to name the worktree. */
  private planFor(ref: string, factory: Factory): PlanItem {
    const resolution = this.deps.planManager.resolveItemRef(ref);
    if (resolution.status === 'ambiguous') throw new Error(`Plan reference is ambiguous: ${ref}`);
    if (resolution.status !== 'found') throw new Error(`Plan not found: ${ref}`);
    const plan = resolution.item;
    const projectId = plan.projectId ?? this.deps.projectStore?.findByPath(plan.dirPath)?.id;
    if (projectId !== factory.projectId) throw new Error(`Plan ${plan.humanId ?? ref} belongs to another project than factory "${factory.name}"`);
    if (!plan.humanId || !/^P-\d+$/.test(plan.humanId)) throw new Error(`Plan ${ref} has no P-number to name its worktree after`);
    if (plan.status === 'done') throw new Error(`Plan ${plan.humanId} is already done`);
    return plan as PlanItem & { humanId: string };
  }

  /** Workers running in this factory: live sessions whose role writes in a worktree. */
  private checkWorkerCap(factory: Factory, role: RoleDefinition): void {
    if (role.write !== 'worktree') return;
    const running = this.deps.sessionManager.getAllSessions().filter(s =>
      s.factoryId === factory.id && s.factoryRoleId && this.roles().get(s.factoryRoleId)?.write === 'worktree').length;
    if (running >= factory.maxWorkers) {
      throw new Error(`Factory "${factory.name}" already runs ${running} of ${factory.maxWorkers} workers: merge or close one first, or raise maxWorkers with factory_update`);
    }
  }

  /** Quota is per account, and sessions of one CLI type share one: refuse when any fresh reading is over the cap. */
  private checkQuota(cliTypeId: string): void {
    const now = (this.deps.now ?? Date.now)();
    let worst = 0;
    for (const session of this.deps.sessionManager.getAllSessions()) {
      const quota = session.quotaUsage;
      if (session.cliType !== cliTypeId || !quota || !isFreshQuotaUsageSnapshot(quota, now, SESSION_QUOTA_USAGE_MAX_AGE_MS)) continue;
      worst = Math.max(worst, quota.weekly.usedPercent);
    }
    if (worst >= QUOTA_SPAWN_CAP_PERCENT) {
      throw new Error(`The weekly quota for this CLI type is ${Math.round(worst)}% used (cap ${QUOTA_SPAWN_CAP_PERCENT}%): not starting more work on it. Use another CLI type or wait for the reset.`);
    }
  }

  private roles(): RoleManager {
    const roles = this.deps.roles();
    if (!roles) throw new Error('Roles are not available');
    return roles;
  }

  private factories(): FactoryManager {
    const factories = this.deps.factories();
    if (!factories) throw new Error('Factories are not available');
    return factories;
  }
}

/** Lowercase, dash-separated, bounded: it becomes a branch name and a directory name. */
export function slugify(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return slug || 'work';
}

function defaultPrompt(role: RoleDefinition, plan: PlanItem): string {
  const subject = `plan ${plan.humanId} "${plan.title}"`;
  return role.write === 'worktree'
    ? `Your task is ${subject}. Read it with plan_get, implement it in this worktree, commit your work here, then report to the session that spawned you.`
    : `Your task concerns ${subject}. Read it with plan_get, do your part, and report to the session that spawned you.`;
}
