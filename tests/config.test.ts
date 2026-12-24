/**
 * Config loader unit tests — dedicated store system
 *
 * Tests cover: loading from cli-types.yaml / bindings.yaml / input-config.yaml,
 * existing getters, setBinding, CLI type CRUD, working directory CRUD, and sequences.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { ConfigLoader, DEFAULT_BINDING_PROFILE_ID } from '../src/config/loader.js';
import { cloneDefaultComfyUiConfigForKind } from '../src/session/comfyui/comfyui-config.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { createDefaultLayout } from '../renderer/dock-layout';

// ---------------------------------------------------------------------------
// File-system helpers: use a real temp dir with real YAML files
// ---------------------------------------------------------------------------

const TEST_DIR = path.join(os.tmpdir(), '.test-config-' + Date.now());

function writeYaml(relativePath: string, data: unknown): void {
  const fullPath = path.join(TEST_DIR, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, YAML.stringify(data), 'utf8');
}

function readYaml<T>(relativePath: string): T {
  const fullPath = path.join(TEST_DIR, relativePath);
  return YAML.parse(fs.readFileSync(fullPath, 'utf8')) as T;
}

/**
 * CLI types are keyed by UUID on disk since the id migration — re-index the raw
 * YAML by the slugified displayName so on-disk assertions stay readable.
 */
function readCliTypesBySlug(): Record<string, any> {
  const raw = readYaml<Record<string, any>>('cli-types.yaml');
  return Object.fromEntries(Object.values(raw).map((e: any) => [slugFor(e.id, e.displayName), e]));
}

/**
 * Tests address CLI types by the slug of their label ('claude-code'); real
 * references are UUIDs, so translate. Reset per test in beforeEach. An unknown slug passes through so
 * not-found paths still see the string the test wrote.
 */
const cliRefCache = new Map<string, string>();
function cliRef(loader: any, slug: string): string {
  // Cached so a slug keeps naming the same type after a test renames it.
  const cached = cliRefCache.get(slug);
  if (cached && loader.getCliTypes().includes(cached)) return cached;
  const id = loader.getCliTypes().find((k: string) => slugify(loader.getCliTypeEntry(k)?.displayName ?? '') === slug);
  if (!id) return slug;
  cliRefCache.set(slug, id);
  return id;
}

/** Inverse of cliRef: the slug a test knows this type by, surviving renames. */
function slugFor(id: string, displayName: string | undefined): string {
  for (const [slug, cached] of cliRefCache) if (cached === id) return slug;
  return slugify(displayName ?? id);
}

/** addCliType mints a UUID; remember it under the key the test passed. */
function addCli(loader: any, slug: string, ...args: any[]): string {
  const id = loader.addCliType(slug, ...args);
  cliRefCache.set(slug, id);
  return id;
}

