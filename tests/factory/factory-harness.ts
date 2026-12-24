/**
 * Shared harness for the Software Factory tests: a real HelmControlService with
 * real RoleManager, FactoryManager, ProjectStore and PlanManager (isolated in a
 * temp dir, never the shared APPDATA), over an in-memory session table and a
 * recording PTY fake. `git: true` makes the project a real temp git repository.
 */
import { afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HelmControlService } from '../../src/mcp/helm-control-service.js';
import { RoleManager } from '../../src/session/role-manager.js';
import { FactoryManager } from '../../src/session/factory-manager.js';
import { ProjectStore } from '../../src/session/project-store.js';
import { PlanManager } from '../../src/session/plan-manager.js';
import { planHuddle } from '../../src/session/plan-huddle.js';
import { getProfilePersistencePaths } from '../../src/session/persistence-paths.js';
import { unusedPlanAttachmentManager } from '../helpers/plan-attachment-manager.js';
import { createWorktree, worktreePathFor } from '../../src/session/factory-git.js';
import { slugify } from '../../src/mcp/services/helm-factory-service.js';
import type { Factory, RoleDefinition } from '../../src/types/factory.js';

const tempRoots: string[] = [];
const services: HelmControlService[] = [];
/**
 * The repository every git harness starts as a copy of. One per test run, not per file: making it takes eight git
 * processes. Nothing writes to it, and the run's temp folder goes at the end of the run (tests/global-setup.ts).
 */
const gitSeed = join(tmpdir(), 'helm-factory-git-seed');

