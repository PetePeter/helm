import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs script, no declarations
import { afterPack, prepareLock } from '../../scripts/node-pty-lock.mjs';

const INSTALLED = resolve('node_modules/node-pty');
const UNLOCKED = Buffer.from('MZ remove_pty_baton(baton->id)', 'utf16le');
const LOCKED = Buffer.from('MZ helm-pty-lock-1');

let root: string;
let nodePty: string;
let source: string;
let release: string;
let marker: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-pty-lock-'));
  nodePty = join(root, 'node-pty');
  source = join(nodePty, 'src', 'win', 'conpty.cc');
  release = join(nodePty, 'build', 'Release');
  marker = join(release, '.forge-meta');
  mkdirSync(join(nodePty, 'src', 'win'), { recursive: true });
  mkdirSync(release, { recursive: true });
  // The checkout's own copy is already patched once a packaging ran there.
  writeFileSync(source, readFileSync(join(INSTALLED, 'src', 'win', 'conpty.cc'), 'utf8').replaceAll('\r\n', '\n'));
  if (readFileSync(source, 'utf8').includes('helm-pty-lock')) {
    execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-R', '-'], {
      cwd: nodePty, input: readFileSync('scripts/node-pty-lock.patch', 'utf8').replaceAll('\r\n', '\n'),
      env: { ...process.env, GIT_DIR: join(root, 'none') },
    });
  }
  writeFileSync(join(release, 'conpty.node'), UNLOCKED);
  writeFileSync(marker, 'x64--145');
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

describe('prepareLock', () => {
  it('patches the 1.1.0 source and has an unlocked build compiled again, also when run twice', () => {
    expect(prepareLock(nodePty)).toBe(true);
    const patched = readFileSync(source, 'utf8');
    expect(patched).toContain('std::mutex ptyHandlesMutex');
    expect(existsSync(marker)).toBe(false);

    expect(prepareLock(nodePty)).toBe(true);
    expect(readFileSync(source, 'utf8')).toBe(patched);
  });

  it('keeps a build that has the lock, so a release does not compile for nothing', () => {
    writeFileSync(join(release, 'conpty.node'), LOCKED);
    expect(prepareLock(nodePty)).toBe(false);
    expect(existsSync(marker)).toBe(true);
    // A new Electron version still compiles, from this source.
    expect(readFileSync(source, 'utf8')).toContain('helm-pty-lock-1');
  });

  it('stops at a source it does not know', () => {
    writeFileSync(source, `${readFileSync(source, 'utf8')}// 1.1.1\n`);
    expect(() => prepareLock(nodePty)).toThrow(/not node-pty 1\.1\.0/);
    expect(existsSync(marker)).toBe(true);
  });

  it.runIf(process.platform === 'win32')('changes nothing while a running program has the binary loaded', async () => {
    const before = readFileSync(source, 'utf8');
    copyFileSync(join(INSTALLED, 'prebuilds', `win32-${process.arch}`, 'conpty.node'), join(release, 'conpty.node'));
    const helm = spawn(process.execPath, ['-e', 'require(process.argv[1]); console.log("loaded"); setInterval(() => {}, 1000)', join(release, 'conpty.node')]);
    try {
      await new Promise((done, fail) => { helm.stdout.once('data', done); helm.once('exit', () => fail(new Error('not loaded'))); });
      expect(() => prepareLock(nodePty)).toThrow(/Close the Helm that runs from this folder/);
      expect(readFileSync(source, 'utf8')).toBe(before);
      expect(existsSync(marker)).toBe(true);
    } finally {
      const gone = new Promise(done => helm.once('close', done));
      helm.kill();
      await gone;
    }
  });
});

describe('afterPack', () => {
  const pack = (binary?: Buffer) => {
    const packed = join(root, 'app', 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty');
    // The prebuilt file ships too, and never has the lock.
    cpSync(release, join(packed, 'prebuilds', 'win32-x64'), { recursive: true });
    if (binary) {
      mkdirSync(join(packed, 'build', 'Release'), { recursive: true });
      writeFileSync(join(packed, 'build', 'Release', 'conpty.node'), binary);
    }
    return () => afterPack({ electronPlatformName: 'win32', appOutDir: join(root, 'app') });
  };

  it('accepts a packaged app only when its own binary has the lock', () => {
    expect(pack()).toThrow(/no terminal lock/);
    expect(pack(Buffer.alloc(0))).toThrow(/no terminal lock/);
    expect(pack(UNLOCKED)).toThrow(/no terminal lock/);
    expect(pack(LOCKED)).not.toThrow();
  });
});
