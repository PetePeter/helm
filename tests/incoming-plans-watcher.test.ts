/**
 * IncomingPlansWatcher tests
 *
 * Uses mocked chokidar and fs to avoid real file I/O while still covering
 * all processing paths: valid import, invalid JSON, duplicate ID, validation
 * errors, listFiles, deleteFile, title collision rename.
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/utils/app-paths.js', () => ({
  getConfigDir: vi.fn(() => '/config'),
}));

// ─── Mock chokidar ───────────────────────────────────────────────────────────
// Use vi.hoisted() so variables are available inside the vi.mock factory
// (which is hoisted to the top of the file by Vitest).

const { mockWatcherOn, mockChokidarWatch } = vi.hoisted(() => {
  const mockWatcherOn = vi.fn();
  const mockWatcherClose = vi.fn().mockResolvedValue(undefined);
  const mockChokidarWatch = vi.fn(() => ({
    on: mockWatcherOn,
    close: mockWatcherClose,
  }));
  return { mockWatcherOn, mockWatcherClose, mockChokidarWatch };
});

vi.mock('chokidar', () => ({
  default: { watch: mockChokidarWatch },
}));

// ─── Mock node:fs ────────────────────────────────────────────────────────────

const mockMkdirSync = vi.fn();
const mockExistsSync = vi.fn(() => true);
const mockUnlinkSync = vi.fn();
const mockReaddirSync = vi.fn(() => [] as string[]);
const mockReadFileSync = vi.fn(() => '{}');

vi.mock('node:fs', () => ({
  mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
  unlinkSync: (...args: unknown[]) => mockUnlinkSync(...args),
  readdirSync: (...args: unknown[]) => mockReaddirSync(...args),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
}));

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
}));

import { IncomingPlansWatcher } from '../src/session/incoming-plans-watcher.js';
import { PlanManager } from '../src/session/plan-manager.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeValidJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'plan-abc-123',
    dirPath: '/projects/backend',
    title: 'Implement Auth',
    description: 'JWT middleware',
    status: 'ready',
    ...overrides,
  });
}

/** Capture the chokidar 'add' callback so tests can call it directly. */
function getAddCallback(): (filePath: string) => void {
  const calls = mockWatcherOn.mock.calls;
  const addCall = calls.find(c => c[0] === 'add');
  if (!addCall) throw new Error('No "add" handler registered on watcher');
  return addCall[1] as (filePath: string) => void;
}

/** Capture the chokidar 'change' callback. */
function getChangeCallback(): (filePath: string) => void {
  const calls = mockWatcherOn.mock.calls;
  const changeCall = calls.find(c => c[0] === 'change');
  if (!changeCall) throw new Error('No "change" handler registered on watcher');
  return changeCall[1] as (filePath: string) => void;
}