function prepareGitSeed(): string {
  if (existsSync(gitSeed)) return gitSeed;
  const root = mkdtempSync(join(tmpdir(), 'helm-factory-seed-'));
  const repo = join(root, 'repo');
  try {
    mkdirSync(repo);
    sh(repo, 'init', '-q', '-b', 'main');
    sh(repo, 'config', 'user.email', 'helm@test');
    sh(repo, 'config', 'user.name', 'Helm Test');
    sh(repo, 'config', 'core.autocrlf', 'false');
    sh(repo, 'config', 'maintenance.auto', 'false');
    sh(repo, 'config', 'gc.auto', '0');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'init');
    try {
      renameSync(repo, gitSeed); // in one step, so another worker never copies half a repository
    } catch (error) {
      if (!existsSync(gitSeed)) throw error; // else another worker was first: use its copy
    }
    return gitSeed;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

afterEach(async () => {
  // A member closing starts a background worktree sweep: let it finish before its repository goes.
  await Promise.all(services.map(service => service.factorySwept()));
  for (const service of services.splice(0)) service.dispose();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

export const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

export function makeFactoryHarness(options: { git?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'helm-factory-'));
  tempRoots.push(root);
  let workDir = process.cwd();
  if (options.git) {
    workDir = join(root, 'repo');
    cpSync(prepareGitSeed(), workDir, { recursive: true });
    const gitDir = lstatSync(join(workDir, '.git'));
    if (!gitDir.isDirectory() || existsSync(join(workDir, '.git', 'objects', 'info', 'alternates'))) {
      throw new Error('Factory test repository seed must be copied into its own .git directory');
    }
  }
  const paths = getProfilePersistencePaths(join(root, 'config'));
  const savedRoles: RoleDefinition[][] = [];
  const savedFactories: Factory[][] = [];
  const roles = new RoleManager({ persist: list => savedRoles.push(list) });
  const sessions = new Map<string, Record<string, any>>();
  let closeGuard: ((session: Record<string, any>) => string | null) | null = null;
  /** CLI types whose hooks count as installed; every test CLI type but 'plain' has them by default. */
  const hooksInstalled = new Set(['claude-code', 'codex']);
  const delivered: Array<{ sessionId: string; text: string }> = [];
  const projectStore = new ProjectStore(paths.projectsFile);
  const project = projectStore.resolveForPath(workDir);
  const planManager = new PlanManager(projectStore, paths);
  const sessionManager = Object.assign(new EventEmitter(), {
    getSession: (id: string) => sessions.get(id) ?? null,
    getAllSessions: () => [...sessions.values()],
    hasSession: (id: string) => sessions.has(id),
    addSession: (info: Record<string, any>) => {
      const projectId = info.workingDir ? projectStore.findByPath(info.workingDir)?.id : undefined;
      sessions.set(info.id, { ...info, ...(projectId ? { projectId } : {}) });
    },
    // Emits session:updated like the real SessionManager, so update listeners (factory ask settling, merge idle wait) run.
    updateSession: (id: string, update: Record<string, any>) => {
      sessions.set(id, { ...sessions.get(id), ...update });
      sessionManager.emit('session:updated', { ...sessions.get(id), timestamp: Date.now() });
    },
    // The real SessionManager's close guard: a user-driven removal asks it; force (the process is gone) and Helm's own cleanup do not.
    setCloseGuard: (guard: (session: Record<string, any>) => string | null) => { closeGuard = guard; },
    closeBlock: (id: string) => { const session = sessions.get(id); return session ? closeGuard?.(session) ?? null : null; },
    removeSession: (id: string, options: { force?: boolean; skipCloseGuard?: boolean } = {}) => {
      const session = sessions.get(id);
      if (!session) throw new Error(`Session with id "${id}" does not exist`);
      if (!options.force && !options.skipCloseGuard) {
        const blocked = closeGuard?.(session);
        if (blocked) throw new Error(blocked);
      }
      sessions.delete(id);
      sessionManager.emit('session:removed', { sessionId: id, session: { ...session }, timestamp: Date.now() });
    },
    setSessionFrozen: (id: string, frozen: boolean) => { sessions.set(id, { ...sessions.get(id), frozen }); },
    getSpawnCwdContext: () => ({ userProfileId: '1', projectStore }),
    getRoleResolver: () => (roleId: string) => roles.get(roleId),
    getUserProfileId: () => '1',
  });
  const ptyManager = {
    has: () => true,
    nudgeResize: () => Promise.resolve(),
    // Like a CLI that answers: its output keeps coming once text reached it. A silent one costs every delivery about
    // 13 s of real waiting, because Helm looks for output and sends the Enter again.
    getTerminalTail: (sessionId: string) => ({ raw: [], stripped: [], lastOutputAt: delivered.some(d => d.sessionId === sessionId) ? Date.now() : 0 }),
    getTerminalViewport: vi.fn(async (_sessionId: string): Promise<string[]> => []),
    spawn: vi.fn(() => ({ pid: 1234 })),
    kill: vi.fn(),
    write: vi.fn(),
    interceptExit: vi.fn(),
    deliverText: vi.fn((sessionId: string, text: string) => { delivered.push({ sessionId, text }); return Promise.resolve(); }),
  };
  const cliEntries: Record<string, Record<string, unknown>> = {
    'claude-code': { name: 'Claude Code', spawnCommand: 'claude', provider: 'claude', helmActions: { export: '/export {path}{Enter}', compact: '/compact {instruction}{Enter}', clear: '/clear{Enter}' } },
    'codex': { name: 'Codex', spawnCommand: 'codex', resumeCommand: 'codex resume {cliThreadId}', provider: 'codex' },
    'copilot': { name: 'Copilot', spawnCommand: 'copilot', provider: 'copilot' },
    'plain': { name: 'Plain tool', spawnCommand: 'plain.exe', provider: null },
  };
  const entryFor = (ref: string) => cliEntries[ref] ?? cliEntries['claude-code'];
  const configLoader = {
    getWorkingDirectories: () => [{ name: 'Work', path: workDir }],
    getCliTypes: () => Object.keys(cliEntries),
    getCliTypeEntry: (ref: string) => entryFor(ref),
    getCliTypeLabel: (ref: string) => cliEntries[ref]?.name ?? ref,
    resolveCliType: (ref: string) => ({ id: ref, config: entryFor(ref) }),
    getAllCliTypes: () => [],
    getCliTypeConfig: () => ({}),
    getMcpConfig: () => ({ enabled: true, port: 47373, authToken: 'helm-token' }),
    getHookInjectionOverrides: () => ({}),
    ensureWorkingDirectory: (dirPath: string, name?: string) => ({ name: name ?? dirPath, path: dirPath }),
  };
  const service = new HelmControlService(
    planManager, sessionManager as never, ptyManager as never, configLoader as never,
    unusedPlanAttachmentManager(), undefined, projectStore,
  );
  services.push(service);
  service.setRoleManager(roles);
  service.setHooksInstalled(async cliTypeId => hooksInstalled.has(cliTypeId));
  const factories = new FactoryManager({
    persist: list => savedFactories.push(list),
    projectExists: id => projectStore.getById(id) !== undefined,
    liveSessionCount: id => [...sessions.values()].filter(s => s.factoryId === id).length,
  });
  service.setFactoryManager(factories);
  return {
    service, roles, factories, project, planManager, projectStore, sessions, sessionManager, configLoader, workDir,
    delivered, savedRoles, savedFactories, ptyManager, hooksInstalled, paths,
  };
}

export function commit(dir: string, file: string, content: string) {
  writeFileSync(join(dir, file), content);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', `edit ${file}`);
}

type Harness = ReturnType<typeof makeFactoryHarness>;

/** Spawn a sequence manager for the sequence titled `title`, made first when the project has none (factory_spawn refuses an unknown one). */
export async function spawnSm(h: Harness, callerId: string, title: string, extra: Record<string, unknown> = {}) {
  if (!h.planManager.getSequencesForDirectory(h.workDir).some(s => s.title === title)) h.planManager.createSequence(h.workDir, title);
  return h.service.factorySpawn(callerId, { roleId: 'sequence-manager', sequence: title, cliTypeId: 'claude-code', ...extra });
}

/**
 * A sequence manager as a Helm from before the trunk model left it: an S-<slug> branch and worktree
 * recorded on the session, and no recorded sequence. Those keep working until their sequence lands.
 */
export async function spawnBranchedSm(h: Harness, callerId: string, title: string) {
  const factoryId = h.sessions.get(callerId)!.factoryId as string;
  const listed = h.factories.get(factoryId)?.sequenceIds ?? [];
  const sm = await spawnSm(h, callerId, title);
  // Spawning one did not hand its sequence to the factory then.
  for (const id of h.factories.get(factoryId)?.sequenceIds ?? []) if (!listed.includes(id)) h.factories.removeSequence(factoryId, id);
  const branch = `S-${slugify(title)}`;
  const path = worktreePathFor(h.workDir, branch);
  await createWorktree({ repoDir: h.workDir, baseBranch: 'main', branch, path });
  h.projectStore.addDirectory(h.project.id, path);
  const { factorySequenceId: _none, ...row } = h.sessions.get(sm.sessionId)!;
  h.sessions.set(sm.sessionId, { ...row, workingDir: path, factoryBranch: branch, factoryBaseSha: sh(path, 'rev-parse', 'HEAD') });
  return { ...sm, worktree: { path, branch, baseBranch: 'main' } };
}

async function teamWith<Sm extends { sessionId: string }>(spawn: (h: Harness, fmId: string) => Promise<Sm>, factoryOptions: { pushToRemote?: boolean }) {
  const h = makeFactoryHarness({ git: true });
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false, ...factoryOptions });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
  const plan = h.planManager.create(h.workDir, 'Add cart', 'do it');
  const sm = await spawn(h, fm.id);
  const worker = await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
  commit(worker.worktree!.path, 'cart.txt', 'cart\n');
  const merge = (caller: string, sessionId: string) => h.service.factoryMerge(caller, sessionId);
  return { h, factory, fm, plan, sm, worker, merge };
}

/** FM -> SM -> worker, the worker cut from the target branch; the worker has committed a file. */
export const trunkTeam = (options: { pushToRemote?: boolean } = {}) => teamWith((h, fmId) => spawnSm(h, fmId, 'Checkout'), options);

/** The same team from before the trunk model: the SM has its own S-checkout branch, its worker is cut from that. */
export const team = (options: { pushToRemote?: boolean } = {}) => teamWith((h, fmId) => spawnBranchedSm(h, fmId, 'Checkout'), options);

/** The usual team (its worker has one commit) with room for a whole huddle. */
export async function huddleTeam() {
  const t = await trunkTeam();
  t.h.factories.update(t.factory.id, { maxWorkers: 8 });
  const spawn = (extra: Record<string, unknown> = {}) =>
    t.h.service.factorySpawn(t.sm.sessionId, { planId: t.plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code', ...extra });
  const onPlan = () => planHuddle(t.h.planManager.getItem(t.plan.id)!, id => t.h.sessions.get(id) as never);
  return { ...t, spawn, join: () => spawn({ joinHuddle: true }), onPlan };
}
