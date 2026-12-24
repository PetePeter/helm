/** node-pty publishes its macOS spawn-helper without the executable bit; without it no terminal can start. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node-pty';
// @ts-expect-error plain ESM script, no types
import { fixNodePtyPermissions } from '../../scripts/fix-node-pty-permissions.mjs';

const EXECUTABLE = 0o111;
let root: string;

function addPrebuild(name: string, file: string): string {
  const dir = join(root, 'prebuilds', name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, '');
  chmodSync(path, 0o644);
  return path;
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'helm-node-pty-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('fixNodePtyPermissions', () => {
  it.runIf(process.platform !== 'win32')('makes the helper of every macOS architecture executable, and nothing else', () => {
    const helpers = ['darwin-arm64', 'darwin-x64'].map(name => addPrebuild(name, 'spawn-helper'));
    const addon = addPrebuild('darwin-arm64', 'pty.node');

    expect(fixNodePtyPermissions(root, 'darwin').sort()).toEqual([...helpers].sort());

    for (const helper of helpers) expect(statSync(helper).mode & EXECUTABLE).toBe(EXECUTABLE);
    expect(statSync(addon).mode & EXECUTABLE).toBe(0);
  });

  it('does nothing on Windows', () => {
    const helper = addPrebuild('darwin-arm64', 'spawn-helper');
    const before = statSync(helper).mode;
    expect(fixNodePtyPermissions(root, 'win32')).toEqual([]);
    expect(statSync(helper).mode).toBe(before);
  });

  it('accepts a node-pty without prebuilds', () => {
    expect(fixNodePtyPermissions(root, 'darwin')).toEqual([]);
  });
});

it('the installed node-pty starts a process and returns its output', async () => {
  const pty = spawn(process.execPath, ['-e', 'console.log("pty-works")'], { cols: 80, rows: 24 });
  let output = '';
  pty.onData(data => { output += data; });
  await new Promise<void>(done => pty.onExit(() => done()));
  await expect.poll(() => output).toContain('pty-works');
}, 20_000);
