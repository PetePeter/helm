import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { UserTaskManager } = await import('../src/session/user-task-manager.js');
const { createUserTaskStore } = await import('../src/session/user-task-persistence.js');
const { HelmUserTaskService } = await import('../src/mcp/services/helm-user-task-service.js');

describe('HelmUserTaskService', () => {
  let dir: string;
  let manager: InstanceType<typeof UserTaskManager>;
  let service: InstanceType<typeof HelmUserTaskService>;
  const sessions = new Map([['s1', { id: 's1', name: 'helm-core', cliType: 'claude-code', workingDir: 'x:/repo' }]]);
  const artifact = {
    id: 'a1', sessionId: 's1', title: 'Report', kind: 'markdown', createdAt: 1, updatedAt: 1,
    versions: [{ version: 1, content: 'old', createdAt: 1 }, { version: 2, content: '# new', createdAt: 2 }],
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'helm-user-task-svc-'));
    manager = new UserTaskManager(createUserTaskStore(dir));
    service = new HelmUserTaskService({
      manager,
      getSession: id => sessions.get(id),
      findProjectIdByPath: path => (path === 'x:/repo' ? 'proj-1' : undefined),
      projectExists: id => id === 'proj-1',
      getArtifact: id => (id === 'a1' ? artifact as never : null),
      getPlan: id => (id === 'p1' ? { id: 'p1', humanId: 'P-0001', title: 'Ship it', description: 'Do things', status: 'ready', dirPath: 'x:/repo' } as never : null),
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('records an AI caller as a session snapshot with its project, which survives the session closing', () => {
    const row = service.add({ sessionId: 's1' }, { title: 'Approve colours' });
    expect(row).toMatchObject({ author: 'helm-core', projectId: 'proj-1' });
    sessions.delete('s1');
    expect(manager.get(row.id).author).toEqual({ kind: 'ai', name: 'helm-core', cliType: 'claude-code', dir: 'x:/repo', sessionId: 's1' });
    sessions.set('s1', { id: 's1', name: 'helm-core', cliType: 'claude-code', workingDir: 'x:/repo' });
  });

  it('treats a phone caller as the user, with no project', () => {
    const row = service.add({ sessionId: 'mobile:dev-1' }, { title: 'Buy cable' });
    expect(manager.get(row.id)).toMatchObject({ author: { kind: 'user' } });
    expect(row.projectId).toBeUndefined();
  });

  it("refuses another session's artifact and an unknown project", () => {
    sessions.set('s2', { id: 's2', name: 'other', cliType: 'x', workingDir: 'y:/' });
    expect(() => service.add({ sessionId: 's2' }, { title: 'x', attach: [{ artifactId: 'a1' }] })).toThrow(/Artifact not found/);
    expect(() => service.add({ sessionId: 's1' }, { title: 'x', projectId: 'nope' })).toThrow(/Project not found/);
  });
});
