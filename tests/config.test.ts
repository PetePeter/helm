/**
 * Config loader unit tests — dedicated store system
 *
 * Tests cover: loading from cli-types.yaml / bindings.yaml / input-config.yaml,
 * existing getters, setBinding, CLI type CRUD, working directory CRUD, and sequences.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { ConfigLoader, DEFAULT_BINDING_PROFILE_ID } from '../src/config/loader.js';
import { stickVirtualButtonName, STICK_VIRTUAL_BUTTONS } from '../src/config/loader.js';
import { cloneDefaultComfyUiConfigForKind } from '../src/session/comfyui/comfyui-config.js';
import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
import { createDefaultLayout } from '../renderer/dock-layout';

// ---------------------------------------------------------------------------
// File-system helpers: use a real temp dir with real YAML files
// ---------------------------------------------------------------------------

const TEST_DIR = path.join(process.cwd(), '.test-config-' + Date.now());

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
    it('loads all config files without error', () => {
      expect(() => loader.load()).not.toThrow();
    });

    it('throws when settings.yaml is missing', () => {
      fs.unlinkSync(path.join(TEST_DIR, 'settings.yaml'));
      expect(() => loader.load()).toThrow('Configuration file not found');
    });

    it('loads successfully when cli-types.yaml is absent (empty store)', () => {
      fs.unlinkSync(path.join(TEST_DIR, 'cli-types.yaml'));
      expect(() => loader.load()).not.toThrow();
    });
  });

  // =========================================================================
  // Existing getters (backward compatibility)
  // =========================================================================

  describe('binding profiles', () => {
    it('throws when called before load', () => {
      expect(() => loader.getBindings(cliRef(loader, 'claude-code'))).toThrow('Configuration not loaded');
    });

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

    it('a fresh install with no bindings.yaml has no profiles and no tool bindings', () => {
      fs.unlinkSync(path.join(TEST_DIR, 'bindings.yaml'));
      loader.load();
      expect(loader.getBindingProfiles()).toEqual([]);
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toBeNull();
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))?.bindingProfileId).toBeUndefined();
    });

    it('returns null for an unknown CLI type', () => {
      loader.load();
      expect(loader.getBindings(cliRef(loader, 'non-existent'))).toBeNull();
    });

    it('editing a shared profile changes every tool using it, and persists', () => {
      loader.load();
      loader.setBinding(DEFAULT_BINDING_PROFILE_ID, 'X', { action: 'context-menu' });
      const reloaded = new ConfigLoader(TEST_DIR);
      reloaded.load();
      expect(reloaded.getBindings(cliRef(reloaded, 'claude-code'))!.X).toEqual({ action: 'context-menu' });
      expect(reloaded.getBindings(cliRef(reloaded, 'copilot-cli'))!.X).toEqual({ action: 'context-menu' });
    });

    it('setBinding on an unknown profile throws', () => {
      loader.load();
      expect(() => loader.setBinding('nope', 'A', { action: 'context-menu' })).toThrow('Unknown binding profile');
    });

    it('removeBinding drops a button from the profile', () => {
      loader.load();
      loader.removeBinding(DEFAULT_BINDING_PROFILE_ID, 'A');
      expect(loader.getBindings(cliRef(loader, 'claude-code'))).toEqual({ B: BINDINGS['claude-code'].B });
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

    it('addCliType stores the chosen profile', () => {
      loader.load();
      const id = addCli(loader, 'new', 'New Tool', [], 0, { bindingProfileId: DEFAULT_BINDING_PROFILE_ID });
      expect(loader.getBindings(id)).toEqual(BINDINGS['claude-code']);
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

    it('createBindingProfile rejects an unknown source', () => {
      loader.load();
      expect(() => loader.createBindingProfile('X', 'missing')).toThrow('Unknown binding profile');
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

    it('getSequences returns all groups for a CLI type', () => {
      loader.load();
      const sequences = loader.getSequences(cliRef(loader, 'claude-code'));
      expect(Object.keys(sequences)).toEqual(['prompts', 'snippets']);
      expect(sequences['prompts']).toHaveLength(2);
      expect(sequences['snippets']).toHaveLength(1);
    });

    it('getSequences returns empty object for CLI without sequences', () => {
      loader.load();
      const sequences = loader.getSequences(cliRef(loader, 'copilot-cli'));
      expect(sequences).toEqual({});
    });

    it('getSequences returns empty object for unknown CLI', () => {
      loader.load();
      const sequences = loader.getSequences(cliRef(loader, 'nonexistent'));
      expect(sequences).toEqual({});
    });

    it('getSequenceGroup returns specific group', () => {
      loader.load();
      const prompts = loader.getSequenceGroup(cliRef(loader, 'claude-code'), 'prompts');
      expect(prompts).toHaveLength(2);
      expect(prompts![0]).toEqual({ label: 'commit', sequence: 'use skill(commit)' });
    });

    it('getSequenceGroup returns null for unknown group', () => {
      loader.load();
      expect(loader.getSequenceGroup(cliRef(loader, 'claude-code'), 'nonexistent')).toBeNull();
    });

    it('getSequenceGroup returns null for unknown CLI', () => {
      loader.load();
      expect(loader.getSequenceGroup(cliRef(loader, 'nonexistent'), 'prompts')).toBeNull();
    });

    it('setSequenceGroup creates a new group', () => {
      loader.load();
      loader.setSequenceGroup(cliRef(loader, 'copilot-cli'), 'shortcuts', [
        { label: 'clear', sequence: '/clear{Enter}' },
      ]);
      const group = loader.getSequenceGroup(cliRef(loader, 'copilot-cli'), 'shortcuts');
      expect(group).toHaveLength(1);
      expect(group![0]).toEqual({ label: 'clear', sequence: '/clear{Enter}' });
    });

    it('setSequenceGroup updates an existing group', () => {
      loader.load();
      loader.setSequenceGroup(cliRef(loader, 'claude-code'), 'prompts', [
        { label: 'only', sequence: 'one item' },
      ]);
      const group = loader.getSequenceGroup(cliRef(loader, 'claude-code'), 'prompts');
      expect(group).toHaveLength(1);
      expect(group![0].label).toBe('only');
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

    it('setSequenceGroup throws for unknown CLI type', () => {
      loader.load();
      expect(() => loader.setSequenceGroup(cliRef(loader, 'nonexistent'), 'g', [])).toThrow('Unknown CLI type');
    });

    it('removeSequenceGroup deletes a group', () => {
      loader.load();
      loader.removeSequenceGroup(cliRef(loader, 'claude-code'), 'prompts');
      expect(loader.getSequenceGroup(cliRef(loader, 'claude-code'), 'prompts')).toBeNull();
      // Other groups preserved
      expect(loader.getSequenceGroup(cliRef(loader, 'claude-code'), 'snippets')).toHaveLength(1);
    });

    it('removeSequenceGroup cleans up empty sequences object', () => {
      loader.load();
      loader.removeSequenceGroup(cliRef(loader, 'claude-code'), 'prompts');
      loader.removeSequenceGroup(cliRef(loader, 'claude-code'), 'snippets');
      expect(loader.getSequences(cliRef(loader, 'claude-code'))).toEqual({});
    });

    it('removeSequenceGroup persists to disk', () => {
      loader.load();
      loader.removeSequenceGroup(cliRef(loader, 'claude-code'), 'snippets');
      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      expect(fresh.getSequenceGroup(cliRef(fresh, 'claude-code'), 'snippets')).toBeNull();
      expect(fresh.getSequenceGroup(cliRef(fresh, 'claude-code'), 'prompts')).toHaveLength(2);
    });

    it('removeSequenceGroup is a no-op for nonexistent group', () => {
      loader.load();
      loader.removeSequenceGroup(cliRef(loader, 'claude-code'), 'nonexistent');
      // No throw, sequences unchanged
      expect(loader.getSequences(cliRef(loader, 'claude-code'))).toHaveProperty('prompts');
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

    it('updateCliType updates an existing CLI type', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC Updated', 'cc');

      expect(loader.getCliTypeName(cliRef(loader, 'claude-code'))).toBe('CC Updated');
      expect(loader.getSpawnConfig(cliRef(loader, 'claude-code'))).toEqual({ command: 'cc', args: [] });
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

    it('updateCliType throws for non-existent key', () => {
      loader.load();
      expect(() => loader.updateCliType(cliRef(loader, 'nope'), 'X', ''))
        .toThrow('CLI type not found: nope');
    });

    it('removeCliType removes and persists', () => {
      loader.load();
      loader.removeCliType(cliRef(loader, 'copilot-cli'));

      expect(cliTypeSlugs(loader)).not.toContain('copilot-cli');

      const onDisk = readCliTypesBySlug();
      expect(onDisk['copilot-cli']).toBeUndefined();
    });

    it('removeCliType throws for non-existent key', () => {
      loader.load();
      expect(() => loader.removeCliType(cliRef(loader, 'nope'))).toThrow('CLI type not found: nope');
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

    it('initialPromptDelay is loaded from disk on fresh load', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: [],
          initialPromptDelay: 1500,
        },
      });
      loader.load();

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.initialPromptDelay).toBe(1500);
    });

    it('initialPromptDelay is undefined when not set in config', () => {
      loader.load();
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.initialPromptDelay).toBeUndefined();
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

    it('persists an explicit cache timer for ComfyUI tools instead of the Off default', () => {
      loader.load();
      const comfyUi = cloneDefaultComfyUiConfigForKind('image');
      addCli(loader, 'comfy-opt-out', 'ComfyUI opt out', [], 0, { comfyUi, cacheExpireMinutes: 15 });

      const saved = new ConfigLoader(TEST_DIR);
      saved.load();
      expect(saved.getCliTypeEntry(cliRef(saved, 'comfy-opt-out'))!.cacheExpireMinutes).toBe(15);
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

    it('addCliType omits helmActions entirely when all fields blank', () => {
      loader.load();
      addCli(loader, 'worker', 'Worker', [], 0, { helmActions: { clear: '', compact: '', export: '' } });
      expect(loader.getCliTypeEntry(cliRef(loader, 'worker'))!.helmActions).toBeUndefined();
    });

    it('updateCliType sets and later clears helmActions', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, {
        helmActions: { compact: '/compact $instruction{Enter}' },
      });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.helmActions).toEqual({ compact: '/compact $instruction{Enter}' });

      // Providing an all-blank map clears the field.
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, {
        helmActions: { clear: '', compact: '', export: '' },
      });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.helmActions).toBeUndefined();
    });

    it('updateCliType preserves helmActions when options omit the field', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Code', [], 0, { helmActions: { clear: '/clear{Enter}' } });
      // A later update with no helmActions key must not wipe it.
      loader.updateCliType(cliRef(loader, 'claude-code'), 'Claude Renamed', 'cc');
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.helmActions).toEqual({ clear: '/clear{Enter}' });
    });

    it('helmActions round-trips from disk on fresh load', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: [],
          helmActions: { clear: '/clear{Enter}', compact: '/compact $instruction{Enter}', export: '/export $path{Enter}' },
        },
      });
      loader.load();
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.helmActions).toEqual({
        clear: '/clear{Enter}',
        compact: '/compact $instruction{Enter}',
        export: '/export $path{Enter}',
      });
    });

    it('addCliType with initialPromptDelay saves it', () => {
      loader.load();
      addCli(loader, 'my-tool', 'My Tool', 'mytool', [{ label: 'Prompt', sequence: 'hello' }], 5000);

      const entry = loader.getCliTypeEntry(cliRef(loader, 'my-tool'));
      expect(entry).not.toBeNull();
      expect(entry!.initialPromptDelay).toBe(5000);

      const onDisk = readCliTypesBySlug();
      expect(onDisk['my-tool'].initialPromptDelay).toBe(5000);
    });

    it('addCliType saves disabled Helm inter-session preamble option', () => {
      loader.load();
      addCli(loader, 'my-tool', 'My Tool', [{ label: 'Prompt', sequence: 'hello' }], 5000, {
        helmPreambleForInterSession: false,
      });

      const entry = loader.getCliTypeEntry(cliRef(loader, 'my-tool'));
      expect(entry!.helmPreambleForInterSession).toBe(false);

      const onDisk = readCliTypesBySlug();
      expect(onDisk['my-tool'].helmPreambleForInterSession).toBe(false);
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

    it('updateCliType with initialPromptDelay saves new value (not preserving old)', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: [],
          initialPromptDelay: 3000,
        },
        'copilot-cli': {
          name: 'Copilot CLI',
          spawnCommand: 'copilot',
          initialPrompt: [],
        },
      });
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC Updated', 'cc2', [{ label: 'Prompt', sequence: 'prompt' }], 7000);

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.initialPromptDelay).toBe(7000);

      const onDisk = readCliTypesBySlug();
      expect(onDisk['claude-code'].initialPromptDelay).toBe(7000);
    });

    it('updateCliType preserves sequences and other optional fields', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': {
          ...CLI_TYPES['claude-code'],
          sequences: { prompts: [{ label: 'commit', sequence: 'use skill(commit)' }] },
          renameCommand: '/session {cliSessionName}',
          resumeCommand: 'claude --resume {cliSessionName}',
          continueCommand: 'claude --continue',
        },
      });
      loader = new ConfigLoader(TEST_DIR);
      loader.load();

      // Edit only name/command — all other fields must survive
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC Renamed', 'cc2');
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.name).toBe('CC Renamed');
      expect(entry.spawnCommand).toBe('cc2');
      expect(entry.sequences).toEqual({ prompts: [{ label: 'commit', sequence: 'use skill(commit)' }] });
      expect(entry.renameCommand).toBe('/session {cliSessionName}');
      expect(entry.resumeCommand).toBe('claude --resume {cliSessionName}');
      expect(entry.continueCommand).toBe('claude --continue');
    });

    it('updateCliType with options sets optional command fields', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', 'cc', [], 0, {
        renameCommand: '/name {cliSessionName}',
      });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.renameCommand).toBe('/name {cliSessionName}');
    });

    it('updateCliType with empty string clears optional field', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': { ...CLI_TYPES['claude-code'], renameCommand: '/go {cliSessionName}' },
      });
      loader = new ConfigLoader(TEST_DIR);
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', 'cc', [], 0, { renameCommand: '' });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.renameCommand).toBeUndefined();
    });

    it('addCliType with options stores optional command fields', () => {
      loader.load();
      addCli(loader, 'new-tool', 'New', 'newtool', [], 0, {
        renameCommand: '/name {cliSessionName}',
        resumeCommand: 'newtool --resume {cliSessionName}',
      });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'new-tool'))!;
      expect(entry.renameCommand).toBe('/name {cliSessionName}');
      expect(entry.resumeCommand).toBe('newtool --resume {cliSessionName}');
    });

    it('addCliType with spawnCommand stores the full launch template', () => {
      loader.load();
      addCli(loader, 'arg-tool', 'Arg Tool', [], 0, {
        spawnCommand: 'mytool --model opus --verbose',
      });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'arg-tool'))!;
      expect(entry.spawnCommand).toBe('mytool --model opus --verbose');
      expect(loader.getSpawnConfig(cliRef(loader, 'arg-tool'))).toEqual({
        command: 'mytool',
        args: ['--model', 'opus', '--verbose'],
      });
    });

    it('addCliType stores largeTextAsTempFile when enabled', () => {
      loader.load();
      addCli(loader, 'large-tool', 'Large Tool', [], 0, {
        largeTextAsTempFile: true,
      });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'large-tool'))!;
      expect(entry.largeTextAsTempFile).toBe(true);
    });

    it('updateCliType turns Mess reminders off and omits the true default', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', [], 0, { messReminders: false });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.messReminders).toBe(false);

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', [], 0, { messReminders: true });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.messReminders).toBeUndefined();
    });

    it('updateCliType with spawnCommand stores the full launch template', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', [], 0, {
        spawnCommand: 'cc --debug --timeout 30',
      });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.spawnCommand).toBe('cc --debug --timeout 30');
    });

    it('updateCliType toggles largeTextAsTempFile and omits the false default', () => {
      loader.load();
      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', [], 0, {
        largeTextAsTempFile: true,
      });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.largeTextAsTempFile).toBe(true);

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', [], 0, {
        largeTextAsTempFile: false,
      });
      expect(loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!.largeTextAsTempFile).toBeUndefined();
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

    it('updateCliType toggles mouseTracking and omits the false default', () => {
      loader.load();
      addCli(loader, 'mouse-tool', 'Mouse Tool', [], 0, { mouseTracking: true });
      loader.setCliTypeProvider(cliRef(loader, 'mouse-tool'), 'claude');
      expect(loader.getCliTypeEntry(cliRef(loader, 'mouse-tool'))!.mouseTracking).toBe(true);

      loader.updateCliType(cliRef(loader, 'mouse-tool'), 'Mouse Tool', [], 0, { mouseTracking: false });
      expect(loader.getCliTypeEntry(cliRef(loader, 'mouse-tool'))!.mouseTracking).toBeUndefined();

      loader.updateCliType(cliRef(loader, 'mouse-tool'), 'Mouse Tool', [], 0, { mouseTracking: true });
      expect(loader.getCliTypeEntry(cliRef(loader, 'mouse-tool'))!.mouseTracking).toBe(true);
    });

    it('addCliType with env stores environment variable entries', () => {
      loader.load();
      addCli(loader, 'env-tool', 'Env Tool', 'mytool', [], 0, {
        env: [
          { name: 'COPILOT_PROVIDER_BASE_URL', value: 'http://192.168.56.1:1234' },
          { name: 'COPILOT_MODEL', value: 'qwen/qwen3.6-35b-a3b' },
        ],
      });

      const entry = loader.getCliTypeEntry(cliRef(loader, 'env-tool'))!;
      expect(entry.env).toEqual([
        { name: 'COPILOT_PROVIDER_BASE_URL', value: 'http://192.168.56.1:1234' },
        { name: 'COPILOT_MODEL', value: 'qwen/qwen3.6-35b-a3b' },
      ]);
    });

    it('updateCliType with env replaces environment variable entries', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': {
          ...CLI_TYPES['claude-code'],
          env: [{ name: 'OLD_KEY', value: 'old-value' }],
        },
      });
      loader = new ConfigLoader(TEST_DIR);
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', 'cc', [], 0, {
        env: [
          { name: 'COPILOT_PROVIDER_TYPE', value: 'openai' },
          { name: 'COPILOT_MODEL', value: 'qwen' },
        ],
      });

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.env).toEqual([
        { name: 'COPILOT_PROVIDER_TYPE', value: 'openai' },
        { name: 'COPILOT_MODEL', value: 'qwen' },
      ]);
    });

    it('updateCliType with empty spawnCommand clears the fresh launch template', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': { ...CLI_TYPES['claude-code'], spawnCommand: 'cc --verbose' },
      });
      loader = new ConfigLoader(TEST_DIR);
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', [], 0, { spawnCommand: '' });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.spawnCommand).toBeUndefined();
    });

    it('updateCliType with empty env clears env field', () => {
      writeYaml('cli-types.yaml', {
        ...CLI_TYPES,
        'claude-code': {
          ...CLI_TYPES['claude-code'],
          env: [{ name: 'COPILOT_MODEL', value: 'qwen' }],
        },
      });
      loader = new ConfigLoader(TEST_DIR);
      loader.load();

      loader.updateCliType(cliRef(loader, 'claude-code'), 'CC', 'cc', [], 0, { env: [] });
      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'))!;
      expect(entry.env).toBeUndefined();
    });

    it('spawnCommand round-trip preserves on disk', () => {
      loader.load();
      addCli(loader, 'rt-tool', 'RT', [], 0, { spawnCommand: 'rt --flag value' });

      const fresh = new ConfigLoader(TEST_DIR);
      fresh.load();
      expect(fresh.getCliTypeEntry(cliRef(fresh, 'rt-tool'))!.spawnCommand).toBe('rt --flag value');
      expect(fresh.getSpawnConfig(cliRef(fresh, 'rt-tool'))).toEqual({
        command: 'rt',
        args: ['--flag', 'value'],
      });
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

    it('auto-migrates empty string initialPrompt to empty array', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: '',
        },
      });
      loader.load();

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.initialPrompt).toEqual([]);
    });

    it('does not re-migrate already-migrated initialPrompt arrays', () => {
      writeYaml('cli-types.yaml', {
        'claude-code': {
          name: 'Claude Code',
          spawnCommand: 'cc',
          initialPrompt: [{ label: 'Cmd', sequence: '/clear{Enter}' }],
        },
      });
      loader.load();

      const entry = loader.getCliTypeEntry(cliRef(loader, 'claude-code'));
      expect(entry!.initialPrompt).toEqual([{ label: 'Cmd', sequence: '/clear{Enter}' }]);
    });
  });

  describe('button naming in bindings', () => {
    it('loads bindings with Sandwich button name', () => {
      writeYaml('bindings.yaml', {
        'claude-code': {
          Sandwich: { action: 'keyboard', sequence: '{Escape}' },
        },
      });
      loader.load();

      const bindings = loader.getBindings(cliRef(loader, 'claude-code'));
      expect(bindings).toHaveProperty('Sandwich');
      expect(bindings!['Sandwich']).toEqual({ action: 'keyboard', sequence: '{Escape}' });
    });

    it('loads bindings with Xbox button name', () => {
      writeYaml('bindings.yaml', {
        'claude-code': {
          Xbox: { action: 'keyboard', sequence: '{Enter}' },
          Back: { action: 'keyboard', sequence: '{Escape}' },
        },
      });
      loader.load();

      const bindings = loader.getBindings(cliRef(loader, 'claude-code'));
      expect(bindings).toHaveProperty('Xbox');
      expect(bindings!['Xbox']).toEqual({ action: 'keyboard', sequence: '{Enter}' });
    });

    it('persists renamed button bindings through setBinding', () => {
      loader.load();
      loader.setBinding(DEFAULT_BINDING_PROFILE_ID, 'Sandwich', { action: 'keyboard', keys: ['Ctrl', 'w'] } as any);

      // Re-load and verify
      loader.load();
      const bindings = loader.getBindings(cliRef(loader, 'claude-code'));
      expect(bindings).toHaveProperty('Sandwich');
      expect(bindings!['Sandwich']).toEqual({ action: 'keyboard', keys: ['Ctrl', 'w'] });
    });
  });

  // =========================================================================
  // Stick Config
  // =========================================================================

  describe('getStickConfig', () => {
    it('returns defaults when input-config has no sticks section', () => {
      loader.load();
      const left = loader.getStickConfig('left');
      expect(left).toEqual({ mode: 'disabled', deadzone: 0.25, repeatRate: 50 });

      const right = loader.getStickConfig('right');
      expect(right).toEqual({ mode: 'disabled', deadzone: 0.25, repeatRate: 50 });
    });

    it('returns stick config from input-config when present', () => {
      writeYaml('input-config.yaml', {
        workingDirectories: WORKING_DIRS,
        sticks: {
          left: { mode: 'cursor', deadzone: 0.3, repeatRate: 80 },
          right: { mode: 'scroll', deadzone: 0.2, repeatRate: 150 },
        },
      });
      loader.load();

      expect(loader.getStickConfig('left')).toEqual({ mode: 'cursor', deadzone: 0.3, repeatRate: 80 });
      expect(loader.getStickConfig('right')).toEqual({ mode: 'scroll', deadzone: 0.2, repeatRate: 150 });
    });

    it('returns defaults for missing stick when only one is configured', () => {
      writeYaml('input-config.yaml', {
        workingDirectories: WORKING_DIRS,
        sticks: {
          left: { mode: 'cursor', deadzone: 0.25, repeatRate: 100 },
        },
      });
      loader.load();

      expect(loader.getStickConfig('left')).toEqual({ mode: 'cursor', deadzone: 0.25, repeatRate: 100 });
      expect(loader.getStickConfig('right')).toEqual({ mode: 'disabled', deadzone: 0.25, repeatRate: 50 });
    });

    it('throws when called before load', () => {
      expect(() => loader.getStickConfig('left')).toThrow('Configuration not loaded');
    });
  });

  // =========================================================================
  // getDpadConfig
  // =========================================================================

  describe('getDpadConfig', () => {
    it('returns defaults when input-config has no dpad section', () => {
      loader.load();
      expect(loader.getDpadConfig()).toEqual({ initialDelay: 400, repeatRate: 120 });
    });

    it('returns dpad config from input-config when present', () => {
      writeYaml('input-config.yaml', {
        workingDirectories: WORKING_DIRS,
        dpad: { initialDelay: 300, repeatRate: 80 },
      });
      loader.load();

      expect(loader.getDpadConfig()).toEqual({ initialDelay: 300, repeatRate: 80 });
    });

    it('fills in defaults for partial dpad config', () => {
      writeYaml('input-config.yaml', {
        workingDirectories: WORKING_DIRS,
        dpad: { initialDelay: 500 },
      });
      loader.load();

      expect(loader.getDpadConfig()).toEqual({ initialDelay: 500, repeatRate: 120 });
    });
  });

  // =========================================================================
  // Activity config
  // =========================================================================

  describe('getActivityTimeout', () => {
    it('returns default 5000ms when input-config has no activity section', () => {
      loader.load();
      expect(loader.getActivityTimeout()).toBe(5000);
    });

    it('returns activity timeout from input-config when present', () => {
      writeYaml('input-config.yaml', {
        workingDirectories: WORKING_DIRS,
        activity: { timeoutMs: 45000 },
      });
      loader.load();

      expect(loader.getActivityTimeout()).toBe(45000);
    });
  });

  describe('setActivityTimeout', () => {
    it('sets activity timeout and persists to input-config', () => {
      loader.load();
      loader.setActivityTimeout(60000);

      expect(loader.getActivityTimeout()).toBe(60000);

      const config = readYaml<any>('input-config.yaml');
      expect(config.activity?.timeoutMs).toBe(60000);
    });

    it('updates existing activity config', () => {
      writeYaml('input-config.yaml', {
        workingDirectories: WORKING_DIRS,
        activity: { timeoutMs: 45000 },
      });
      loader.load();

      loader.setActivityTimeout(15000);

      const config = readYaml<any>('input-config.yaml');
      expect(config.activity?.timeoutMs).toBe(15000);
    });
  });

  // =========================================================================
  // Scroll binding type
  // =========================================================================

  describe('scroll binding type', () => {
    it('can store and retrieve scroll bindings', () => {
      loader.load();
      loader.setBinding(DEFAULT_BINDING_PROFILE_ID, 'RightStickUp', { action: 'scroll', direction: 'up', lines: 3 } as any);
      loader.setBinding(DEFAULT_BINDING_PROFILE_ID, 'RightStickDown', { action: 'scroll', direction: 'down' } as any);

      const bindings = loader.getBindings(cliRef(loader, 'claude-code'))!;
      expect(bindings['RightStickUp']).toEqual({ action: 'scroll', direction: 'up', lines: 3 });
      expect(bindings['RightStickDown']).toEqual({ action: 'scroll', direction: 'down' });
    });

    it('persists scroll bindings to disk', () => {
      loader.load();
      loader.setBinding(DEFAULT_BINDING_PROFILE_ID, 'RightStickUp', { action: 'scroll', direction: 'up' } as any);

      // Reload from disk
      const freshLoader = new ConfigLoader(TEST_DIR);
      freshLoader.load();
      const bindings = freshLoader.getBindings(cliRef(freshLoader, 'claude-code'))!;
      expect(bindings['RightStickUp']).toEqual({ action: 'scroll', direction: 'up' });
    });
  });

  // =========================================================================
  // Haptic Feedback Setting
  // =========================================================================

  describe('hapticFeedback', () => {
    it('defaults to true when not present in settings.yaml', () => {
      // SETTINGS fixture has hapticFeedback: true
      loader.load();
      expect(loader.getHapticFeedback()).toBe(true);
    });

    it('reads hapticFeedback from settings.yaml when present', () => {
      writeYaml('settings.yaml', { hapticFeedback: false });
      loader.load();
      expect(loader.getHapticFeedback()).toBe(false);
    });

    it('setHapticFeedback persists to settings.yaml', () => {
      loader.load();
      loader.setHapticFeedback(false);

      const onDisk = readYaml<any>('settings.yaml');
      expect(onDisk.hapticFeedback).toBe(false);
    });

    it('setHapticFeedback round-trips through reload', () => {
      loader.load();
      loader.setHapticFeedback(false);

      // Create a fresh loader and reload
      const loader2 = new ConfigLoader(TEST_DIR);
      loader2.load();
      expect(loader2.getHapticFeedback()).toBe(false);
    });

    it('throws when called before load', () => {
      expect(() => loader.getHapticFeedback()).toThrow('Configuration not loaded');
    });
  });

  describe('operator config', () => {
    it('defaults to disabled with no CLI type, and round-trips through settings.yaml', () => {
      loader.load();
      expect(loader.getOperatorConfig()).toEqual({ enabled: false, cliType: '', compactEveryMinutes: 60, rules: '' });
      loader.setOperatorConfig({ enabled: true, cliType: 'uuid-1', compactEveryMinutes: 0 });
      expect(readYaml<any>('settings.yaml').operator).toEqual({ enabled: true, cliType: 'uuid-1', compactEveryMinutes: 0, rules: '' });
      const loader2 = new ConfigLoader(TEST_DIR);
      loader2.load();
      expect(loader2.getOperatorConfig()).toEqual({ enabled: true, cliType: 'uuid-1', compactEveryMinutes: 0, rules: '' });
    });

    it('round-trips multi-line user rules, trimming only the outer whitespace', () => {
      loader.load();
      loader.setOperatorConfig({ rules: '  Never message the build session.\nYou may read the gamepad terminal in full.\n\n' });
      const loader2 = new ConfigLoader(TEST_DIR);
      loader2.load();
      expect(loader2.getOperatorConfig().rules).toBe('Never message the build session.\nYou may read the gamepad terminal in full.');
    });

    it('falls back to 60 for an invalid compactEveryMinutes', () => {
      loader.load();
      loader.setOperatorConfig({ compactEveryMinutes: -5 });
      expect(loader.getOperatorConfig().compactEveryMinutes).toBe(60);
    });
  });

  describe('update check mode', () => {
    it('defaults to auto, and treats an unknown value as auto', () => {
      loader.load();
      expect(loader.getUpdateCheckMode()).toBe('auto');
      writeYaml('settings.yaml', { ...SETTINGS, updateCheck: 'sometimes' });
      const loader2 = new ConfigLoader(TEST_DIR);
      loader2.load();
      expect(loader2.getUpdateCheckMode()).toBe('auto');
    });

    it('manual round-trips through settings.yaml', () => {
      loader.load();
      loader.setUpdateCheckMode('manual');
      expect(readYaml<any>('settings.yaml').updateCheck).toBe('manual');
      const loader2 = new ConfigLoader(TEST_DIR);
      loader2.load();
      expect(loader2.getUpdateCheckMode()).toBe('manual');
    });
  });

  // =========================================================================
  // Sidebar preferences
  // =========================================================================

  describe('sidebar preferences', () => {
    it('getSidebarPrefs returns defaults when settings.yaml has no sidebar section', () => {
      loader.load();
      expect(loader.getSidebarPrefs()).toEqual({ width: 1280, height: undefined, x: undefined, y: undefined });
    });

    it('getSidebarPrefs reads saved values from settings.yaml', () => {
      writeYaml('settings.yaml', { sidebar: { width: 400 } });
      loader.load();
      expect(loader.getSidebarPrefs()).toMatchObject({ width: 400 });
    });

    it('setSidebarPrefs updates only width', () => {
      writeYaml('settings.yaml', { sidebar: { width: 320 } });
      loader.load();
      loader.setSidebarPrefs({ width: 400 });
      expect(loader.getSidebarPrefs()).toMatchObject({ width: 400 });
    });

    it('setSidebarPrefs persists to disk', () => {
      loader.load();
      loader.setSidebarPrefs({ width: 500 });

      const onDisk = readYaml<any>('settings.yaml');
      expect(onDisk.sidebar.width).toBe(500);
    });

    it('getSidebarPrefs fills missing fields from defaults', () => {
      writeYaml('settings.yaml', { sidebar: {} });
      loader.load();
      expect(loader.getSidebarPrefs()).toEqual({ width: 1280, height: undefined, x: undefined, y: undefined });
    });

    it('round-trips height, x, y through set/get', () => {
      loader.load();
      loader.setSidebarPrefs({ width: 1000, height: 600, x: 100, y: 50 });
      const prefs = loader.getSidebarPrefs();
      expect(prefs.height).toBe(600);
      expect(prefs.x).toBe(100);
      expect(prefs.y).toBe(50);
    });

    it('throws when called before load', () => {
      expect(() => loader.getSidebarPrefs()).toThrow('Configuration not loaded');
    });
  });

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

    it('lets an explicit bookmarked list replace the stored one', () => {
      loader.load();
      loader.addBookmarkedDir('X:\\coding\\old');
      loader.setSessionGroupPrefs({ order: [], collapsed: [], bookmarked: ['X:\\coding\\new'] });
      expect(loader.getSessionGroupPrefs().bookmarked).toEqual(['X:\\coding\\new']);
    });

    it('does not invent a bookmarked list for a user with none', () => {
      loader.load();
      loader.setSessionGroupPrefs({ order: [], collapsed: [] });
      expect(loader.getSessionGroupPrefs().bookmarked).toBeUndefined();
    });
  });

  // =========================================================================
  // Dock workspace persistence
  // =========================================================================

  describe('dock workspace persistence', () => {
    it('round-trips the renderer-owned layout through settings.yaml', () => {
      const layout = createDefaultLayout();
      loader.load();
      loader.setWorkspaceLayout(layout);

      expect(loader.getWorkspaceLayout()).toEqual(layout);
      expect(readYaml<any>('settings.yaml').workspaceLayout).toEqual(layout);
    });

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

    it('throws before configuration is loaded', () => {
      const unloaded = new ConfigLoader(TEST_DIR);
      expect(() => unloaded.getWorkspaceLayout()).toThrow('Configuration not loaded');
      expect(() => unloaded.setWorkspaceLayout(createDefaultLayout())).toThrow('Configuration not loaded');
    });
  });

  // =========================================================================
  // buildSpawnConfig (via getSpawnConfig)
  // =========================================================================

  describe('buildSpawnConfig', () => {
    it('builds spawn config with command', () => {
      writeYaml('cli-types.yaml', { test: { name: 'Test', spawnCommand: 'python' } });
      loader.load();
      expect(loader.getSpawnConfig(cliRef(loader, 'test'))).toEqual({ command: 'python', args: [] });
    });

    it('builds spawn config without command', () => {
      writeYaml('cli-types.yaml', { test: { name: 'Test', spawnCommand: '' } });
      loader.load();
      expect(loader.getSpawnConfig(cliRef(loader, 'test'))).toEqual({ command: '', args: [] });
    });
  });
});

// ============================================================================
// stickVirtualButtonName
// ============================================================================

describe('stickVirtualButtonName', () => {
  it('builds left stick up name', () => {
    expect(stickVirtualButtonName('left', 'up')).toBe('LeftStickUp');
  });

  it('builds right stick down name', () => {
    expect(stickVirtualButtonName('right', 'down')).toBe('RightStickDown');
  });

  it('builds left stick right name', () => {
    expect(stickVirtualButtonName('left', 'right')).toBe('LeftStickRight');
  });

  it('builds right stick left name', () => {
    expect(stickVirtualButtonName('right', 'left')).toBe('RightStickLeft');
  });
});

describe('STICK_VIRTUAL_BUTTONS', () => {
  it('contains exactly 8 virtual button names', () => {
    expect(STICK_VIRTUAL_BUTTONS).toHaveLength(8);
  });

  it('includes all 4 directions for each stick', () => {
    expect(STICK_VIRTUAL_BUTTONS).toContain('LeftStickUp');
    expect(STICK_VIRTUAL_BUTTONS).toContain('LeftStickDown');
    expect(STICK_VIRTUAL_BUTTONS).toContain('LeftStickLeft');
    expect(STICK_VIRTUAL_BUTTONS).toContain('LeftStickRight');
    expect(STICK_VIRTUAL_BUTTONS).toContain('RightStickUp');
    expect(STICK_VIRTUAL_BUTTONS).toContain('RightStickDown');
    expect(STICK_VIRTUAL_BUTTONS).toContain('RightStickLeft');
    expect(STICK_VIRTUAL_BUTTONS).toContain('RightStickRight');
  });
});

// ============================================================================
// slugify (standalone export)
// ============================================================================

import { slugify } from '../src/config/loader.js';
import {
  normalizeMcpPort,
  normalizeToolConfig,
  parseCliArgs,
  parseCommandTemplate,
  resolveEnvWithMode,
} from '../src/config/loader-helpers.js';

describe('slugify', () => {
  it('converts name to kebab-case slug', () => {
    expect(slugify('Claude Code')).toBe('claude-code');
  });

  it('handles special characters', () => {
    expect(slugify('My Tool (v2)')).toBe('my-tool-v2');
  });

  it('strips leading and trailing hyphens', () => {
    expect(slugify('--hello--')).toBe('hello');
  });

  it('handles already-kebab input', () => {
    expect(slugify('claude-code')).toBe('claude-code');
  });

  it('collapses multiple separators', () => {
    expect(slugify('a   b   c')).toBe('a-b-c');
  });

  it('handles empty string', () => {
    expect(slugify('')).toBe('');
  });
});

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
      auto: 'either' as const,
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
  it('parses CLI args and command templates outside ConfigLoader', () => {
    expect(parseCliArgs('codex --cd "X:\\coding\\My Project" --flag')).toEqual([
      'codex',
      '--cd',
      'X:\\coding\\My Project',
      '--flag',
    ]);
    expect(parseCommandTemplate('codex --full-auto')).toEqual({
      command: 'codex',
      args: ['--full-auto'],
    });
    expect(parseCommandTemplate('')).toEqual({ command: '', args: [] });
  });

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