/** CLI type keys are UUIDs — map them to slugified labels for order/membership assertions. */
function cliTypeSlugs(loader: any): string[] {
  return loader.getCliTypes().map((id: string) => slugFor(id, loader.getCliTypeEntry(id)?.displayName));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SETTINGS = { hapticFeedback: true, notifications: true, escProtectionEnabled: true };

const CLI_TYPES = {
  'claude-code': {
    name: 'Claude Code',
    spawnCommand: 'cc',
    initialPrompt: [],
  },
  'copilot-cli': {
    name: 'Copilot CLI',
    spawnCommand: 'copilot',
    initialPrompt: [],
  },
};

const BINDINGS = {
  'claude-code': {
    A: { action: 'keyboard', sequence: '{Ctrl+L}' },
    B: { action: 'voice', key: 'Space', mode: 'hold' },
  },
  'copilot-cli': {
    A: { action: 'keyboard', sequence: '{Ctrl+L}' },
    Y: { action: 'keyboard', sequence: '{Ctrl+C}' },
  },
};

const WORKING_DIRS = [
  { name: 'Projects', path: 'X:\\coding' },
  { name: 'Home', path: 'C:\\Users\\oscar' },
];

function setupTestFiles(): void {
  writeYaml('settings.yaml', SETTINGS);
  writeYaml('cli-types.yaml', CLI_TYPES);
  writeYaml('bindings.yaml', BINDINGS);
  writeYaml('input-config.yaml', { workingDirectories: WORKING_DIRS });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ConfigLoader', () => {
  let loader: ConfigLoader;

  beforeEach(() => {
    cliRefCache.clear();
    fs.mkdirSync(TEST_DIR, { recursive: true });
    setupTestFiles();
    loader = new ConfigLoader(TEST_DIR);
  });

  afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  afterAll(() => {
    // Safety net: clean up if afterEach was skipped (crash / interrupt)
    if (fs.existsSync(TEST_DIR)) {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // Loading
  // =========================================================================

  describe('load', () => {
    it('throws when settings.yaml is missing', () => {
      fs.unlinkSync(path.join(TEST_DIR, 'settings.yaml'));
      expect(() => loader.load()).toThrow('Configuration file not found');
    });
  });

  // =========================================================================
  // Existing getters (backward compatibility)
  // =========================================================================

  describe('binding profiles', () => {
    it('migrates legacy per-CLI bindings into one Default profile shared by every tool', () => {
      loader.load();
      expect(loader.getBindingProfiles()).toEqual([
        { id: DEFAULT_BINDING_PROFILE_ID, name: 'Default', bindings: BINDINGS['claude-code'] },
      ]);
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toEqual(BINDINGS['claude-code']);
      expect(loader.getBindings(cliRef(loader, 'copilot-cli'))).toEqual(BINDINGS['claude-code']);
      expect(readYaml<any>('bindings.yaml')).toEqual({
        profiles: { [DEFAULT_BINDING_PROFILE_ID]: { name: 'Default', bindings: BINDINGS['claude-code'] } },
      });
      expect(fs.existsSync(path.join(TEST_DIR, 'bindings.yaml.legacy.bak'))).toBe(true);
    });

    it('prefers the map of a live CLI type over orphaned ones earlier in the file', () => {
      writeYaml('bindings.yaml', { 'deleted-tool': { X: { action: 'context-menu' } }, 'copilot-cli': BINDINGS['copilot-cli'] });
      loader.load();
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toEqual(BINDINGS['copilot-cli']);
    });

    it('keeps orphaned maps when no legacy key matches a live CLI type', () => {
      writeYaml('bindings.yaml', { gone: { X: { action: 'context-menu' } } });
      loader.load();
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toEqual({ X: { action: 'context-menu' } });
    });

    it('is idempotent: a second load neither re-migrates nor rewrites', () => {
      loader.load();
      const bindingsBefore = fs.readFileSync(path.join(TEST_DIR, 'bindings.yaml'), 'utf8');
      const typesBefore = fs.readFileSync(path.join(TEST_DIR, 'cli-types.yaml'), 'utf8');
      new ConfigLoader(TEST_DIR).load();
      expect(fs.readFileSync(path.join(TEST_DIR, 'bindings.yaml'), 'utf8')).toBe(bindingsBefore);
      expect(fs.readFileSync(path.join(TEST_DIR, 'cli-types.yaml'), 'utf8')).toBe(typesBefore);
    });

    it('converges when a crash left tool refs written but bindings.yaml still legacy', () => {
      loader.load();
      // Simulate the crash window: cli-types carry the ref, bindings.yaml is the old shape.
      writeYaml('bindings.yaml', BINDINGS);
      const again = new ConfigLoader(TEST_DIR);
      again.load();
      expect(again.getBindings(cliRef(again, 'copilot-cli'))).toEqual(BINDINGS['claude-code']);
      expect(again.getBindingProfiles()).toHaveLength(1);
    });

    it('editing a shared profile changes every tool using it, and persists', () => {
      loader.load();
      loader.setBinding(DEFAULT_BINDING_PROFILE_ID, 'X', { action: 'context-menu' });
      const reloaded = new ConfigLoader(TEST_DIR);
      reloaded.load();
      expect(reloaded.getBindings(cliRef(reloaded, 'claude-code'))!.X).toEqual({ action: 'context-menu' });
      expect(reloaded.getBindings(cliRef(reloaded, 'copilot-cli'))!.X).toEqual({ action: 'context-menu' });
    });

    it('a tool can point at a different profile via updateCliType, or at none', () => {
      loader.load();
      const id = loader.createBindingProfile('Copilot', DEFAULT_BINDING_PROFILE_ID);
      loader.setBinding(id, 'Y', { action: 'context-menu' });
      loader.updateCliType(cliRef(loader, 'copilot-cli'), 'Copilot CLI', [], 0, { bindingProfileId: id });
      expect(loader.getBindings(cliRef(loader, 'copilot-cli'))!.Y).toEqual({ action: 'context-menu' });
      expect(loader.getBindings(cliRef(loader, 'claude-code'))!.Y).toBeUndefined();

      loader.updateCliType(cliRef(loader, 'copilot-cli'), 'Copilot CLI', [], 0, { bindingProfileId: '' });
      expect(loader.getBindings(cliRef(loader, 'copilot-cli'))).toBeNull();
    });

    it('rename keeps tool refs; delete leaves referencing tools with no bindings', () => {
      loader.load();
      loader.renameBindingProfile(DEFAULT_BINDING_PROFILE_ID, 'Everything');
      expect(loader.getBindingProfiles()[0].name).toBe('Everything');
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toEqual(BINDINGS['claude-code']);

      loader.deleteBindingProfile(DEFAULT_BINDING_PROFILE_ID);
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toBeNull();
      expect(loader.getCliTypeEntry(cliRef(loader, 'copilot-cli'))?.bindingProfileId).toBeUndefined();
    });

    it('createBindingProfile copies the source without sharing references', () => {
      loader.load();
      const id = loader.createBindingProfile('Copy', DEFAULT_BINDING_PROFILE_ID);
      loader.setBinding(id, 'A', { action: 'keyboard', sequence: '{Enter}' });
      expect(loader.getBindings(cliRef(loader, 'claude-code'))!.A).toEqual(BINDINGS['claude-code'].A);
    });
  });

  // =========================================================================
  // Sequences (named groups)
  // =========================================================================

  describe('Sequences', () => {
    beforeEach(() => {
      // Set up cli-types with sequences
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': {
          ...CLI_TYPES['claude-code'],
          sequences: {
            prompts: [
              { label: 'commit', sequence: 'use skill(commit)' },
              { label: 'review', sequence: 'use skill(code-review-it)' },
            ],
            snippets: [
              { label: 'hello', sequence: 'Hello world!' },
            ],
          },
        },
      });
      loader = new ConfigLoader(TEST_DIR);
    });

    it('setSequenceGroup persists to disk', () => {
      loader.load();
      loader.setSequenceGroup(cliRef(loader, 'copilot-cli'), 'actions', [
        { label: 'test', sequence: 'npm test{Enter}' },
      ]);
      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      expect(fresh.getSequenceGroup(cliRef(fresh, 'copilot-cli'), 'actions')).toHaveLength(1);
    });

    it('removeSequenceGroup persists to disk', () => {
      loader.load();
      loader.removeSequenceGroup(cliRef(loader, 'claude-code'), 'snippets');
      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      expect(fresh.getSequenceGroup(cliRef(fresh, 'claude-code'), 'snippets')).toBeNull();
      expect(fresh.getSequenceGroup(cliRef(fresh, 'claude-code'), 'prompts')).toHaveLength(2);
    });
  });

  // =========================================================================
  // Tools CRUD
  // =========================================================================

  describe('Tools CRUD', () => {
    it('addCliType adds a new CLI type and persists', () => {
      loader.load();
      addCli(loader, 'new-tool', 'New Tool', 'echo');

      expect(cliTypeSlugs(loader)).toContain('new-tool');
      expect(loader.getCliTypeName(cliRef(loader, 'new-tool'))).toBe('New Tool');
      expect(loader.getSpawnConfig(cliRef(loader, 'new-tool'))).toEqual({ command: 'echo', args: [] });

      const onDisk = readCliTypesBySlug();
      expect(onDisk['new-tool']).toBeDefined();
      expect(onDisk['new-tool'].spawnCommand).toBe('echo');
    });

    it('addCliType throws if key already exists', () => {
      loader.load();
      expect(() => addCli(loader, 'Claude Code', 'X', ''))
        .toThrow('CLI type already exists: Claude Code');
    });

    it('updateCliType saves and clears the context window and manual context limits', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, { contextWindow: 1_000_000, contextLimits: { amber: 300_000, red: 400_000 } });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))).toMatchObject({ contextWindow: 1_000_000, contextLimits: { amber: 300_000, red: 400_000 } });

      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, { contextLimits: { amber: 400_000, red: 300_000 } });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))?.contextLimits).toBeUndefined();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, { contextWindow: 0, contextLimits: null });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))?.contextWindow).toBeUndefined();
    });

    it('updateCliType saves disabled hook injections and drops the key when all are back on', () => {
      loader.load();
      const key = cliRef(loader, 'claude-code');
      loader.updateCliType(key, 'Claude Code', [], 0, { disabledHookInjections: ['todosPrompt', 'etaPrompt'] });
      expect(loader.getCliTypeEntry(key)?.disabledHookInjections).toEqual(['todosPrompt', 'etaPrompt']);

      loader.updateCliType(key, 'Claude Code', [], 0, {});
      expect(loader.getCliTypeEntry(key)?.disabledHookInjections).toEqual(['todosPrompt', 'etaPrompt']);

      loader.updateCliType(key, 'Claude Code', [], 0, { disabledHookInjections: [] });
      expect(loader.getCliTypeEntry(key)).not.toHaveProperty('disabledHookInjections');
    });

    it('removeCliType removes and persists', () => {
      loader.load();
      loader.removeCliType(cliRef(loader, 'copilot-cli'));

      expect(cliTypeSlugs(loader)).not.toContain('copilot-cli');

      const onDisk = readCliTypesBySlug();
      expect(onDisk['copilot-cli']).toBeUndefined();
    });

    it('initialPromptDelay is preserved through updateCliType', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: [{ label: 'Prompt', sequence: 'hello' }],
          initialPromptDelay: 3000,
        },
        'copilot-cli': {
          name: 'Copilot CLI',
          spawnCommand: 'copilot',
          initialPrompt: [],
        },
      });
      loader.load();

      // Update name and command — delay should survive
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC Renamed', 'cc2', [{ label: 'New', sequence: 'new prompt' }]);

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry).not.toBeNull();
      expect(entry!.name).toBe('CC Renamed');
      expect(entry!.spawnCommand).toBe('cc2');
      expect(entry!.initialPrompt).toEqual([{ label: 'New', sequence: 'new prompt' }]);
      expect(entry!.initialPromptDelay).toBe(3000);

      // Verify persisted to disk
      const onDisk = readCliTypesBySlug();
      expect(onDisk['claude-code'].initialPromptDelay).toBe(3000);
    });

    it('addCliType stores helmActions, dropping blank fields', () => {
      loader.load();
      addCli(loader, 'worker', 'Worker', [], 0, {
        helmActions: { clear: '/clear{Enter}', compact: '  ', export: '/export $path{Enter}' },
      });

      const entry = loader.getCliTypeEntry(cliRef(loader, 'worker'));
      expect(entry!.helmActions).toEqual({ clear: '/clear{Enter}', export: '/export $path{Enter}' });
      const onDisk = readCliTypesBySlug();
      expect(onDisk['worker'].helmActions).toEqual({ clear: '/clear{Enter}', export: '/export $path{Enter}' });
    });

    it('persists ComfyUI tool config on add and update, including clearing it', () => {
      loader.load();
      const comfyUi = cloneDefaultComfyUiConfigForKind('image');
      addCli(loader, 'comfy-tool', 'ComfyUI Image', [], 0, { comfyUi });
      expect(loader.getCliTypeEntry(cliRef(loader, 'comfy-tool'))!.comfyUi).toEqual(comfyUi);
      expect(loader.getCliTypeEntry(cliRef(loader, 'comfy-tool'))!.cacheExpireMinutes).toBe(0);

      const saved = new ConfigLoader(TEST_DIR);
      saved.load();
      expect(saved.getCliTypeEntry(cliRef(saved, 'comfy-tool'))!.comfyUi).toEqual(comfyUi);

      loader.updateCliType(cliRef(loader, 'comfy-tool'), 'ComfyUI Image', [], 0, { comfyUi: null });
      expect(loader.getCliTypeEntry(cliRef(loader, 'comfy-tool'))!.comfyUi).toBeUndefined();

      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      expect(fresh.getCliTypeEntry(cliRef(fresh, 'comfy-tool'))!.comfyUi).toBeUndefined();
    });

    it('cache timer round trip: Default (null) is absent, N is stored, 0 (Off) is stored', () => {
      loader.load();
      addCli(loader, 'timer', 'Timer', [], 0, { cacheExpireMinutes: 0 });
      const id = cliRef(loader, 'timer');
      loader.setCliTypeProvider(id, null);
      const reread = () => { const l = new ConfigLoader(TEST_DIR); l.load(); return l.getCliTypeEntry(id)!; };
      expect(reread().cacheExpireMinutes).toBe(0);

      loader.updateCliType(id, 'Timer', [], 0, { cacheExpireMinutes: 90 });
      expect(reread().cacheExpireMinutes).toBe(90);

      loader.updateCliType(id, 'Timer', [], 0, { spawnCommand: 'x' });
      expect(reread().cacheExpireMinutes).toBe(90);

      loader.updateCliType(id, 'Timer', [], 0, { cacheExpireMinutes: null });
      expect(reread()).not.toHaveProperty('cacheExpireMinutes');
    });

    it('updateCliType preserves helmActions when options omit the field', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, { helmActions: { clear: '/clear{Enter}' } });
      // A later update with no helmActions key must not wipe it.
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Renamed', 'cc');
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.helmActions).toEqual({ clear: '/clear{Enter}' });
    });

    it('updateCliType persists disabled Helm inter-session preamble and omits enabled default', () => {
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [{ label: 'Prompt', sequence: 'hello' }], 5000, {
        helmPreambleForInterSession: false,
      });

      let entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.helmPreambleForInterSession).toBe(false);
      let onDisk = readCliTypesBySlug();
      expect(onDisk['claude-code'].helmPreambleForInterSession).toBe(false);

      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [{ label: 'Prompt', sequence: 'hello' }], 5000, {
        helmPreambleForInterSession: true,
      });

      entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.helmPreambleForInterSession).toBeUndefined();
      onDisk = readCliTypesBySlug();
      expect(onDisk['claude-code'].helmPreambleForInterSession).toBeUndefined();
    });

    it('refuses to save a CLI tool until its provider is chosen; Other (null) is a choice, and API tools need none', () => {
      loader.load();
      const id = addCli(loader, 'unmapped', 'Unmapped', [], 0, {});
      expect(() => loader.updateCliType(id, 'Unmapped', [], 0, {})).toThrow(/Choose a provider for Unmapped \(Other \/ plain shell if none fits\)/);

      loader.setCliTypeProvider(id, null);
      expect(() => loader.updateCliType(id, 'Unmapped', [], 0, {})).not.toThrow();

      const apiId = addCli(loader, 'api-tool', 'API Tool', [], 0, { api: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'm' } });
      expect(() => loader.updateCliType(apiId, 'API Tool', [], 0, {})).not.toThrow();
    });

    it('env round-trip preserves on disk and sanitizes invalid entries on load', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': {
          ...CLI_TYPES['claude-code'],
          env: [
            { name: 'COPILOT_PROVIDER_BASE_URL', value: 'http://localhost:1234' },
            { name: '  COPILOT_MODEL  ', value: 'qwen' },
            { name: '', value: 'ignored' },
          ],
        },
      });

      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      expect(fresh.getCliTypeEntry(cliRef(fresh, 'claude-code'))!.env).toEqual([
        { name: 'COPILOT_PROVIDER_BASE_URL', value: 'http://localhost:1234' },
        { name: 'COPILOT_MODEL', value: 'qwen' },
      ]);
    });

    it('getSpawnConfig preserves quoted args for complex CLI options', () => {
      loader.load();
      addCli(loader, 'codex', 'Codex CLI', [], 0, {
        spawnCommand: 'codex --full-auto -c \'model="gpt-5"\' --cd "X:\\coding\\My Project"',
      });

      expect(loader.getSpawnConfig(cliRef(loader, 'codex'))).toEqual({
        command: 'codex',
        args: ['--full-auto', '-c', 'model="gpt-5"', '--cd', 'X:\\coding\\My Project'],
      });
    });

    it('updateCliType round-trip preserves all fields on disk', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': {
          ...CLI_TYPES['claude-code'],
          sequences: { prompts: [{ label: 'x', sequence: 'y' }] },
          renameCommand: '/h {cliSessionName}',
          continueCommand: 'c',
        },
      });
      loader = new ConfigLoader(TEST_DIR);
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'New Name', 'new-cmd');

      // Reload from disk
      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      const entry = fresh.getCliTypeEntry(cliRef(fresh, 'claude-code'))!;
      expect(entry.name).toBe('New Name');
      expect(entry.spawnCommand).toBe('new-cmd');
      expect(entry.sequences).toEqual({ prompts: [{ label: 'x', sequence: 'y' }] });
      expect(entry.renameCommand).toBe('/h {cliSessionName}');
      expect(entry.continueCommand).toBe('c');
    });

    it('auto-migrates string initialPrompt to SequenceListItem array on load', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: 'hello world',
          initialPromptDelay: 1000,
        },
      });
      loader.load();

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.initialPrompt).toEqual([{ label: 'Prompt', sequence: 'hello world' }]);
      expect(entry!.initialPromptDelay).toBe(1000);

      // Verify migrated on disk too
      const onDisk = readCliTypesBySlug();
      expect(onDisk['claude-code'].initialPrompt).toEqual([{ label: 'Prompt', sequence: 'hello world' }]);
    });
  });

  // =========================================================================
  // Stick Config
  // =========================================================================

  // =========================================================================
  // getDpadConfig
  // =========================================================================

  // =========================================================================
  // Activity config
  // =========================================================================

  // =========================================================================
  // Scroll binding type
  // =========================================================================

  // =========================================================================
  // Haptic Feedback Setting
  // =========================================================================

  describe('operator config', () => {
    it('round-trips multi-line user rules, trimming only the outer whitespace', () => {
      loader.load();
      loader.setOperatorConfig({ rules: '  Never message the build session.\nYou may read the gamepad terminal in full.\n\n' });
      const loader2 = new ConfigLoader(TEST_DIR);
      loader2.load();
      expect(loader2.getOperatorConfig().rules).toBe('Never message the build session.\nYou may read the gamepad terminal in full.');
    });
  });

  // =========================================================================
  // Sidebar preferences
  // =========================================================================

  // =========================================================================
  // Session group prefs
  // =========================================================================

  describe('session group prefs', () => {
    it('keeps bookmarked directories when the renderer saves order, collapse and preview lines', () => {
      loader.load();
      loader.addBookmarkedDir('X:\\coding\\bookmarked');

      // The renderer owns order / collapsed / preview lines and never sends
      // `bookmarked`: main adds bookmarks itself when a session is cleaned up.
      loader.setSessionGroupPrefs({ order: ['X:\\coding\\a'], collapsed: ['X:\\coding\\a'], sessionPreviewLines: 5 });

      expect(loader.getSessionGroupPrefs()).toMatchObject({
        order: ['X:\\coding\\a'],
        collapsed: ['X:\\coding\\a'],
        sessionPreviewLines: 5,
        bookmarked: ['X:\\coding\\bookmarked'],
      });
      loader.load();
      expect(loader.getSessionGroupPrefs().bookmarked).toEqual(['X:\\coding\\bookmarked']);
    });
  });

  // =========================================================================
  // Dock workspace persistence
  // =========================================================================

  describe('dock workspace persistence', () => {
    it('preserves unrelated settings while updating the layout', () => {
      writeYaml('settings.yaml', {
        ...SETTINGS,
        notifications: false,
        sidebar: { width: 444, spawnCollapsed: true },
      });
      loader.load();
      loader.setWorkspaceLayout(createDefaultLayout());

      const onDisk = readYaml<any>('settings.yaml');
      expect(onDisk.notifications).toBe(false);
      expect(onDisk.sidebar).toEqual({ width: 444, spawnCollapsed: true });
      expect(onDisk.workspaceLayout).toEqual(createDefaultLayout());
    });

    it('remembers grid window bounds and font per monitor, merging the two', () => {
      loader.load();
      expect(loader.getGridMonitorPrefs('2560x1440@100')).toBeNull();

      loader.setGridMonitorPrefs('2560x1440@100', { bounds: { x: 10, y: 20, width: 1200, height: 800 } });
      loader.setGridMonitorPrefs('2560x1440@100', { font: 11 });
      loader.setGridMonitorPrefs('1920x1080@100', { font: 16 });

      expect(loader.getGridMonitorPrefs('2560x1440@100')).toEqual({ bounds: { x: 10, y: 20, width: 1200, height: 800 }, font: 11 });
      expect(loader.getGridMonitorPrefs('1920x1080@100')).toEqual({ font: 16 });
      const onDisk = readYaml<any>('settings.yaml');
      expect(onDisk.gridWindows['2560x1440@100'].font).toBe(11);
    });
  });

  // =========================================================================
  // buildSpawnConfig (via getSpawnConfig)
  // =========================================================================
});

