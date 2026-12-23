/**
 * One temp folder per Vitest run: `<os.tmpdir()>/helm-tests/run-<8 hex>`.
 *
 * Everything here deletes folders in the user's TEMP, so each delete re-checks that its target is a real
 * directory named like a run, directly inside a real directory named `helm-tests`. Anything else is refused.
 */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { basename, isAbsolute, join, resolve } from 'node:path';

export const TEST_RUNS_DIR_NAME = 'helm-tests';

const RUN_ID = /^run-[0-9a-f]{8}$/;
const SOCKET_SUFFIX = '.sock';
const CREATE_ATTEMPTS = 5;
const PROBE_TIMEOUT_MS = 5000;

export interface RunTempDir {
  dir: string;
  /** Deletes the folder. False when something in it stayed locked. Synchronous: it runs in an 'exit' handler. */
  remove(): boolean;
}

/**
 * The name a live run holds. The OS drops it when the process dies, however it dies, so unlike a process id
 * it can neither be reused by a stranger nor outlive its run.
 */
export function livenessAddress(root: string, runId: string): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\helm-tests-${runId}` : join(root, runId + SOCKET_SUFFIX);
}

export async function createRunTempDir(root: string): Promise<RunTempDir> {
  assertRunsRoot(root);
  for (let attempt = 1; ; attempt++) {
    const runId = `run-${randomBytes(4).toString('hex')}`;
    try {
      mkdirSync(root, { recursive: true });
      assertRunsRoot(root);
      // Name first, folder second: a folder without a listener means a dead run.
      const server = await listen(livenessAddress(root, runId));
      try {
        const dir = join(root, runId);
        mkdirSync(dir);
        return { dir, remove: () => removeRun(root, runId) };
      } catch (error) {
        server.close();
        throw error;
      }
    } catch (error) {
      // ENOENT/EACCES: another run just removed the empty root. EADDRINUSE/EEXIST: the id is taken.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= CREATE_ATTEMPTS || !['ENOENT', 'EACCES', 'EADDRINUSE', 'EEXIST'].includes(code)) throw error;
    }
  }
}

/** Deletes what killed runs left behind. Returns the folders that are still locked. */
export async function pruneDeadRuns(root: string): Promise<string[]> {
  assertRunsRoot(root);
  const runIds = new Set(listDir(root).map((name) => name.endsWith(SOCKET_SUFFIX) ? name.slice(0, -SOCKET_SUFFIX.length) : name));
  const stuck: string[] = [];
  for (const runId of runIds) {
    if (!RUN_ID.test(runId) || isLinkOrFile(join(root, runId))) continue;
    if (await isRunAlive(root, runId)) continue;
    // One try: the next run comes by again, and a start must not wait for somebody else's locked file.
    if (!removeRun(root, runId, 1)) stuck.push(join(root, runId));
  }
  return stuck;
}

export function removeRun(root: string, runId: string, attempts = 10): boolean {
  assertRunsRoot(root);
  if (!RUN_ID.test(runId)) throw new Error(`Not a test run id: "${runId}"`);
  const dir = join(root, runId);
  if (isLinkOrFile(dir)) throw new Error(`Refusing to delete a link or a file: ${dir}`);

  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      if (attempt >= attempts) return false;
      // Windows keeps a file locked for a moment after its process died.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  try { if (process.platform !== 'win32') unlinkSync(livenessAddress(root, runId)); } catch { /* already gone */ }
  // Not recursive on purpose: it fails, as it should, while another run is in there.
  try { rmdirSync(root); } catch { /* not empty */ }
  return true;
}

/** Only a definite "nobody is there" counts as dead; every doubt keeps the folder. */
function isRunAlive(root: string, runId: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(livenessAddress(root, runId));
    const finish = (alive: boolean): void => { socket.destroy(); done(alive); };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(true));
    socket.once('connect', () => finish(true));
    socket.on('error', (error: NodeJS.ErrnoException) => finish(error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED'));
  });
}

function listen(address: string): Promise<Server> {
  return new Promise((done, fail) => {
    const server = createServer((socket) => {
      socket.on('error', () => { /* a prober that hung up */ });
      socket.destroy();
    });
    server.once('error', fail);
    // unref: holding the name must not keep a finished run open.
    server.listen(address, () => { server.unref(); done(server); });
  });
}

function assertRunsRoot(root: string): void {
  if (!isAbsolute(root) || resolve(root) !== root || basename(root) !== TEST_RUNS_DIR_NAME) {
    throw new Error(`Not a test runs folder: "${root}"`);
  }
  if (isLinkOrFile(root)) throw new Error(`Test runs folder is a link or a file: ${root}`);
}

/** True for symlinks, Windows junctions and plain files. */
function isLinkOrFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isDirectory();
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
