import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners: Array<() => void> = [];
const projectList = vi.fn();

vi.mock('../renderer/ipc/clients.js', () => ({
  projectsClient: { projectList: () => projectList() },
  eventsClient: {
    onProjectChanged: (cb: () => void) => {
      listeners.push(cb);
      return () => { listeners.splice(listeners.indexOf(cb), 1); };
    },
  },
}));

const { state } = await import('../renderer/state.js');
const { watchProjects } = await import('../renderer/projects-sync.js');

describe('watchProjects (UAT U24)', () => {
  beforeEach(() => { listeners.length = 0; state.projects = []; });

  it('a project created while the window is open reaches state.projects without a reload', async () => {
    const stop = watchProjects();
    projectList.mockResolvedValue([{ id: 'p1', name: 'New', canonicalPath: 'X:/new' }]);
    listeners.forEach(cb => cb());
    await vi.waitFor(() => expect(state.projects.map(p => p.id)).toEqual(['p1']));
    stop();
    expect(listeners).toHaveLength(0);
  });
});
