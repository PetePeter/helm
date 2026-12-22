import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanManager } from '../src/session/plan-manager.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { clearCompletedPlans, clearEmptySequences } from '../src/session/plan-cleanup.js';
import { buildArchiveList, filterArchive, type ArchiveRow } from '../src/session/archive-list.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** P-2601: the Archive view lists what the Clear actions archived, per project, searchable. */
const projects: Record<string, string> = { '/arch-a': 'project-a', '/arch-b': 'project-b' };
const projectStore = {
  resolveForPath: (p: string) => ({ id: projects[p] }),
  findByPath: (p: string) => (projects[p] ? { id: projects[p] } : null),
  getById: (id: string) => ({ canonicalPath: Object.keys(projects).find((k) => projects[k] === id) }),
  save: () => {},
} as any;

function setup() {
  const paths = getProfilePersistencePaths(mkdtempSync(join(tmpdir(), 'p2601-')));
  mkdirSync(paths.plansDir, { recursive: true });
  const planManager = new PlanManager(projectStore, paths);
  return planManager;
}

function archiveOf(planManager: PlanManager, dirPath: string): ArchiveRow[] {
  const { plans, sequences } = planManager.getArchivedForDirectory(dirPath);
  return buildArchiveList(plans, sequences);
}

describe('archive listing (P-2601)', () => {
  it('lists archived plans and sequences with bodies, never live items or other directories', () => {
    const planManager = setup();
    for (const dir of ['/arch-a', '/arch-b']) {
      const done = planManager.create(dir, `Done ${dir}`, 'the plan body');
      planManager.setState(done.id, 'coding');
      planManager.completeItem(done.id, 'finished the work');
      planManager.createSequence(dir, `Lane ${dir}`, 'the mission');
      clearCompletedPlans(planManager, dir);
      clearEmptySequences(planManager, dir);
    }
    planManager.create('/arch-a', 'Still live', '');

    const rows = archiveOf(planManager, '/arch-a');

    expect(rows.map((r) => [r.kind, r.title, r.body]).sort()).toEqual([
      ['plan', 'Done /arch-a', 'the plan body'],
      ['sequence', 'Lane /arch-a', 'the mission'],
    ]);
    expect(rows.every((r) => r.archivedAt > 0)).toBe(true);
    expect(rows.find((r) => r.kind === 'plan')?.humanId).toMatch(/^P-\d+$/);
  });

  it('is empty when nothing is archived', () => {
    const planManager = setup();
    planManager.create('/arch-a', 'Live', '');
    expect(archiveOf(planManager, '/arch-a')).toEqual([]);
  });

  it('sorts newest archive first', () => {
    const rows = buildArchiveList(
      [{ id: 'p1', title: 'Old', description: '', archivedAt: 100 } as any, { id: 'p2', title: 'Live', description: '' } as any],
      [{ id: 's1', title: 'New', missionStatement: '', archivedAt: 300 } as any],
    );
    expect(rows.map((r) => r.id)).toEqual(['s1', 'p1']);
  });

  it('carries rejection marker and reason only for rejected archived plans', () => {
    const rows = buildArchiveList([
      {
        id: 'rejected-with-reason', title: 'Rejected with reason', description: '', archivedAt: 300,
        rejectedAt: 250, rejectionReason: 'Needs another review',
      } as any,
      {
        id: 'rejected-without-reason', title: 'Rejected without reason', description: '', archivedAt: 200,
        rejectedAt: 190,
      } as any,
      {
        id: 'ordinary-archive', title: 'Ordinary archive', description: '', archivedAt: 100,
        rejectionReason: 'not a rejection',
      } as any,
    ], []);
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get('rejected-with-reason')).toMatchObject({
      rejectedAt: 250,
      rejectionReason: 'Needs another review',
    });
    expect(byId.get('rejected-without-reason')).toMatchObject({ rejectedAt: 190 });
    expect(byId.get('rejected-without-reason')).not.toHaveProperty('rejectionReason');
    expect(byId.get('ordinary-archive')).not.toHaveProperty('rejectedAt');
    expect(byId.get('ordinary-archive')).not.toHaveProperty('rejectionReason');
  });
});

describe('filterArchive', () => {
  const rows: ArchiveRow[] = [
    { kind: 'plan', id: '1', humanId: 'P-2600', title: 'Archive actions', body: '', archivedAt: 3 },
    { kind: 'plan', id: '2', humanId: 'P-26', title: 'Small one', body: '', archivedAt: 2 },
  ];
  const ids = (q: string) => filterArchive(rows, q).map((r) => r.id);

  it('matches a P-number exactly in any spelling, not by prefix', () => {
    expect(ids('P-26')).toEqual(['2']);
    expect(ids('p26')).toEqual(['2']);
    expect(ids('26')).toEqual(['2']);
  });

  it('a P-number also finds titles that mention it', () => {
    expect(ids('P-2600')).toEqual(['1']);
  });

  it('matches titles case-insensitively; blank query keeps everything', () => {
    expect(ids('archive')).toEqual(['1']);
    expect(ids('  ')).toEqual(['1', '2']);
  });
});