// ============================================================================
// stickVirtualButtonName
// ============================================================================

// ============================================================================
// slugify (standalone export)
// ============================================================================

import { slugify } from '../src/config/loader.js';
import {
  normalizeMcpPort,
  normalizeToolConfig,
  resolveEnvWithMode,
} from '../src/config/loader-helpers.js';

describe('ConfigLoader filter preferences', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    setupTestFiles();
  });
  afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('stores values by stable ID and preserves legacy Plan filter settings', () => {
    const planFilters = {
      types: { bug: 'yes' as const, feature: 'either' as const, research: 'either' as const, untyped: 'either' as const },
      statuses: { planning: 'either' as const, ready: 'either' as const, coding: 'either' as const, review: 'either' as const, blocked: 'either' as const, done: 'no' as const, suggested: 'either' as const },
      hasAttachment: { yes: 'either' as const, no: 'either' as const },
    };
    const loader = new ConfigLoader(TEST_DIR);
    loader.load();
    loader.setPlanFilters(planFilters);
    expect(loader.getFilterPreference('plan.filters')).toEqual(planFilters);

    loader.setFilterPreference('example.done', 'no');
    const reloaded = new ConfigLoader(TEST_DIR);
    reloaded.load();
    expect(reloaded.getFilterPreference('example.done')).toBe('no');
    expect(reloaded.getFilterPreference('plan.filters')).toEqual(planFilters);
  });
});

