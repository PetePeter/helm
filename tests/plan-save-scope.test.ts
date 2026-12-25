import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanManager } from '../src/session/plan-manager.js';
import { encodeFilename } from '../src/session/plan-persistence.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { logger } from '../src/utils/logger.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** P-3280: a change to one plan writes that plan (and real follow-up changes), never the whole project. */
const dirPath = '/p3280';
const LONG_AGO = new Date('2001-01-01T00:00:00Z');
const NOTES = 'finished the work';

let root: string;
let paths: ReturnType<typeof getProfilePersistencePaths>;
let pm: PlanManager;

const load = () => new PlanManager(undefined, paths);
const add = (title: string) => pm.create(dirPath, title, '');
const fileOf = (id: string) => join(paths.plansDir, encodeFilename(dirPath, id));

/** Ids of the plan files written while `change` ran. */
function writtenBy(change: () => unknown): string[] {
  const files = () => readdirSync(paths.plansDir).filter(name => name.endsWith('.json'));
  for (const name of files()) utimesSync(join(paths.plansDir, name), LONG_AGO, LONG_AGO);
  change();
  return files()
    .filter(name => statSync(join(paths.plansDir, name)).mtimeMs !== LONG_AGO.getTime())
    .map(name => name.slice(name.lastIndexOf('@') + 1, -'.json'.length))
    .sort();
}

const ids = (...plans: { id: string }[]) => plans.map(plan => plan.id).sort();

/** Everything a restart must bring back, archived plans included, in a stable order. */
function contents(manager: PlanManager) {
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  const live = manager.exportDirectory(dirPath)!;
  return plain({
    live: [...live.items].sort(byId),
    archived: manager.getArchivedForDirectory(dirPath).plans.sort(byId),
    dependencies: live.dependencies,
    sequences: live.sequences,
  });
}

/** Make the next writes of this plan really fail, until the returned function runs. */
function blockWrites(id: string): () => void {
  rmSync(fileOf(id));
  mkdirSync(fileOf(id));
  return () => rmSync(fileOf(id), { recursive: true });
}

beforeEach(() => {
  vi.mocked(logger.warn).mockClear();
  root = mkdtempSync(join(tmpdir(), 'p3280-'));
  paths = getProfilePersistencePaths(root);
  mkdirSync(paths.plansDir, { recursive: true });
  pm = load();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('which plan files a change writes', () => {
  it('writes only the changed plan and the follow-ups whose status flips', () => {
    const first = add('first');
    const next = add('next');
    for (let i = 0; i < 10; i++) add(`bystander ${i}`);

    expect(writtenBy(() => pm.addDependency(first.id, next.id))).toEqual(ids(next));
    expect(writtenBy(() => pm.removeDependency(first.id, next.id))).toEqual(ids(next));
    pm.addDependency(first.id, next.id);
    pm.setState(first.id, 'coding');
    expect(writtenBy(() => pm.completeItem(first.id, NOTES))).toEqual(ids(first, next));
    expect(writtenBy(() => pm.reopenItem(first.id))).toEqual(ids(first, next));
    expect(writtenBy(() => pm.delete(first.id))).toEqual(ids(first, next));
    expect(writtenBy(() => pm.delete(next.id))).toEqual(ids(next));
    expect(contents(load())).toEqual(contents(pm));
  });

  it('writes only the plan for suggestions, rollback and clearing done plans', () => {
    const doomed = add('doomed');
    const done = add('done');
    add('bystander');
    const accepted = pm.createSuggested(dirPath, 'accepted', '');
    const rejected = pm.createSuggested(dirPath, 'rejected', '');
    pm.setState(done.id, 'coding');
    pm.completeItem(done.id, NOTES);

    expect(writtenBy(() => pm.acceptSuggested(accepted.id))).toEqual(ids(accepted));
    expect(writtenBy(() => pm.rejectSuggested(rejected.id, 'no'))).toEqual(ids(rejected));
    expect(writtenBy(() => pm.hardDeleteForRollback(doomed.id))).toEqual([]);
    expect(writtenBy(() => pm.archiveCompletedForDirectory(dirPath))).toEqual(ids(done));
    expect(contents(load())).toEqual(contents(pm));
  });

  it('saves an existing plan that an import holds back', () => {
    const existing = add('existing');
    const incoming = { ...add('template'), id: 'incoming', humanId: undefined, title: 'incoming' };

    expect(writtenBy(() => pm.importItem(incoming, [{ fromId: 'incoming', toId: existing.id }])))
      .toEqual([existing.id, 'incoming'].sort());
    expect(contents(load())).toEqual(contents(pm));
  });
});

describe('failed writes', () => {
  it('retries a failed write of any kind at the next graph change', () => {
    const plan = add('plan');
    const other = add('other');
    const unblock = blockWrites(plan.id);
    pm.update(plan.id, { title: 'renamed' });
    pm.claimPlan(plan.id, 'session-1');
    unblock();
    expect(load().getItem(plan.id)).toBeNull();

    pm.delete(other.id);

    expect(load().getItem(plan.id)).toMatchObject({ title: 'renamed', sessionId: 'session-1' });
  });

  it('never brings back a plan that was deleted for good', () => {
    const plan = add('plan');
    const other = add('other');
    const unblock = blockWrites(plan.id);
    pm.update(plan.id, { title: 'renamed' });
    pm.hardDeleteForRollback(plan.id);
    unblock();

    pm.delete(other.id);

    expect(load().getItem(plan.id)).toBeNull();
  });
});

describe('killed between the plan files and the dependency file', () => {
  it('finishes the archive on load, keeps every plan, and repairs only once', () => {
    const [before, middleA, middleB, after] = ['before', 'middle a', 'middle b', 'after'].map(add);
    pm.addDependency(before.id, middleA.id);
    pm.addDependency(middleA.id, middleB.id);
    pm.addDependency(middleB.id, after.id);
    const oldLinks = join(root, 'old-links');
    copyFileSync(paths.planDependenciesFile, oldLinks);
    pm.delete(middleA.id);
    pm.delete(middleB.id);
    const expected = contents(pm);
    copyFileSync(oldLinks, paths.planDependenciesFile);

    const restarted = load();

    expect(contents(restarted)).toEqual(expected);
    expect(contents(restarted).dependencies).toEqual([{ fromId: before.id, toId: after.id }]);
    expect(vi.mocked(logger.warn).mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining(middleA.id), expect.stringContaining(middleB.id),
    ]);

    vi.mocked(logger.warn).mockClear();
    const depsWrittenAt = statSync(paths.planDependenciesFile).mtimeMs;
    expect(writtenBy(() => expect(contents(load())).toEqual(expected))).toEqual([]);
    expect(statSync(paths.planDependenciesFile).mtimeMs).toBe(depsWrittenAt);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
