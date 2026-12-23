/**
 * HelmDirectoryService tests — project-aware directory listing.
 */

import { describe, it, expect, vi } from 'vitest';
import { HelmDirectoryService } from '../src/mcp/services/helm-directory-service.js';
import { normalizeProjectPath } from '../src/session/project-identity.js';

function makeConfigLoader(workingDirs: Array<{ path: string; name: string }>) {
  return {
    getWorkingDirectories: vi.fn(() => workingDirs),
    getCliTypes: vi.fn(() => []),
    getCliTypeEntry: vi.fn(() => null),
  };
}

function makeSessionManager(sessions: Array<{ workingDir?: string; projectPath?: string }>) {
  return {
    getAllSessions: vi.fn(() => sessions),
  };
}

function makePlanManager(planDirs: string[]) {
  return {
    getForDirectory: vi.fn((dir: string) =>
      planDirs.includes(dir) ? [{ id: 'p1', dirPath: dir }] : [],
    ),
    getAllPlanDirectories: vi.fn(() => planDirs),
  };
}

function makeProjectStore(records: Array<{ id: string; canonicalPath: string; name: string; alternatePaths?: string[] }>) {
  return {
    findByPath: vi.fn((path: string) =>
      records.find((r) => normalizeProjectPath(r.canonicalPath) === normalizeProjectPath(path)
        || r.alternatePaths?.some((alternatePath) => normalizeProjectPath(alternatePath) === normalizeProjectPath(path))),
    ),
  };
}

describe('HelmDirectoryService', () => {
  it('marks canonical and alternate folders so clients can put Main first after a project rename', () => {
    const configLoader = makeConfigLoader([
      { path: '/repo/alternate', name: 'docs' },
      { path: '/repo/main/', name: 'repo' },
    ]);
    const projectStore = makeProjectStore([{
      id: 'proj-1',
      canonicalPath: '/repo/main',
      alternatePaths: ['/repo/alternate'],
      name: 'Renamed Project',
    }]);

    const service = new HelmDirectoryService(
      configLoader as any, makeSessionManager([]) as any, makePlanManager([]) as any, projectStore as any,
    );
    const dirs = service.listDirectories();

    expect(dirs.find((dir) => dir.dirPath === '/repo/main/')).toMatchObject({
      projectId: 'proj-1',
      projectName: 'Renamed Project',
      isCanonical: true,
    });
    expect(dirs.find((dir) => dir.dirPath === '/repo/alternate')).toMatchObject({
      projectId: 'proj-1',
      projectName: 'Renamed Project',
      isCanonical: false,
    });
  });

  it('lists two manually-configured folders as separate entries with their own projectIds', () => {
    const configLoader = makeConfigLoader([
      { path: '/repo/main', name: 'Main' },
      { path: '/repo/other', name: 'Other' },
    ]);
    const sessionManager = makeSessionManager([
      { workingDir: '/repo/main', projectPath: '/repo/main' },
      { workingDir: '/repo/other', projectPath: '/repo/other' },
    ]);
    const planManager = makePlanManager(['/repo/main', '/repo/other']);
    const projectStore = makeProjectStore([
      { id: 'proj-1', canonicalPath: '/repo/main', name: 'repo' },
      { id: 'proj-2', canonicalPath: '/repo/other', name: 'other' },
    ]);

    const service = new HelmDirectoryService(configLoader as any, sessionManager as any, planManager as any, projectStore as any);
    const dirs = service.listDirectories();

    expect(dirs).toHaveLength(2);
    const main = dirs.find((d) => d.dirPath === '/repo/main');
    const other = dirs.find((d) => d.dirPath === '/repo/other');
    expect(main?.projectId).toBe('proj-1');
    expect(other?.projectId).toBe('proj-2');
    expect(main?.source).toContain('config');
    expect(other?.source).toContain('config');
  });

  it('routes session and plan counts to the correct folder entry', () => {
    const configLoader = makeConfigLoader([
      { path: '/repo/main', name: 'Main' },
      { path: '/repo/other', name: 'Other' },
    ]);
    const sessionManager = makeSessionManager([
      { workingDir: '/repo/main', projectPath: '/repo/main' },
      { workingDir: '/repo/other', projectPath: '/repo/other' },
      { workingDir: '/repo/other', projectPath: '/repo/other' },
    ]);
    const planManager = makePlanManager(['/repo/main', '/repo/main']);
    const projectStore = makeProjectStore([{ id: 'proj-1', canonicalPath: '/repo/main', name: 'repo' }]);

    const service = new HelmDirectoryService(configLoader as any, sessionManager as any, planManager as any, projectStore as any);
    const dirs = service.listDirectories();

    const main = dirs.find((d) => d.dirPath === '/repo/main');
    const other = dirs.find((d) => d.dirPath === '/repo/other');
    expect(main?.sessionCount).toBe(1);
    expect(other?.sessionCount).toBe(2);
    expect(main?.source).toContain('plans');
  });
});