describe('loader helper module', () => {
  it('resolves env entries with append and prepend modes', () => {
    const result = resolveEnvWithMode(
      [
        { name: 'PLAIN', value: 'value' },
        { name: 'PATH', value: 'front', mode: 'prepend' },
        { name: 'TAIL', value: 'back', mode: 'append' },
      ],
      { PATH: 'existing', TAIL: 'existing' },
      (raw) => raw.toUpperCase(),
    );

    expect(result.PLAIN).toBe('VALUE');
    expect(result.PATH).toContain('FRONT');
    expect(result.PATH).toContain('existing');
    expect(result.TAIL).toContain('existing');
    expect(result.TAIL).toContain('BACK');
  });

  it('normalizes MCP ports and legacy tool launch fields outside ConfigLoader', () => {
    expect(normalizeMcpPort(49000)).toBe(49000);
    expect(normalizeMcpPort('nope')).toBe(47373);

    const tool: any = {
      name: 'Legacy',
      command: 'legacy-cli',
      args: '--flag value',
      initialPrompt: 'hello',
      env: [{ name: ' PATH ', value: 'x', mode: 'prepend' }, { name: '', value: 'skip' }],
    };

    expect(normalizeToolConfig(tool)).toBe(true);
    expect(tool.spawnCommand).toBe('legacy-cli --flag value');
    expect(tool.command).toBeUndefined();
    expect(tool.args).toBeUndefined();
    expect(tool.initialPrompt).toEqual([{ label: 'Prompt', sequence: 'hello' }]);
    expect(tool.env).toEqual([{ name: 'PATH', value: 'x', mode: 'prepend' }]);
  });
});
