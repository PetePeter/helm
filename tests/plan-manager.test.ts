/**
 * PlanManager unit tests — Phase 1 data layer for Directory Plans.
 * TDD: tests written first, implementation follows.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// PlanManager constructor does file I/O — mock all persistence functions
vi.mock('../src/session/persistence.js', () => ({
  savePlanFile: vi.fn(),
  deletePlanFile: vi.fn(),
  listPlanFiles: vi.fn(() => []),
  loadPlanFile: vi.fn(() => null),
  loadDependencies: vi.fn(() => []),
  saveDependencies: vi.fn(),
  cleanupOrphanDependencies: vi.fn(() => ({ removed: 0, deps: [] })),
  loadPlanSequences: vi.fn(() => []),
  savePlanSequences: vi.fn(),
  loadProjectRecords: vi.fn(() => []),
  saveProjectRecords: vi.fn(),
}));

import { PlanManager } from '../src/session/plan-manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { HelmPlanService } from '../src/mcp/services/helm-plan-service.js';
import * as persistence from '../src/session/persistence.js';

describe('PlanManager', () => {
  let pm: PlanManager;

  beforeEach(() => {
    (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (persistence.savePlanFile as unknown as ReturnType<typeof vi.fn>).mockClear();
    (persistence.loadPlanSequences as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (persistence.savePlanSequences as unknown as ReturnType<typeof vi.fn>).mockClear();
    pm = new PlanManager();
  });

  // ─── CRUD ───────────────────────────────────────────────

  describe('create', () => {

    it('assigns projectId immediately when a project store is provided', () => {
      const projectStore = {
        resolveForPath: vi.fn(() => ({ id: 'project-1' })),
        findByPath: vi.fn(() => ({ id: 'project-1' })),
        save: vi.fn(),
      } as any;
      const withProjects = new PlanManager(projectStore);

      const item = withProjects.create('/projects/backend', 'Build Auth', 'JWT middleware');

      expect(item.projectId).toBe('project-1');
      expect(projectStore.resolveForPath).toHaveBeenCalledWith('/projects/backend');
    });

    it('skips resolveForPath on load when item already has projectId', () => {
      const resolveForPath = vi.fn(() => ({ id: 'project-1' }));
      const findByPath = vi.fn(() => ({ id: 'project-1' }));
      const projectStore = { resolveForPath, findByPath, save: vi.fn() } as any;

      // Pre-load an item that already has projectId
      (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(['test.json']);
      (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        id: 'pre-existing',
        dirPath: '/projects/backend',
        title: 'Existing',
        description: '',
        status: 'pending',
        humanId: 'P-0001',
        projectId: 'project-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const withProjects = new PlanManager(projectStore);

      // Item already had projectId — ensurePlanMetadata skips resolveForPath.
      // recomputeStartable → resolveProjectId uses findByPath (read-only) once during construction.
      expect(resolveForPath).not.toHaveBeenCalled();
      expect(findByPath).toHaveBeenCalledTimes(1);

      // getForDirectory triggers resolveProjectId (findByPath) again (no caching at this layer).
      withProjects.getForDirectory('/projects/backend');
      expect(findByPath).toHaveBeenCalledTimes(2);
    });

    // Regression: a plan created in a project's non-canonical (alternate) folder
    // must roll up to the project and be visible when the planner queries by any
    // of the project's directories. Uses the REAL ProjectStore so create's
    // resolveForPath and list's findByPath resolve to the same project.
    describe('alternate-folder plans roll up to the project (regression)', () => {
      let projectStore: ProjectStore;
      let itemId: string;

      beforeEach(() => {
        projectStore = new ProjectStore();
        const project = projectStore.resolveForPath('/projects/app');
        projectStore.addDirectory(project.id, '/projects/app/sub-folder');
        const withProjects = new PlanManager(projectStore);
        itemId = withProjects.createWithType('/projects/app/sub-folder', 'Task', 'desc').id;
        pm = withProjects;
      });

      it('is returned when querying by the project canonical path', () => {
        expect(pm.getForDirectory('/projects/app').map((i) => i.id)).toContain(itemId);
      });
    });
  });

  describe('sequences', () => {

    it('allows sequence assignment across worktrees when both belong to one project', () => {
      const projectStore = {
        resolveForPath: vi.fn((dirPath: string) => ({
          id: dirPath.includes('repo') ? 'project-1' : 'project-2',
        })),
        findByPath: vi.fn((dirPath: string) => ({
          id: dirPath.includes('repo') ? 'project-1' : 'project-2',
        })),
        save: vi.fn(),
      } as any;
      const withProjects = new PlanManager(projectStore);
      const item = withProjects.create('X:\\coding\\repo-a', 'Step', 'Do it');
      const sequence = withProjects.createSequence('X:\\coding\\repo-b', 'Shared mission');

      const assigned = withProjects.assignSequence(item.id, sequence.id);

      expect(assigned?.sequenceId).toBe(sequence.id);
    });

    it('archives only the empty sequences of the directory', () => {
      const item = pm.create('/d', 'Step', 'Do it');
      const used = pm.createSequence('/d', 'Used');
      pm.assignSequence(item.id, used.id);
      const empty = pm.createSequence('/d', 'Empty');
      const elsewhere = pm.createSequence('/other', 'Elsewhere');

      expect(pm.getEmptySequencesForDirectory('/d').map((s) => s.id)).toEqual([empty.id]);
      expect(pm.archiveEmptySequencesForDirectory('/d').map((s) => s.id)).toEqual([empty.id]);

      expect(pm.getSequence(empty.id)?.archivedAt).toEqual(expect.any(Number));
      expect(pm.getSequencesForDirectory('/d').map((s) => s.id)).toEqual([used.id]);
      expect(pm.getSequence(used.id)).not.toBeNull();
      expect(pm.getSequence(elsewhere.id)).not.toBeNull();
      expect(pm.getItem(item.id)?.sequenceId).toBe(used.id);
    });
  });

  describe('metadata migration', () => {
    it('assigns missing humanId and stateUpdatedAt when loading older plan files', () => {
      (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(['legacy.json']);
      (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        id: 'legacy-id',
        dirPath: '/d',
        title: 'Legacy',
        description: 'Older plan',
        status: 'ready',
        createdAt: 100,
        updatedAt: 101,
      });

      pm = new PlanManager();

      expect(pm.getItem('legacy-id')).toMatchObject({
        humanId: expect.stringMatching(/^P-\d{4,}$/),
        stateUpdatedAt: 101,
      });
      expect(persistence.savePlanFile).toHaveBeenCalledWith(expect.objectContaining({
        id: 'legacy-id',
        humanId: expect.stringMatching(/^P-\d{4,}$/),
        stateUpdatedAt: 101,
      }), undefined);
    });

    it('resolves UUID and P-id plan references', () => {
      const item = pm.create('/d', 'Alias me', 'Resolve by either ID');

      expect(pm.resolveItemRef(item.id)).toEqual({ status: 'found', item });
      expect(pm.resolveItemRef(item.humanId!.toLowerCase())).toEqual({ status: 'found', item });
      expect(pm.resolveItemRef('P-9999')).toEqual({ status: 'missing' });
    });

    it('continues allocating humanIds past P-9999 without rollover truncation', () => {
      (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(['legacy.json']);
      (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        id: 'legacy-id',
        humanId: 'P-10000',
        dirPath: '/d',
        title: 'Legacy',
        description: 'Older plan',
        status: 'ready',
        createdAt: 100,
        updatedAt: 101,
      });

      pm = new PlanManager();
      const created = pm.create('/d', 'Next', 'Still increments');

      expect(created.humanId).toBe('P-10001');
      expect(pm.resolveItemRef('P-10001')).toEqual({ status: 'found', item: created });
    });

    it('reports ambiguous P-id references', () => {
      (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(['a.json', 'b.json']);
      (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce({
          id: 'a',
          humanId: 'P-0042',
          dirPath: '/d',
          title: 'A',
          description: 'First',
          status: 'ready',
          createdAt: 100,
          updatedAt: 101,
        })
        .mockReturnValueOnce({
          id: 'b',
          humanId: 'P-0042',
          dirPath: '/d',
          title: 'B',
          description: 'Second',
          status: 'ready',
          createdAt: 100,
          updatedAt: 101,
        });

      pm = new PlanManager();

      expect(pm.resolveItemRef('P-0042')).toMatchObject({
        status: 'ambiguous',
        matches: [
          expect.objectContaining({ id: 'a' }),
          expect.objectContaining({ id: 'b' }),
        ],
      });
      expect(pm.resolveItemRef('P-42')).toMatchObject({
        status: 'ambiguous',
        matches: [
          expect.objectContaining({ id: 'a' }),
          expect.objectContaining({ id: 'b' }),
        ],
      });
    });
  });

  describe('delete', () => {

    it('rewires a simple dependency chain when deleting the middle item', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      const c = pm.create('/d', 'C', '');
      pm.addDependency(a.id, b.id);
      pm.addDependency(b.id, c.id);

      pm.delete(b.id);

      const exported = pm.exportDirectory('/d');
      expect(exported?.dependencies).toEqual([{ fromId: a.id, toId: c.id }]);
      const cNow = pm.getItem(c.id);
      expect(cNow).not.toBeNull();
      expect(cNow!.status).toBe('planning');
      expect(pm.getItem(b.id)?.archivedAt).toEqual(expect.any(Number));
      expect(pm.getHandovers(c.id)).not.toHaveProperty('handovers');
    });

    it('rewires all valid parent and child dependency pairs', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      const middle = pm.create('/d', 'Middle', '');
      const c = pm.create('/d', 'C', '');
      const d = pm.create('/d', 'D', '');
      pm.addDependency(a.id, middle.id);
      pm.addDependency(b.id, middle.id);
      pm.addDependency(middle.id, c.id);
      pm.addDependency(middle.id, d.id);

      pm.delete(middle.id);

      expect(pm.exportDirectory('/d')?.dependencies).toEqual(expect.arrayContaining([
        { fromId: a.id, toId: c.id },
        { fromId: a.id, toId: d.id },
        { fromId: b.id, toId: c.id },
        { fromId: b.id, toId: d.id },
      ]));
      expect(pm.exportDirectory('/d')?.dependencies).toHaveLength(4);
    });

    it('skips rewired links that would create a cycle', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      const c = pm.create('/d', 'C', '');
      pm.addDependency(a.id, b.id);
      pm.addDependency(b.id, c.id);
      pm.addDependency(c.id, a.id);

      // The cycle candidate is rejected up front, so add the reverse edge by importing a legacy graph.
      pm.importAll({
        '/d': {
          dirPath: '/d',
          items: [a, b, c],
          dependencies: [
            { fromId: a.id, toId: b.id },
            { fromId: b.id, toId: c.id },
            { fromId: c.id, toId: a.id },
          ],
        },
      });

      pm.delete(b.id);

      expect(pm.exportDirectory('/d')?.dependencies).toEqual([{ fromId: c.id, toId: a.id }]);
    });

    it('skips rewired links across directories', () => {
      const a = pm.create('/a', 'A', '');
      const b = pm.create('/a', 'B', '');
      const c = pm.create('/c', 'C', '');
      pm.importAll({
        '/a': {
          dirPath: '/a',
          items: [a, b],
          dependencies: [
            { fromId: a.id, toId: b.id },
            { fromId: b.id, toId: c.id },
          ],
        },
        '/c': {
          dirPath: '/c',
          items: [c],
          dependencies: [],
        },
      });

      pm.delete(b.id);

      expect(pm.exportDirectory('/a')?.dependencies).toEqual([]);
      expect(pm.exportDirectory('/c')?.dependencies).toEqual([]);
    });

    it('withdraws an unfinished prerequisite without completion or auto-start', () => {
      const prerequisite = pm.create('/d', 'Withdrawn', '');
      const followUp = pm.create('/d', 'Follow-up', '');
      pm.addDependency(prerequisite.id, followUp.id);
      pm.setState(prerequisite.id, 'coding');
      const completed = vi.fn();
      pm.on('plan:completed', completed);

      pm.delete(prerequisite.id);

      expect(pm.getItem(prerequisite.id)).toMatchObject({ status: 'coding', archivedAt: expect.any(Number) });
      expect(pm.getStartableForDirectory('/d').map(item => item.id)).toContain(followUp.id);
      expect(pm.getItem(followUp.id)?.status).toBe('ready');
      expect(pm.getItem(followUp.id)?.status).not.toBe('coding');
      expect(pm.getHandovers(followUp.id)).not.toHaveProperty('handovers');
      expect(completed).not.toHaveBeenCalled();
    });

    it('does not allow archived plans to be claimed, accepted, applied, completed or moved', () => {
      const item = pm.create('/d', 'Retired', '');
      pm.delete(item.id);
      const suggestion = pm.createSuggested('/d', 'Rejected', '');
      pm.delete(suggestion.id);

      expect(pm.claimPlan(item.id, 'session-1')).toBe(false);
      expect(pm.applyItem(item.id)).toBeNull();
      expect(pm.completeItem(item.id, 'This work is long enough to finish')).toBeNull();
      expect(pm.setState(item.id, 'coding')).toBeNull();
      expect(pm.acceptSuggested(suggestion.id)).toBeNull();
      expect(pm.getItem(item.id)?.status).toBe('ready');
      expect(pm.getItem(suggestion.id)?.status).toBe('suggested');
    });

    it('archives sequences and their members, while sequence-only archive keeps plans live and unassigned', () => {
      const sequence = pm.createSequence('/d', 'Sequence');
      const member = pm.create('/d', 'Member', '');
      pm.assignSequence(member.id, sequence.id);

      expect(pm.deleteSequence(sequence.id)).toBe(true);

      expect(pm.getSequence(sequence.id)?.archivedAt).toEqual(expect.any(Number));
      expect(pm.getSequencesForDirectory('/d')).toEqual([]);
      expect(pm.updateSequence(sequence.id, { title: 'revived' })).toBeNull();
      expect(pm.getItem(member.id)?.sequenceId).toBeUndefined();
      expect(pm.getForDirectory('/d').map(item => item.id)).toEqual([member.id]);
      expect(pm.deleteSequence(sequence.id)).toBe(true);
    });
  });

  // ─── Dependencies ──────────────────────────────────────

  describe('addDependency', () => {

    it('rejects cycle A→B→C→A', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      const c = pm.create('/d', 'C', '');

      pm.addDependency(a.id, b.id);
      pm.addDependency(b.id, c.id);

      // C→A would create a cycle
      expect(pm.addDependency(c.id, a.id)).toBe(false);
    });

    it('allows diamond shape (A→C, B→C)', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      const c = pm.create('/d', 'C', '');

      expect(pm.addDependency(a.id, c.id)).toBe(true);
      expect(pm.addDependency(b.id, c.id)).toBe(true);

      // c is pending because both a and b are not done
      expect(pm.getItem(c.id)!.status).toBe('planning');
    });
  });

  describe('plan_nextplan_link across project directories', () => {
    it('links plans from different directories of the same project (worktree regression)', () => {
      const projectStore = new ProjectStore();
      const project = projectStore.resolveForPath('/projects/app');
      projectStore.addDirectory(project.id, '/projects/app-worktree');
      const withProjects = new PlanManager(projectStore);
      const service = new HelmPlanService(withProjects, {} as any, {} as any);
      const a = withProjects.create('/projects/app', 'A', '');
      const b = withProjects.create('/projects/app-worktree', 'B', '');
      const other = withProjects.create('/projects/other', 'C', '');

      service.linkPlans(a.id, b.id);

      expect(withProjects.exportDirectory('/projects/app')!.dependencies)
        .toContainEqual(expect.objectContaining({ fromId: a.id, toId: b.id }));
      expect(() => service.linkPlans(a.id, other.id)).toThrow('across different projects');
    });
  });

  describe('removeDependency', () => {

    it('recomputes startable after removal', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      pm.addDependency(a.id, b.id);
      expect(pm.getItem(b.id)!.status).toBe('planning');

      pm.removeDependency(a.id, b.id);
      expect(pm.getItem(b.id)!.status).toBe('ready');
    });
  });

  // ─── Project Directory Resolution ─────────────────────────────

  describe('getDirectoryForProject', () => {
    // Regression: the directory used to be inferred by scanning plans/sequences, so a registered
    // project with no plans yet resolved to null.
    it('resolves a registered project with no plans to its canonical path', () => {
      const projectStore = new ProjectStore();
      const project = projectStore.resolveForPath('/projects/fresh');

      // Assert against the store's canonical path — normalizeProjectPath is
      // platform-dependent (Windows resolves this to a drive-rooted path).
      expect(new PlanManager(projectStore).getDirectoryForProject(project.id)).toBe(project.canonicalPath);
    });
  });

  // ─── Startable Computation ─────────────────────────────

  describe('startable computation', () => {

    it('completing a dep cascades startable to dependents', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      const c = pm.create('/d', 'C', '');
      pm.addDependency(a.id, b.id);
      pm.addDependency(b.id, c.id);

      // Complete a → b becomes startable
      pm.applyItem(a.id);
      pm.completeItem(a.id, 'Completed this task successfully');
      expect(pm.getItem(b.id)!.status).toBe('ready');
      expect(pm.getItem(c.id)!.status).toBe('planning');

      // Complete b → c becomes startable
      pm.applyItem(b.id);
      pm.completeItem(b.id, 'Completed this task successfully');
      expect(pm.getItem(c.id)!.status).toBe('ready');
    });
  });

  // ─── Lifecycle ─────────────────────────────────────────

  describe('completeItem', () => {
    it('transitions doing→done and cascades startable recompute', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      pm.addDependency(a.id, b.id);

      pm.applyItem(a.id);
      const completed = pm.completeItem(a.id, 'Completed this task successfully');

      expect(completed).not.toBeNull();
      expect(completed!.status).toBe('done');
      expect(pm.getItem(b.id)!.status).toBe('ready');
    });

    describe('completionNotes validation', () => {

      it('rejects completionNotes shorter than 10 characters', () => {
        const item = pm.create('/d', 'Task', '');
        pm.applyItem(item.id);
        expect(pm.completeItem(item.id, 'Short')).toBeNull();
        expect(pm.getItem(item.id)!.status).toBe('coding');
      });
    });
  });

  // ─── Directory Scoping ─────────────────────────────────

  describe('directory scoping', () => {

    it('aggregates same-project plans across worktrees when a project store is provided', () => {
      const projectStore = {
        resolveForPath: vi.fn((dirPath: string) => ({
          id: dirPath.includes('repo') ? 'project-1' : 'project-2',
        })),
        findByPath: vi.fn((dirPath: string) => ({
          id: dirPath.includes('repo') ? 'project-1' : 'project-2',
        })),
        save: vi.fn(),
      } as any;
      const withProjects = new PlanManager(projectStore);
      const a = withProjects.create('X:\\coding\\repo-a', 'A', '');
      const b = withProjects.create('X:\\coding\\repo-b', 'B', '');
      withProjects.create('X:\\coding\\other', 'C', '');

      const items = withProjects.getForDirectory('X:\\coding\\repo-a');

      expect(items.map((item) => item.id)).toEqual(expect.arrayContaining([a.id, b.id]));
      expect(items).toHaveLength(2);
    });
  });

  describe('setState', () => {
    it('preserves blocked items during recompute', () => {
      const a = pm.create('/d', 'A', '');
      const b = pm.create('/d', 'B', '');
      pm.addDependency(a.id, b.id);
      pm.applyItem(a.id);
      pm.setState(a.id, 'blocked', 'Waiting for review');
      pm.removeDependency(a.id, b.id);

      expect(pm.getItem(a.id)?.status).toBe('blocked');
      expect(pm.getItem(a.id)?.stateInfo).toBe('Waiting for review');
    });

    it('preserves an explicit planning state even when dependencies are satisfied', () => {
      const item = pm.create('/d', 'Task', '');

      const planning = pm.setState(item.id, 'planning');

      expect(planning?.status).toBe('planning');
      expect(pm.getItem(item.id)?.status).toBe('planning');
    });

    it('rejects done to pending', () => {
      const item = pm.create('/d', 'Task', '');
      pm.applyItem(item.id);
      pm.completeItem(item.id, 'Completed this task successfully');

      expect(pm.setState(item.id, 'planning')).toBeNull();
    });
  });

  // ─── Events ────────────────────────────────────────────

  // ─── Export / Import ───────────────────────────────────

  describe('importAll', () => {
    it('loads data and clears existing', () => {
      pm.create('/old', 'Old item', '');

      pm.importAll({
        '/new': {
          dirPath: '/new',
          items: [{
            id: 'imported-1',
            dirPath: '/new',
            title: 'Imported',
            description: 'From file',
            status: 'ready',
            createdAt: 1000,
            updatedAt: 1000,
          }],
          dependencies: [],
        },
      });

      expect(pm.getForDirectory('/old')).toHaveLength(0);
      expect(pm.getForDirectory('/new')).toHaveLength(1);
      expect(pm.getItem('imported-1')).not.toBeNull();
    });

    it('recomputes startable status after import', () => {
      pm.importAll({
        '/d': {
          dirPath: '/d',
          items: [
            { id: 'a', dirPath: '/d', title: 'A', description: '', status: 'done', createdAt: 1, updatedAt: 1 },
            { id: 'b', dirPath: '/d', title: 'B', description: '', status: 'planning', createdAt: 2, updatedAt: 2 },
          ],
          dependencies: [{ fromId: 'a', toId: 'b' }],
        },
      });

      // b's only dep (a) is done → b should be recomputed to startable
      expect(pm.getItem('b')!.status).toBe('ready');
    });
  });

  describe('importItem dependencies', () => {
    it('drops dependencies on archived plans so incoming work is not blocked', () => {
      const blocker = pm.create('/d', 'Archived blocker', '');
      expect(pm.delete(blocker.id)).toBe(true);
      const incoming = {
        id: 'imported-unblocked', dirPath: '/d', title: 'Incoming', description: '',
        status: 'planning' as const, createdAt: 1, updatedAt: 1,
      };

      const imported = pm.importItem(incoming, [{ fromId: blocker.id, toId: incoming.id }]);

      expect(imported?.status).toBe('ready');
      expect(pm.exportItem(incoming.id)?.dependencies).toEqual([]);
    });

    it('accepts each edge only once and rejects cycles formed within the import batch', () => {
      const existing = pm.create('/d', 'Existing', '');
      const incoming = {
        id: 'imported-cycle', dirPath: '/d', title: 'Incoming', description: '',
        status: 'planning' as const, createdAt: 1, updatedAt: 1,
      };

      pm.importItem(incoming, [
        { fromId: incoming.id, toId: existing.id },
        { fromId: incoming.id, toId: existing.id },
        { fromId: existing.id, toId: incoming.id },
      ]);

      expect(pm.exportItem(incoming.id)?.dependencies).toEqual([{ fromId: incoming.id, toId: existing.id }]);
    });
  });

  // ─── Edge Cases ────────────────────────────────────────

  // ─── archiveCompletedForDirectory ──────────────────────

  describe('archiveCompletedForDirectory', () => {
    let pm: PlanManager;

    beforeEach(() => {
      pm = new PlanManager();
    });

    it('does not archive done items in other directories', () => {
      const inTarget = pm.create('/proj', 'Target', '');
      pm.applyItem(inTarget.id);
      pm.completeItem(inTarget.id, 'Completed this task successfully');

      const inOther = pm.create('/other', 'Other', '');
      pm.applyItem(inOther.id);
      pm.completeItem(inOther.id, 'Completed this task successfully');

      pm.archiveCompletedForDirectory('/proj');

      expect(pm.getItem(inTarget.id)?.archivedAt).toEqual(expect.any(Number));
      expect(pm.getItem(inOther.id)?.archivedAt).toBeUndefined();
      expect(pm.getItem(inOther.id)!.status).toBe('done');
    });
  });

  describe('deleteForProject', () => {
    it('deletes plans, dependencies, and sequences owned by the project', () => {
      const projectStore = new ProjectStore((cwd, args) => {
        if (args.includes('--show-toplevel')) {
          if (cwd.includes('repo-a')) return 'X:\\coding\\repo-a';
          if (cwd.includes('repo-b')) return 'X:\\coding\\repo-b';
          return cwd;
        }
        if (args.includes('--git-common-dir') && cwd.includes('repo-a')) return 'X:\\coding\\repo-a\\.git';
        if (args.includes('--git-common-dir') && cwd.includes('repo-b')) return 'X:\\coding\\repo-b\\.git';
        return null;
      });
      const withProjects = new PlanManager(projectStore);
      const targetProject = projectStore.resolveForPath('X:\\coding\\repo-a');
      const targetA = withProjects.create('X:\\coding\\repo-a', 'A', '');
      const targetB = withProjects.create('X:\\coding\\repo-a', 'B', '');
      const other = withProjects.create('X:\\coding\\repo-b', 'Other', '');
      const sequence = withProjects.createSequence('X:\\coding\\repo-a', 'Seq');
      withProjects.assignSequence(targetA.id, sequence.id);
      withProjects.addDependency(targetA.id, targetB.id);

      const result = withProjects.deleteForProject(targetProject.id);

      expect(result.plansDeleted).toBe(2);
      expect(result.sequencesDeleted).toBe(1);
      expect(result.planIds).toEqual(expect.arrayContaining([targetA.id, targetB.id]));
      expect(withProjects.getItem(targetA.id)).toBeNull();
      expect(withProjects.getItem(targetB.id)).toBeNull();
      expect(withProjects.getItem(other.id)).not.toBeNull();
      expect(withProjects.getSequencesForDirectory('X:\\coding\\repo-a')).toEqual([]);
      expect(withProjects.exportDirectory('X:\\coding\\repo-b')?.dependencies).toEqual([]);
      expect(persistence.deletePlanFile).toHaveBeenCalledWith(targetA.id, undefined);
      expect(persistence.deletePlanFile).toHaveBeenCalledWith(targetB.id, undefined);
    });
  });

  describe('bulkAssignSequence', () => {

    it('assigns plans from another directory of the same project (worktree regression)', () => {
      const projectStore = new ProjectStore();
      const project = projectStore.resolveForPath('/projects/app');
      projectStore.addDirectory(project.id, '/projects/app-worktree');
      const withProjects = new PlanManager(projectStore);
      const a = withProjects.create('/projects/app', 'A', '');
      const b = withProjects.create('/projects/app-worktree', 'B', '');
      const seq = withProjects.createSequence('/projects/app', 's');

      expect(withProjects.bulkAssignSequence([a.id, b.id], seq.id)).toBe(2);
      expect(withProjects.getItem(b.id)!.sequenceId).toBe(seq.id);
    });

    it('skips plans when assigning to an archived sequence', () => {
      const a = pm.create('/proj', 'A', '');
      const seq = pm.createSequence('/proj', 'Archived sequence');
      expect(pm.deleteSequence(seq.id)).toBe(true);

      expect(pm.bulkAssignSequence([a.id], seq.id)).toBe(0);
      expect(pm.getItem(a.id)!.sequenceId).toBeUndefined();
    });
  });
  // ─── claimed item lookups ───────────────────────────────

  describe('claimed item lookups', () => {
    it('keeps the first claimant as lead and records later claim times without touching updatedAt', () => {
      const item = pm.create('/proj', 'Shared work', '');
      pm.setState(item.id, 'coding');
      const originalUpdatedAt = item.updatedAt;
      const now = vi.spyOn(Date, 'now')
        .mockReturnValueOnce(100)
        .mockReturnValueOnce(200)
        .mockReturnValueOnce(300);

      expect(pm.claimPlan(item.id, 'lead')).toBe(true);
      expect(pm.claimPlan(item.id, 'member')).toBe(true);
      expect(pm.claimPlan(item.id, 'lead')).toBe(true);

      expect(item.sessionId).toBe('lead');
      expect(item.sessionClaims).toEqual([
        { sessionId: 'lead', claimedAt: 300 },
        { sessionId: 'member', claimedAt: 200 },
      ]);
      expect(item.updatedAt).toBe(originalUpdatedAt);
      now.mockRestore();
    });

    it('refreshes a re-claim time without changing seniority or updatedAt', () => {
      const older = pm.create('/proj', 'Earlier plan', '');
      pm.setState(older.id, 'coding');
      older.updatedAt = 100;
      older.sessionId = 'lead';
      older.sessionClaims = [
        { sessionId: 'lead', claimedAt: 10 },
        { sessionId: 'member', claimedAt: 20 },
      ];
      const newer = pm.create('/proj', 'Newer plan', '');
      pm.setState(newer.id, 'coding');
      newer.updatedAt = 200;
      newer.sessionId = 'other';
      newer.sessionClaims = [
        { sessionId: 'other', claimedAt: 30 },
        { sessionId: 'member', claimedAt: 40 },
      ];
      const originalUpdatedAt = older.updatedAt;
      const now = vi.spyOn(Date, 'now').mockReturnValue(300);

      pm.claimPlan(older.id, 'member');

      expect(older.sessionClaims?.map(claim => claim.sessionId)).toEqual(['lead', 'member']);
      expect(older.sessionClaims?.[1].claimedAt).toBe(300);
      expect(older.updatedAt).toBe(originalUpdatedAt);
      expect(pm.claimedPlanFor('member')?.id).toBe(older.id);
      now.mockRestore();
    });

    it('promotes the next member when a session leaves and releases the last member without changing status', () => {
      const item = pm.create('/proj', 'Shared work', '');
      pm.setState(item.id, 'coding');
      item.sessionId = 'lead';
      item.sessionClaims = [
        { sessionId: 'lead', claimedAt: 10 },
        { sessionId: 'member', claimedAt: 20 },
      ];
      const originalUpdatedAt = item.updatedAt;

      expect(pm.releaseClaim(item.id, 'lead')).toBe(true);
      expect(item.sessionId).toBe('member');
      expect(item.sessionClaims).toEqual([{ sessionId: 'member', claimedAt: 20 }]);
      expect(item.status).toBe('coding');
      expect(item.updatedAt).toBe(originalUpdatedAt);

      expect(pm.releaseClaim(item.id, 'member')).toBe(true);
      expect(item.sessionId).toBeUndefined();
      expect(item.sessionClaims).toBeUndefined();
      expect(item.status).toBe('coding');
      expect(item.updatedAt).toBe(originalUpdatedAt);
    });

    it('replaces a transferred member in place and restores its exact place with later members intact', () => {
      const item = pm.create('/proj', 'Shared work', '');
      item.sessionId = 'lead';
      item.sessionClaims = [
        { sessionId: 'lead', claimedAt: 10 },
        { sessionId: 'source', claimedAt: 20 },
        { sessionId: 'other', claimedAt: 30 },
      ];

      const transfer = pm.replaceClaim(item.id, 'source', 'successor');
      expect(item.sessionId).toBe('lead');
      expect(item.sessionClaims?.map(claim => claim.sessionId)).toEqual(['lead', 'successor', 'other']);
      pm.claimPlan(item.id, 'joined-during-handoff');
      expect(pm.restoreClaimTransfer(item.id, 'source', 'successor', transfer!)).toBe(true);

      expect(item.sessionClaims?.map(claim => claim.sessionId)).toEqual([
        'lead', 'source', 'other', 'joined-during-handoff',
      ]);
    });

    it('drops dead members before admitting a new claimant', () => {
      const item = pm.create('/proj', 'Shared work', '');
      item.sessionId = 'missing-lead';
      item.sessionClaims = [
        { sessionId: 'missing-lead', claimedAt: 10 },
        { sessionId: 'live-member', claimedAt: 20 },
      ];

      expect(pm.pruneClaimsForPlan(item.id, new Set(['live-member']))).toBe(1);
      expect(item.sessionId).toBe('live-member');
      expect(item.sessionClaims).toEqual([{ sessionId: 'live-member', claimedAt: 20 }]);
    });

    it('prunes dead members across unfinished plans but preserves done records', () => {
      const open = pm.create('/proj', 'Open shared work', '');
      pm.setState(open.id, 'coding');
      pm.claimPlan(open.id, 'missing');
      pm.claimPlan(open.id, 'live');
      const openUpdatedAt = open.updatedAt;

      const done = pm.create('/proj', 'Done legacy work', '');
      pm.setState(done.id, 'coding');
      pm.claimPlan(done.id, 'legacy-done-owner');
      expect(pm.completeItem(done.id, 'Finished legacy plan')).not.toBeNull();
      done.sessionId = 'legacy-done-owner';
      done.sessionClaims = [{ sessionId: 'legacy-done-owner', claimedAt: 1 }];

      const archived = pm.create('/proj', 'Archived legacy work', '');
      pm.setState(archived.id, 'coding');
      pm.claimPlan(archived.id, 'legacy-archived-owner');
      expect(pm.archivePlan(archived.id)).toBe(true);
      archived.sessionId = 'legacy-archived-owner';
      archived.sessionClaims = [{ sessionId: 'legacy-archived-owner', claimedAt: 1 }];

      expect(pm.pruneClaimsForMissingSessions(new Set(['live']))).toBe(2);

      expect(open.sessionClaims?.map(claim => claim.sessionId)).toEqual(['live']);
      expect(open.updatedAt).toBe(openUpdatedAt);
      expect(done.sessionId).toBe('legacy-done-owner');
      expect(archived.sessionId).toBeUndefined();
    });

    it.each(['done', 'archived'] as const)('does not restore a transferred claim after the plan is %s', terminal => {
      const item = pm.create('/proj', 'Transferred work', '');
      item.sessionId = 'source';
      item.sessionClaims = [{ sessionId: 'source', claimedAt: 10 }];

      const transfer = pm.replaceClaim(item.id, 'source', 'target');
      expect(transfer).not.toBeNull();
      if (terminal === 'done') {
        pm.setState(item.id, 'coding');
        expect(pm.completeItem(item.id, 'Work finished')).not.toBeNull();
      } else {
        expect(pm.archivePlan(item.id)).toBe(true);
      }

      expect(pm.restoreClaimTransfer(item.id, 'source', 'target', transfer!)).toBe(false);
      expect(pm.getItem(item.id)?.sessionClaims).toBeUndefined();
      expect(pm.getItem(item.id)?.sessionId).toBeUndefined();
    });

    it('normalizes old and inconsistent saved claims around the legacy lead field', () => {
      const item = {
        id: 'legacy-plan', dirPath: '/proj', title: 'Legacy', description: '', status: 'coding',
        createdAt: 1, updatedAt: 55, sessionId: 'legacy-lead',
        sessionClaims: [{ sessionId: 'member', claimedAt: 9 }],
      } as any;
      (persistence.listPlanFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(['legacy.json']);
      (persistence.loadPlanFile as unknown as ReturnType<typeof vi.fn>).mockReturnValue(item);
      pm = new PlanManager();

      expect(pm.getItem(item.id)?.sessionClaims).toEqual([
        { sessionId: 'legacy-lead', claimedAt: 55 },
        { sessionId: 'member', claimedAt: 9 },
      ]);
      expect(pm.getItem(item.id)?.sessionId).toBe('legacy-lead');
    });

    it('claimedItemFor ignores done and blocked claims — neither is resumable work', () => {
      const done = pm.create('/proj', 'Finished', '');
      pm.setState(done.id, 'ready');
      pm.setState(done.id, 'coding');
      pm.completeItem(done.id, 'a completed piece of work');
      pm.claimPlan(done.id, 'sess-1');

      const blocked = pm.create('/proj', 'Walled off', '');
      pm.setState(blocked.id, 'ready');
      pm.setState(blocked.id, 'blocked', 'waiting on upstream API');
      pm.claimPlan(blocked.id, 'sess-1');

      expect(pm.claimedItemFor('sess-1')).toBeNull();
    });

    it('clears every membership when completing while preserving the done state', () => {
      const item = pm.create('/proj', 'Shared work', '');
      pm.setState(item.id, 'coding');
      item.sessionId = 'lead';
      item.sessionClaims = [
        { sessionId: 'lead', claimedAt: 10 },
        { sessionId: 'member', claimedAt: 20 },
      ];

      const completed = pm.completeItem(item.id, 'All shared work is complete');

      expect(completed?.status).toBe('done');
      expect(completed?.sessionId).toBeUndefined();
      expect(completed?.sessionClaims).toBeUndefined();
    });
  });
});
