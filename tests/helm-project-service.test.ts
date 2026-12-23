import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ProjectStore } from '../src/session/project-store.js';
import { HelmProjectService } from '../src/mcp/services/helm-project-service.js';

describe('HelmProjectService.createProject', () => {
  let tmpDir: string;
  let projectsFile: string;
  let realDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-project-svc-'));
    projectsFile = path.join(tmpDir, 'projects.json');
    realDir = path.join(tmpDir, 'a-real-project');
    fs.mkdirSync(realDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects a duplicate registration', () => {
    const service = new HelmProjectService(new ProjectStore(projectsFile));
    service.createProject(realDir);
    expect(() => service.createProject(realDir)).toThrow(/already registered/i);
  });
});

describe('HelmProjectService project directories with missing folders', () => {
  let tmpDir: string;
  let projectsFile: string;
  let canonical: string;
  let alive: string;
  let dead: string;
  let service: HelmProjectService;
  let projectId: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-project-dirs-'));
    projectsFile = path.join(tmpDir, 'projects.json');
    canonical = path.join(tmpDir, 'main');
    alive = path.join(tmpDir, 'alive');
    dead = path.join(tmpDir, 'dead');
    for (const d of [canonical, alive, dead]) fs.mkdirSync(d);
    service = new HelmProjectService(new ProjectStore(projectsFile));
    projectId = service.createProject(canonical).id;
    service.addProjectDir(projectId, alive);
    service.addProjectDir(projectId, dead);
    fs.rmSync(dead, { recursive: true }); // worktree deleted after registration
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes a listed alternate path that no longer exists on disk', () => {
    service.removeProjectDir(projectId, dead);
    const reloaded = new HelmProjectService(new ProjectStore(projectsFile));
    expect(reloaded.listProjectDirs(projectId)).toHaveLength(2);
  });

  it('refuses a path not listed for the project, and the canonical path', () => {
    expect(() => service.removeProjectDir(projectId, path.join(tmpDir, 'never'))).toThrow('not listed');
    expect(() => service.removeProjectDir(projectId, canonical)).toThrow('canonical');
  });

  it('prunes only missing alternate paths and persists', () => {
    expect(service.pruneMissingProjectDirs(projectId).removed).toHaveLength(1);
    const reloaded = new HelmProjectService(new ProjectStore(projectsFile));
    expect(reloaded.listProjectDirs(projectId).every(d => d.exists)).toBe(true);
    expect(reloaded.listProjectDirs(projectId)).toHaveLength(2);
  });
});