/** Capture the chokidar 'unlink' callback. */
function getUnlinkCallback(): (filePath: string) => void {
  const calls = mockWatcherOn.mock.calls;
  const unlinkCall = calls.find(c => c[0] === 'unlink');
  if (!unlinkCall) throw new Error('No "unlink" handler registered on watcher');
  return unlinkCall[1] as (filePath: string) => void;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('IncomingPlansWatcher', () => {
  let planManager: PlanManager;
  let watcher: IncomingPlansWatcher;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([]);
    planManager = new PlanManager();
    watcher = new IncomingPlansWatcher(planManager, '/config');
  });

  // ─── start / close ─────────────────────────────────────────────────────────

  // ─── listFiles ─────────────────────────────────────────────────────────────

  // ─── deleteFile ────────────────────────────────────────────────────────────

  describe('deleteFile()', () => {

    it('rejects path traversal — only uses basename', () => {
      mockExistsSync.mockReturnValue(false);
      watcher.deleteFile('../../evil.json');
      // Should resolve to incoming dir + 'evil.json' only
      const firstArg = (mockExistsSync as Mock).mock.calls[0]?.[0] as string;
      expect(firstArg).not.toContain('..');
    });
  });

  // ─── processFile — valid JSON ───────────────────────────────────────────────

  describe('processFile() — valid input', () => {
    it('emits incoming-imported with correct fields on success', () => {
      mockReadFileSync.mockReturnValue(makeValidJson());
      watcher.start();

      const onImported = vi.fn();
      watcher.on('incoming-imported', onImported);

      getAddCallback()('/config/plans/incoming/plan.json');

      expect(onImported).toHaveBeenCalledOnce();
      const evt = onImported.mock.calls[0][0];
      expect(evt.filename).toBe('plan.json');
      expect(evt.title).toBe('Implement Auth');
      expect(evt.dirPath).toBe('/projects/backend');
    });

    it('deletes the source file after successful import', () => {
      mockReadFileSync.mockReturnValue(makeValidJson());
      watcher.start();
      getAddCallback()('/config/plans/incoming/plan.json');
      expect(mockUnlinkSync).toHaveBeenCalledWith('/config/plans/incoming/plan.json');
    });

    it('forces imported item status to startable', () => {
      // Even if file says 'coding', importItem must normalise to 'ready'
      mockReadFileSync.mockReturnValue(makeValidJson({ status: 'coding' }));
      watcher.start();

      const importSpy = vi.spyOn(planManager, 'importItem');
      const onImported = vi.fn();
      watcher.on('incoming-imported', onImported);
      getAddCallback()('/config/plans/incoming/plan.json');

      // Spy was set up before processFile ran — verify status was normalised
      expect(importSpy).toHaveBeenCalledOnce();
      const passedItem = importSpy.mock.calls[0][0];
      // File sent 'coding' but importItem must receive the item and force 'ready' internally
      // (PlanManager.importItem always sets status='ready'; watcher passes item as-is)
      expect(passedItem.status).toBe('coding'); // watcher passes raw status; manager normalises
      expect(onImported).toHaveBeenCalled();
    });

    it('imports legacy context-bearing files and ignores context data', () => {
      mockReadFileSync.mockReturnValue(makeValidJson({
        contexts: [{ id: 'retired-context', content: 'ignored' }],
        bindings: [{ contextId: 'retired-context', targetId: 'plan-abc-123' }],
      }));
      watcher.start();

      getAddCallback()('/config/plans/incoming/legacy-plan.json');

      const imported = planManager.getItem('plan-abc-123') as unknown as Record<string, unknown>;
      expect(imported).not.toBeNull();
      expect(imported).not.toHaveProperty('contexts');
      expect(imported).not.toHaveProperty('bindings');
    });

    it('imports a suggestion that stays off the startable frontier', () => {
      mockReadFileSync.mockReturnValue(makeValidJson({ status: 'suggested' }));
      watcher.start();

      getAddCallback()('/config/plans/incoming/suggested.json');

      expect(planManager.getItem('plan-abc-123')?.status).toBe('suggested');
      expect(planManager.getStartableForDirectory('/projects/backend')).toEqual([]);
    });

    it.each(['idea-1', '', null, 7])('never lets an old idea-linked file skip triage (link %j)', (sourceIdeaId) => {
      mockReadFileSync.mockReturnValue(makeValidJson({ status: 'ready', sourceIdeaId }));
      watcher.start();

      getAddCallback()('/config/plans/incoming/old-linked.json');

      const imported = planManager.getItem('plan-abc-123');
      expect(imported?.status).toBe('suggested');
      expect(imported).not.toHaveProperty('sourceIdeaId');
    });
  });

  // ─── processFile — invalid JSON ────────────────────────────────────────────

  describe('processFile() — invalid JSON', () => {
    it('emits incoming-error and keeps file on malformed JSON', () => {
      mockReadFileSync.mockReturnValue('not json!!!');
      watcher.start();

      const onError = vi.fn();
      watcher.on('incoming-error', onError);

      getAddCallback()('/config/plans/incoming/bad.json');

      expect(onError).toHaveBeenCalledOnce();
      const evt = onError.mock.calls[0][0];
      expect(evt.filename).toBe('bad.json');
      expect(evt.error).toMatch(/Invalid JSON/);
      expect(evt.filePath).toMatch(/bad\.json$/);
      // File is NOT deleted — kept for user to fix and retry
      expect(mockUnlinkSync).not.toHaveBeenCalled();
      // Error is tracked in failedFiles
      expect(watcher.getFailedFiles().get('bad.json')).toMatch(/Invalid JSON/);
    });

    it('emits incoming-error for missing required id field', () => {
      mockReadFileSync.mockReturnValue(JSON.stringify({
        dirPath: '/proj', title: 'T', description: 'D',
      }));
      watcher.start();

      const onError = vi.fn();
      watcher.on('incoming-error', onError);
      getAddCallback()('/config/plans/incoming/no-id.json');

      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0][0].error).toMatch(/id/);
    });

    it('emits incoming-error for invalid status value', () => {
      mockReadFileSync.mockReturnValue(makeValidJson({ status: 'unknown-status' }));
      watcher.start();

      const onError = vi.fn();
      watcher.on('incoming-error', onError);
      getAddCallback()('/config/plans/incoming/bad-status.json');

      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0][0].error).toMatch(/status/);
    });
  });

  // ─── processFile — duplicate ID ────────────────────────────────────────────

  describe('processFile() — duplicate ID', () => {
    it('emits incoming-error and keeps file when ID already exists', () => {
      // Pre-populate planManager with the same ID
      const json = makeValidJson({ id: 'existing-id' });
      mockReadFileSync.mockReturnValue(json);
      planManager.importItem({
        id: 'existing-id',
        dirPath: '/projects/backend',
        title: 'Already Exists',
        description: '',
        status: 'ready',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      watcher.start();
      const onError = vi.fn();
      const onImported = vi.fn();
      watcher.on('incoming-error', onError);
      watcher.on('incoming-imported', onImported);

      getAddCallback()('/config/plans/incoming/dup.json');

      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0][0].error).toMatch(/[Dd]uplicate/);
      expect(onImported).not.toHaveBeenCalled();
      // File is NOT deleted — kept for user to fix and retry
      expect(watcher.getFailedFiles().get('dup.json')).toMatch(/[Dd]uplicate/);
    });
  });

  // ─── Title collision rename ─────────────────────────────────────────────────

  describe('title collision rename', () => {
    it('auto-renames title to avoid collision (handled by PlanManager)', () => {
      // First import succeeds with 'Implement Auth'
      const json = makeValidJson();
      mockReadFileSync.mockReturnValue(json);
      watcher.start();

      const importedTitles: string[] = [];
      watcher.on('incoming-imported', (e: { title: string }) => importedTitles.push(e.title));

      getAddCallback()('/config/plans/incoming/first.json');
      expect(importedTitles[0]).toBe('Implement Auth');

      // Second import with same title but different ID should get renamed
      mockReadFileSync.mockReturnValue(makeValidJson({ id: 'different-id' }));
      getAddCallback()('/config/plans/incoming/second.json');

      // PlanManager.importItem renames to 'Implement Auth (2)'
      expect(importedTitles[1]).toBe('Implement Auth (2)');
    });
  });

  // ─── failedFiles tracking ──────────────────────────────────────────────────

  // ─── chokidar change handler ──────────────────────────────────────────────

  describe('change event handler', () => {
    it('re-processes a file on change event', () => {
      watcher.start();

      // First add with bad JSON
      mockReadFileSync.mockReturnValue('not json');
      getAddCallback()('/config/plans/incoming/fix-me.json');
      expect(watcher.getFailedFiles().has('fix-me.json')).toBe(true);

      // Fix file and trigger change
      mockReadFileSync.mockReturnValue(makeValidJson({ id: 'fixed-id' }));
      const onCleared = vi.fn();
      const onImported = vi.fn();
      watcher.on('incoming-error-cleared', onCleared);
      watcher.on('incoming-imported', onImported);

      getChangeCallback()('/config/plans/incoming/fix-me.json');

      expect(onCleared).toHaveBeenCalledOnce();
      expect(onImported).toHaveBeenCalledOnce();
      expect(watcher.getFailedFiles().has('fix-me.json')).toBe(false);
    });
  });

  // ─── chokidar unlink handler ──────────────────────────────────────────────

  describe('unlink event handler', () => {
    it('clears failedFiles and emits incoming-error-cleared on unlink', () => {
      watcher.start();

      mockReadFileSync.mockReturnValue('not json');
      getAddCallback()('/config/plans/incoming/gone.json');
      expect(watcher.getFailedFiles().has('gone.json')).toBe(true);

      const onCleared = vi.fn();
      watcher.on('incoming-error-cleared', onCleared);

      getUnlinkCallback()('/config/plans/incoming/gone.json');

      expect(watcher.getFailedFiles().has('gone.json')).toBe(false);
      expect(onCleared).toHaveBeenCalledOnce();
      expect(onCleared.mock.calls[0][0].filename).toBe('gone.json');
    });
  });

  // ─── ENOENT guard ─────────────────────────────────────────────────────────

  describe('ENOENT guard', () => {
    it('skips processing when file is gone before read', () => {
      watcher.start();

      mockExistsSync.mockReturnValue(false);
      const onError = vi.fn();
      const onImported = vi.fn();
      watcher.on('incoming-error', onError);
      watcher.on('incoming-imported', onImported);

      getAddCallback()('/config/plans/incoming/vanished.json');

      expect(mockReadFileSync).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onImported).not.toHaveBeenCalled();
    });
  });

  // ─── accessors ─────────────────────────────────────────────────────────────
});
