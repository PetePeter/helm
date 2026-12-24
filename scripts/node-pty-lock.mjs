/**
 * Gets the lock of node-pty-lock.patch into the packaged app (Windows). See docs/build-and-test.md.
 *
 *   node scripts/node-pty-lock.mjs   before packaging: patch node-pty's source and have it compiled
 *   afterPack                        electron-builder's hook: refuse an app without the lock
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD = join('build', 'Release');
/** Compiled in by the patch. */
const LOCK = Buffer.from('helm-pty-lock-1');
/** The assert the patch removes; MSVC stores it as wide text. */
const NO_LOCK = Buffer.from('remove_pty_baton', 'utf16le');
/** conpty.cc of node-pty 1.1.0 with LF line ends, before and after the patch. */
const ORIGINAL = '52c893b689ab3210c0961e2a6aa805a82350003767b21069b164926b5becd4e2';
const PATCHED = 'a0102fbe263ee8d5bde0be4c827e75fa851f318f006f20e7659d29b5111fc5a5';

const withLf = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const hash = text => createHash('sha256').update(text).digest('hex');

export function hasLock(conptyNode) {
  if (!existsSync(conptyNode)) return false;
  const binary = readFileSync(conptyNode);
  return binary.includes(LOCK) && !binary.includes(NO_LOCK);
}

function patchSource(nodePty) {
  const source = join(nodePty, 'src', 'win', 'conpty.cc');
  const text = withLf(source);
  if (hash(text) === PATCHED) return;
  if (hash(text) !== ORIGINAL) {
    throw new Error(`${source} is not node-pty 1.1.0's. If this version has the lock itself, remove node-pty-lock; otherwise renew the patch.`);
  }
  writeFileSync(source, text);
  // Outside a repository git would look for one above; inside one, paths count from its root.
  execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], {
    cwd: nodePty, input: withLf(join(HERE, 'node-pty-lock.patch')), env: { ...process.env, GIT_DIR: join(nodePty, 'no-repository') },
  });
  if (hash(withLf(source)) !== PATCHED) throw new Error(`The lock patch did not give the expected ${source}`);
}

/** The compile first deletes the old build. Windows refuses to write a file that a running program has loaded. */
function refuseWhenInUse(folder) {
  for (const name of readdirSync(folder).filter(file => /\.(node|dll|exe)$/.test(file))) {
    try { closeSync(openSync(join(folder, name), 'r+')); }
    catch (error) {
      throw new Error(`Close the Helm that runs from this folder, then package again: ${join(folder, name)} is in use (${error.code}). Nothing was changed.`);
    }
  }
}

/** Returns whether the packaging will compile node-pty. */
export function prepareLock(nodePty) {
  const build = join(nodePty, BUILD);
  const compiled = hasLock(join(build, 'conpty.node'));
  if (!compiled && existsSync(build)) refuseWhenInUse(build);
  patchSource(nodePty);
  // With this marker @electron/rebuild keeps the build it finds, whatever the source says.
  if (!compiled) rmSync(join(build, '.forge-meta'), { force: true });
  return !compiled;
}

export function afterPack({ electronPlatformName, appOutDir }) {
  if (electronPlatformName !== 'win32') return;
  const conptyNode = join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty', BUILD, 'conpty.node');
  if (!hasLock(conptyNode)) throw new Error(`Not packaged: no terminal lock in ${conptyNode}`);
  console.log('  node-pty in the packaged app has the terminal lock');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.platform === 'win32') {
  try {
    const compiles = prepareLock(join(HERE, '..', 'node_modules', 'node-pty'));
    console.log(compiles ? 'node-pty: lock patched in, packaging compiles it' : 'node-pty: the compiled binary has the lock');
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}
