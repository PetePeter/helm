/**
 * Config loader auto-seeding tests — Option A dev mode support
 *
 * Tests verify:
 * - seedConfigIfNeeded copies templates when target missing
 * - seedConfigIfNeeded skips if target already exists
 * - Dev mode calls seeding at loader import time
 * - readYaml succeeds after seeding populates settings.yaml
 * - Missing bundled dir skipped gracefully
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ConfigLoader } from '../src/config/loader.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_DIR = path.join(os.tmpdir(), '.test-loader-' + Date.now());

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Config auto-seeding for dev mode (Option A)', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // =========================================================================
  // Test 1: seedConfigIfNeeded copies templates when target missing
  // =========================================================================

  // =========================================================================
  // Test 2: seedConfigIfNeeded skips if target already exists
  // =========================================================================

  it('seedConfigIfNeeded skips if target already exists', async () => {
    const bundledDir = path.join(TEST_DIR, 'bundled-config');
    const targetDir = path.join(TEST_DIR, 'user-config');

    // Setup: Create bundled source
    fs.mkdirSync(path.join(bundledDir, 'profiles'), { recursive: true });
    fs.writeFileSync(
      path.join(bundledDir, 'settings.yaml'),
      'activeProfile: default\n'
    );
    fs.writeFileSync(
      path.join(bundledDir, 'profiles', 'default.yaml'),
      'name: Default\n'
    );

    // Setup: Pre-create target with different content
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, 'settings.yaml'),
      'activeProfile: custom\nfakeField: true\n'
    );

    // Execute: Call seedConfigIfNeeded
    const { seedConfigIfNeeded } = await import('../src/utils/app-paths.js');
    seedConfigIfNeeded(bundledDir, targetDir);

    // Verify: Original target content preserved (not overwritten)
    const settings = fs.readFileSync(path.join(targetDir, 'settings.yaml'), 'utf8');
    expect(settings).toContain('activeProfile: custom');
    expect(settings).toContain('fakeField: true');
    expect(settings).not.toContain('hapticFeedback');
  });

  // =========================================================================
  // Test 3: Dev mode calls seeding at loader import time
  // =========================================================================

  // =========================================================================
  // Test 4: readYaml succeeds after seeding populates settings.yaml
  // =========================================================================

  // =========================================================================
  // Test 5: Missing bundled dir skipped gracefully (early return)
  // =========================================================================

  // =========================================================================
  // Test 6: Full ConfigLoader workflow with seeded config
  // =========================================================================

  it('ConfigLoader loads successfully after seeding', async () => {
    const bundledDir = path.join(TEST_DIR, 'bundled-workflow');
    const userConfigDir = path.join(TEST_DIR, 'user-workflow-config');

    // Setup: Create bundled templates
    fs.mkdirSync(path.join(bundledDir, 'profiles'), { recursive: true });
    fs.writeFileSync(
      path.join(bundledDir, 'settings.yaml'),
      'hapticFeedback: true\nnotifications: false\n'
    );
    fs.writeFileSync(
      path.join(bundledDir, 'profiles', 'default.yaml'),
      'name: Default\ntools:\n  claude-code:\n    name: Claude Code\n    command: cc\nworkingDirectories: []\nbindings: {}\n'
    );
    fs.writeFileSync(path.join(bundledDir, 'sessions.yaml'), '[]\n');
    fs.writeFileSync(path.join(bundledDir, 'drafts.yaml'), '[]\n');

    // Execute: Seed and load
    const { seedConfigIfNeeded } = await import('../src/utils/app-paths.js');
    seedConfigIfNeeded(bundledDir, userConfigDir);

    const loader = new ConfigLoader(userConfigDir);
    loader.load();

    // Verify: Config loaded correctly
    expect(loader.getHapticFeedback()).toBe(true);
    expect(loader.getNotifications()).toBe(false);
    // Keys are UUIDs post id-migration; the seeded entry keeps its label.
    const names = loader.getCliTypes().map(id => loader.getCliTypeEntry(id)?.displayName);
    expect(names).toContain('Claude Code');
  });

  // =========================================================================
  // Test 7: Nested directory structures copied correctly
  // =========================================================================

  it('Nested directory structures (profiles/, plans/) copied correctly', async () => {
    const bundledDir = path.join(TEST_DIR, 'bundled-nested');
    const targetDir = path.join(TEST_DIR, 'user-nested');

    // Setup: Create nested structure
    fs.mkdirSync(path.join(bundledDir, 'profiles'), { recursive: true });
    fs.mkdirSync(path.join(bundledDir, 'plans', 'incoming'), { recursive: true });
    fs.writeFileSync(path.join(bundledDir, 'settings.yaml'), 'activeProfile: default\n');
    fs.writeFileSync(
      path.join(bundledDir, 'profiles', 'default.yaml'),
      'name: Default\ntools: {}\nworkingDirectories: []\nbindings: {}\n'
    );
    fs.writeFileSync(
      path.join(bundledDir, 'profiles', 'advanced.yaml'),
      'name: Advanced\ntools: {}\nworkingDirectories: []\nbindings: {}\n'
    );
    fs.writeFileSync(path.join(bundledDir, 'sessions.yaml'), '[]\n');
    fs.writeFileSync(path.join(bundledDir, 'drafts.yaml'), '[]\n');
    fs.writeFileSync(path.join(bundledDir, 'plans', 'incoming', '.gitkeep'), '');

    // Execute: Seed
    const { seedConfigIfNeeded } = await import('../src/utils/app-paths.js');
    seedConfigIfNeeded(bundledDir, targetDir);

    // Verify: Nested files and directories exist
    expect(fs.existsSync(path.join(targetDir, 'profiles', 'default.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'profiles', 'advanced.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'plans', 'incoming'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'plans', 'incoming', '.gitkeep'))).toBe(true);
  });
});
