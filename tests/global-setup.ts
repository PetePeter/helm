/**
 * Runs once in Vitest's main process, before any worker starts: gives the run one temp folder and deletes it
 * when the process ends. See docs/build-and-test.md, "Test temp files".
 *
 * If this throws, Vitest runs no tests. That is intended: without it they would see the real TEMP and APPDATA.
 */

import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRunTempDir, pruneDeadRuns, TEST_RUNS_DIR_NAME } from './helpers/run-temp-dir.js';

export default async function setup(): Promise<void> {
  // A watch-mode restart comes through here again in the same process, which already owns its folder.
  if (process.env.HELM_TEST_RUN_DIR && process.env.HELM_TEST_RUN_DIR === tmpdir()) return;

  const root = join(resolve(tmpdir()), TEST_RUNS_DIR_NAME);
  const run = await createRunTempDir(root);

  // Not a returned teardown: Vitest calls those before it stops the workers, which may still hold files open.
  // Not an exit handler in the workers either: Vitest ends them with a signal, so theirs never runs.
  process.on('exit', () => {
    if (!run.remove()) console.warn(`[test temp] Still locked, the next run deletes it: ${run.dir}`);
  });

  const appData = join(run.dir, 'appdata');
  mkdirSync(appData);
  // Forked workers inherit this process's environment.
  Object.assign(process.env, {
    TEMP: run.dir, TMP: run.dir, TMPDIR: run.dir, APPDATA: appData, HELM_TEST_RUN_DIR: run.dir,
  });

  try {
    for (const dir of await pruneDeadRuns(root)) console.warn(`[test temp] Left by a killed run and still locked: ${dir}`);
  } catch (error) {
    // Somebody else's leftovers are no reason to fail this run.
    console.warn('[test temp] Could not clean up after earlier runs:', error);
  }
}
