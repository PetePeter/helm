import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRunTempDir, livenessAddress, pruneDeadRuns, removeRun, TEST_RUNS_DIR_NAME,
} from './helpers/run-temp-dir.js';

const DEAD = 'run-0000dead';
/** A socket path may take only 104 bytes on macOS, which a folder inside this run's own temp folder exceeds. */
const SHORT_TMP = process.platform === 'win32' ? tmpdir() : realpathSync('/tmp');

let base: string;
let root: string;
let outside: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  base = mkdtempSync(join(SHORT_TMP, 'run-temp-'));
  root = join(base, TEST_RUNS_DIR_NAME);
  outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeRun(runId: string): string {
  const dir = join(root, runId);
  mkdirSync(join(dir, 'nested'), { recursive: true });
  writeFileSync(join(dir, 'nested', 'file.txt'), 'x');
  return dir;
}

/** A separate process, as only a real death makes the OS drop what it held. */
async function startNode(script: string, ...args: string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', script, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  await once(child.stdout!, 'data');
  return child;
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

describe('own run', () => {
  it('is removed with read-only files in it, and the empty root goes too', async () => {
    const run = await createRunTempDir(root);
    const file = join(run.dir, 'read-only.txt');
    writeFileSync(file, 'x');
    chmodSync(file, 0o444);

    expect(run.remove()).toBe(true);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });

  it('leaves the root while another run is in it', async () => {
    const first = await createRunTempDir(root);
    const second = await createRunTempDir(root);

    first.remove();

    expect(existsSync(first.dir)).toBe(false);
    expect(existsSync(second.dir)).toBe(true);
    second.remove();
  });

  it.runIf(process.platform === 'win32')('reports a locked folder instead of throwing', async () => {
    const dir = makeRun(DEAD);
    // Windows refuses to delete the working directory of a live process.
    const child = await startNode('process.chdir(process.argv[1]); console.log("in"); setInterval(() => {}, 1000)', join(dir, 'nested'));

    expect(removeRun(root, DEAD, 2)).toBe(false);
    expect(await pruneDeadRuns(root)).toEqual([dir]);

    await kill(child);
    expect(removeRun(root, DEAD)).toBe(true);
  });
});

describe('pruning', () => {
  it('keeps a run while its process lives and removes it once the process was killed', async () => {
    mkdirSync(root);
    const child = await startNode(
      'require("net").createServer().listen(process.argv[1], () => console.log("up"))', livenessAddress(root, DEAD));
    const dir = makeRun(DEAD);

    await pruneDeadRuns(root);
    expect(existsSync(dir)).toBe(true);

    await kill(child);
    await pruneDeadRuns(root);
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps every name that is not a run id', async () => {
    const names = ['P-1-by-hand', 'run-', 'run-0000DEAD', 'run-0000dead1', 'run-0000dead-x'];
    names.forEach(makeRun);
    makeRun(DEAD);

    await pruneDeadRuns(root);

    expect(readdirSync(root).sort()).toEqual([...names].sort());
  });

  it('does not follow a link inside a run, nor one that is named like a run', async () => {
    const dir = makeRun(DEAD);
    symlinkSync(outside, join(dir, 'link'), 'junction');
    symlinkSync(outside, join(root, 'run-00001111'), 'junction');

    await pruneDeadRuns(root);

    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(root)).toEqual(['run-00001111']);
    expect(readdirSync(outside)).toEqual(['keep.txt']);
  });
});

describe('refusals', () => {
  it('refuses an empty, relative, unnormalised or wrong root', async () => {
    makeRun(DEAD);
    for (const bad of ['', TEST_RUNS_DIR_NAME, join('..', TEST_RUNS_DIR_NAME), `${root}/../${TEST_RUNS_DIR_NAME}`, base, tmpdir()]) {
      expect(() => removeRun(bad, DEAD), bad).toThrow(/Not a test runs folder/);
      await expect(pruneDeadRuns(bad), bad).rejects.toThrow(/Not a test runs folder/);
      await expect(createRunTempDir(bad), bad).rejects.toThrow(/Not a test runs folder/);
    }
    expect(existsSync(join(root, DEAD))).toBe(true);
  });

  it('refuses a root that is a link', async () => {
    mkdirSync(join(outside, DEAD));
    symlinkSync(outside, root, 'junction');

    expect(() => removeRun(root, DEAD)).toThrow(/is a link/);
    await expect(pruneDeadRuns(root)).rejects.toThrow(/is a link/);
    await expect(createRunTempDir(root)).rejects.toThrow(/is a link/);
    expect(existsSync(join(outside, DEAD))).toBe(true);
  });

  it('refuses a target that is no run id or is a link', () => {
    mkdirSync(root);
    symlinkSync(outside, join(root, DEAD), 'junction');

    for (const bad of ['', '.', '..', '../outside', `${DEAD}/..`]) {
      expect(() => removeRun(root, bad), bad).toThrow(/Not a test run id/);
    }
    expect(() => removeRun(root, DEAD)).toThrow(/Refusing to delete a link/);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });
});
