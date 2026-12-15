/**
 * Sandbox bootstrap — MUST be the first import of `main.ts`.
 *
 * ES modules evaluate in import order, and the logger computes its log directory
 * and `persistence-paths` its global file paths at import time. Activating the
 * sandbox here, as a side effect of being imported first, is what makes every
 * one of those module-level constants resolve under the sandbox dir instead of
 * the real app-data dir. `tests/sandbox-bootstrap-order.test.ts` pins the order.
 *
 * Imports are restricted to leaf modules for the same reason (see sandbox.ts).
 */

import { defaultAppDataBase } from '../utils/app-paths.js';
import { activateSandbox } from '../utils/sandbox-state.js';
import { prepareSandboxEnvironment, resolveSandboxContext, scrubAmbientHelmEnv } from '../utils/sandbox.js';

// Captured before activation: afterwards defaultAppDataBase() answers with the sandbox.
const realAppDataBase = defaultAppDataBase();

try {
  const context = resolveSandboxContext({ argv: process.argv, env: process.env, realAppDataBase });
  if (context) {
    activateSandbox(context);
    // A sandbox launched from a Helm session would otherwise inherit that session's
    // MCP token and hook URL, and hand them to every PTY it spawns.
    scrubAmbientHelmEnv(process.env);
    prepareSandboxEnvironment(context, process.env);
  }
} catch (error) {
  // Fail closed: a sandbox request that cannot be honoured must not fall through
  // to starting the real instance.
  process.stderr.write(`[sandbox] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}

export {};
