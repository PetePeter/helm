/**
 * Shared harness for the Software Factory tests: a real HelmControlService and
 * RoleManager over an in-memory session table and a recording PTY fake.
 */
import { vi } from 'vitest';
import { HelmControlService } from '../../src/mcp/helm-control-service.js';
import { RoleManager } from '../../src/session/role-manager.js';
import { FactoryManager } from '../../src/session/factory-manager.js';
import { ProjectStore } from '../../src/session/project-store.js';
import { unusedPlanAttachmentManager } from '../helpers/plan-attachment-manager.js';
import type { Factory, RoleDefinition } from '../../src/types/factory.js';

export function makeFactoryHarness(workDir: string = process.cwd()) {
  const sessions = new Map<string, Record<string, any>>();
  const delivered: Array<{ sessionId: string; text: string }> = [];
  const savedRoles: RoleDefinition[][] = [];
  const savedFactories: Factory[][] = [];
  const projectStore = new ProjectStore();
  const project = projectStore.resolveForPath(workDir);
  const sessionManager = {
    getSession: (id: string) => sessions.get(id) ?? null,
    getAllSessions: () => [...sessions.values()],
    hasSession: (id: string) => sessions.has(id),
    addSession: (info: Record<string, any>) => { sessions.set(info.id, { ...info }); },
    updateSession: (id: string, update: Record<string, any>) => { sessions.set(id, { ...sessions.get(id), ...update }); },
    removeSession: (id: string) => { sessions.delete(id); },
    getSpawnCwdContext: () => ({ userProfileId: '1', projectStore }),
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
  const cliEntry = { name: 'Claude Code', spawnCommand: 'claude' };
  const configLoader = {
    getWorkingDirectories: () => [{ name: 'Work', path: workDir }],
    getCliTypes: () => ['claude-code'],
    getCliTypeEntry: () => cliEntry,
    getCliTypeLabel: (ref: string) => ref,
    resolveCliType: (ref: string) => ({ id: ref, config: cliEntry }),
    getAllCliTypes: () => [],
    getCliTypeConfig: () => ({}),
    getMcpConfig: () => ({ enabled: true, port: 47373, authToken: 'helm-token' }),
    getHookInjectionOverrides: () => ({}),
  };
  const planManager = {
    getForDirectory: () => [],
    getItem: vi.fn(),
    getSequence: () => null,
    getProjectIdForDirectory: () => null,
    getDirectoryForProject: () => null,
    exportAll: () => ({}),
    resolveItemRef: () => ({ status: 'missing' as const }),
    setState: vi.fn(),
    claimPlan: () => true,
    claimedItemFor: () => null,
  };
  const service = new HelmControlService(
    planManager as never, sessionManager as never, ptyManager as never, configLoader as never,
    unusedPlanAttachmentManager(), undefined, undefined,
  );
  const roles = new RoleManager({ persist: list => savedRoles.push(list) });
  service.setRoleManager(roles);
  const factories = new FactoryManager({
    persist: list => savedFactories.push(list),
    projectExists: id => projectStore.getById(id) !== undefined,
    liveSessionCount: id => [...sessions.values()].filter(s => s.factoryId === id).length,
  });
  service.setFactoryManager(factories);
  return { service, roles, factories, project, sessions, delivered, savedRoles, savedFactories, ptyManager };
}
