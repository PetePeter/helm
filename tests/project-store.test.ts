import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ProjectStore } from '../src/session/project-store.js';
import { normalizeProjectPath } from '../src/session/project-identity.js';

// Case-folding of paths only happens on win32 (see normalizeProjectPath) — tests
// asserting case-insensitive behavior are gated to Windows, with case-preserving
// counterparts below them. Storage-logic assertions compare against
// normalizeProjectPath(input) so they hold on every platform.
const isWin = process.platform === 'win32';
const norm = normalizeProjectPath;

describe('ProjectStore', () => {
  let tmpDir: string;
  let projectsFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-project-store-'));
    projectsFile = path.join(tmpDir, 'projects.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drops retired Mess settings and preserves unrelated unknown fields on save', () => {
    fs.writeFileSync(projectsFile, JSON.stringify({
      projects: [{
        id: 'legacy-project',
        name: 'legacy',
        canonicalPath: norm('X:\\coding\\legacy'),
        createdAt: 1,
        updatedAt: 2,
        messRetentionDays: 7,
        messPokeCooldownMinutes: 5,
        futureProjectField: { retained: true },
      }],
    }));

    const store = new ProjectStore(projectsFile);
    store.save();
    const saved = JSON.parse(fs.readFileSync(projectsFile, 'utf8')) as { projects: Array<Record<string, unknown>> };

    expect(store.list().map(project => project.id)).toEqual(['legacy-project']);
    expect(store.getById('legacy-project')).not.toHaveProperty('messRetentionDays');
    expect(store.getById('legacy-project')).not.toHaveProperty('messPokeCooldownMinutes');
    expect(saved.projects[0]).not.toHaveProperty('messRetentionDays');
    expect(saved.projects[0]).not.toHaveProperty('messPokeCooldownMinutes');
    expect(saved.projects[0].futureProjectField).toEqual({ retained: true });
    expect(store.resolveForPath('X:\\coding\\legacy').id).toBe('legacy-project');
  });

  it.runIf(isWin)('normalizes path on lookup so case-variant paths resolve to the same project on Windows', () => {
    const store = new ProjectStore(projectsFile);
    const lower = store.resolveForPath('x:\\coding\\repo');
    const upper = store.resolveForPath('X:\\Coding\\Repo');
    expect(lower).toBe(upper);
    expect(store.list()).toHaveLength(1);
  });

  describe('resolveForPath with alternate paths', () => {
    it('returns the existing project when the path is a registered alternate (no phantom project)', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.addDirectory(record.id, 'X:\\coding\\folder-b');
      const resolved = store.resolveForPath('X:\\coding\\folder-b');
      expect(resolved.id).toBe(record.id);
    });

    it.runIf(isWin)('resolves a case-variant alternate path to the same project on Windows', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.addDirectory(record.id, 'X:\\coding\\folder-b');
      const resolved = store.resolveForPath('X:\\Coding\\Folder-B\\');
      expect(resolved.id).toBe(record.id);
      expect(store.list()).toHaveLength(1);
    });

    it('still creates a new standalone project for a genuinely unregistered path', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.addDirectory(record.id, 'X:\\coding\\folder-b');
      const other = store.resolveForPath('X:\\coding\\unrelated');
      expect(other.id).not.toBe(record.id);
      expect(store.list()).toHaveLength(2);
    });
  });

  describe('setMainDirectory', () => {

    it('old canonical becomes an alternate after swap', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.addDirectory(record.id, 'X:\\coding\\worktree-b');
      store.setMainDirectory(record.id, 'X:\\coding\\worktree-b');
      expect(record.alternatePaths).toContain(norm('X:\\coding\\repo'));
    });
  });

  describe('delete', () => {

    it('clears cache so re-resolving the path creates a new project', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.delete(record.id);
      const newRecord = store.resolveForPath('X:\\coding\\repo');
      expect(newRecord.id).not.toBe(record.id);
    });
  });

  describe('createProject', () => {

    it('throws when the path is already an alternate path of another project', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.addDirectory(record.id, 'X:\\coding\\worktree-b');
      expect(() => store.createProject('X:\\coding\\worktree-b')).toThrow(/already registered/i);
    });
  });

  describe('save / isDirty', () => {

    it('persists alternatePaths through save and reload', () => {
      const store = new ProjectStore(projectsFile);
      const record = store.resolveForPath('X:\\coding\\repo');
      store.addDirectory(record.id, 'X:\\coding\\worktree-b');
      store.save();

      const store2 = new ProjectStore(projectsFile);
      expect(store2.getById(record.id)?.alternatePaths).toContain(norm('X:\\coding\\worktree-b'));
    });
  });
});
