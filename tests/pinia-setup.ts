/**
 * Global test setup — initialises Pinia before each test so that store
 * access from reactive state shims (and future Vue component tests) works.
 */

import { beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

// The run folder comes from tests/global-setup.ts, which also deletes it. Without it this file would write to
// the real TEMP and leave its folder there.
if (!process.env.HELM_TEST_RUN_DIR) throw new Error('tests/global-setup.ts did not run');

// Production persistence resolves beneath the platform app-data base
// (APPDATA on Windows, $HOME/Library/Application Support on macOS,
// XDG_CONFIG_HOME on Linux). Point every one of them at a disposable directory
// before any test module is imported, so tests never touch a developer's live
// Helm state. Each test file gets its own.
// realpath: macOS tmpdir sits behind the /var symlink, which symlink-refusing storage rejects.
const testAppData = realpathSync(mkdtempSync(join(process.env.HELM_TEST_RUN_DIR, 'appdata-')));
process.env.APPDATA = testAppData;
process.env.XDG_CONFIG_HOME = testAppData;
process.env.HOME = testAppData;
// os.homedir() on Windows reads USERPROFILE, not HOME: name the CLI login folders Helm writes into explicitly.
process.env.CODEX_HOME = join(testAppData, '.codex');

beforeEach(() => {
  setActivePinia(createPinia());
});
