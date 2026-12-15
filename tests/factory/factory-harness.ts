/**
 * Shared harness for the Software Factory tests: a real HelmControlService with
 * real RoleManager, FactoryManager, ProjectStore and PlanManager (isolated in a
 * temp dir, never the shared APPDATA), over an in-memory session table and a
 * recording PTY fake. `git: true` makes the project a real temp git repository.
 */
import { afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HelmControlService } from '../../src/mcp/helm-control-service.js';
import { RoleManager } from '../../src/session/role-manager.js';
import { FactoryManager } from '../../src/session/factory-manager.js';
import { ProjectStore } from '../../src/session/project-store.js';
import { PlanManager } from '../../src/session/plan-manager.js';
import { getProfilePersistencePaths } from '../../src/session/persistence-paths.js';
import { unusedPlanAttachmentManager } from '../helpers/plan-attachment-manager.js';
import type { Factory, RoleDefinition } from '../../src/types/factory.js';

const tempRoots: string[] = [];
afterEach(() => { for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

export const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

export function makeFactoryHarness(options: { git?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'helm-factory-'));
  tempRoots.push(root);
  let workDir = process.cwd();
  if (options.git) {
    workDir = join(root, 'repo');
    mkdirSync(workDir);
    sh(workDir, 'init', '-q', '-b', 'main');
    sh(workDir, 'config', 'user.email', 'helm@test');
    sh(workDir, 'config', 'user.name', 'Helm Test');
    sh(workDir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(workDir, 'a.txt'), 'one\n');
    sh(workDir, 'add', '-A');
    sh(workDir, 'commit', '-q', '-m', 'init');
  }
  const paths = getProfilePersistencePaths(join(root, 'config'));
  const savedRoles: RoleDefinition[][] = [];
  const savedFactories: Factory[][] = [];
  const roles = new RoleManager({ persist: list => savedRoles.push(list) });
  const sessions = new Map<string, Record<string, any>>();
  const delivered: Array<{ sessionId: string; text: string }> = [];
  const projectStore = new ProjectStore(paths.projectsFile);
  const project = projectStore.resolveForPath(workDir);
  const planManager = new PlanManager(projectStore, paths);
  const sessionManager = {
    getSession: (id: string) => sessions.get(id) ?? null,
    getAllSessions: () => [...sessions.values()],
    hasSession: (id: string) => sessions.has(id),
    addSession: (info: Record<string, any>) => {
      const projectId = info.workingDir ? projectStore.findByPath(info.workingDir)?.id : undefined;
      sessions.set(info.id, { ...info, ...(projectId ? { projectId } : {}) });
    },
    updateSession: (id: string, update: Record<string, any>) => { sessions.set(id, { ...sessions.get(id), ...update }); },
    removeSession: (id: string) => { sessions.delete(id); },
    getSpawnCwdContext: () => ({ userProfileId: '1', projectStore }),
    getRoleResolver: () => (roleId: string) => roles.get(roleId),
  };
  const ptyManager = {
    has: () => true,
    nudgeResize: () => Promise.resolve(),
    getTerminalTail: () => ({ raw: [], stripped: [], lastOutputAt: 0 }),
    spawn: vi.fn(() => ({ pid: 1234 })),
    kill: vi.fn(),
    write: vi.fn(),
    deliverText: vi.fn((sessionId: string, text: string) => { delivered.push({ sessionId, text }); return Promise.resolve(); }),
  };
  const cliEntries: Record<string, Record<string, unknown>> = {
    'claude-code': { name: 'Claude Code', spawnCommand: 'claude', provider: 'claude' },
    'codex': { name: 'Codex', spawnCommand: 'codex', resumeCommand: 'codex resume {cliThreadId}', provider: 'codex' },
    'plain': { name: 'Plain tool', spawnCommand: 'plain.exe' },
  };
  const entryFor = (ref: string) => cliEntries[ref] ?? cliEntries['claude-code'];
  const configLoader = {
    getWorkingDirectories: () => [{ name: 'Work', path: workDir }],
    getCliTypes: () => Object.keys(cliEntries),
    getCliTypeEntry: (ref: string) => entryFor(ref),
    getCliTypeLabel: (ref: string) => ref,
    resolveCliType: (ref: string) => ({ id: ref, config: entryFor(ref) }),
    getAllCliTypes: () => [],
    getCliTypeConfig: () => ({}),
    getMcpConfig: () => ({ enabled: true, port: 47373, authToken: 'helm-token' }),
    getHookInjectionOverrides: () => ({}),
    ensureWorkingDirectory: (dirPath: string, name?: string) => ({ name: name ?? dirPath, path: dirPath }),
  };
  const service = new HelmControlService(
    planManager, sessionManager as never, ptyManager as never, configLoader as never,
    unusedPlanAttachmentManager(), undefined, undefined, projectStore,
  );
  service.setRoleManager(roles);
  const factories = new FactoryManager({
    persist: list => savedFactories.push(list),
    projectExists: id => projectStore.getById(id) !== undefined,
    liveSessionCount: id => [...sessions.values()].filter(s => s.factoryId === id).length,
  });
  service.setFactoryManager(factories);
  return {
    service, roles, factories, project, planManager, projectStore, sessions, sessionManager, configLoader, workDir,
    delivered, savedRoles, savedFactories, ptyManager,
  };
}
