// Sandbox path guard — the ONE place that decides whether two paths name the same place.
//
// Plain .mjs on purpose (precedent: session/global-persistence-paths.mjs): the TypeScript app AND the launcher
// script (scripts/sandbox.mjs, which runs before any build exists) import it, so they cannot drift. Node
// built-ins only — it must stay loadable before the logger (see sandbox-bootstrap.ts).
//
// Why not just compare strings: `\\?\C:\x`, `\\localhost\C$\x`, an 8.3 short name and a junction are all the
// same directory as `C:\x`. A lexical guard waves every one of them through.

import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import * as path from 'node:path';

/** The app's data folder under the app-data base. Mirrors APP_NAME in app-paths.ts (pinned by a test). */
export const HELM_DIR_NAME = 'Helm';

/** Mirrors `defaultAppDataBase` in app-paths.ts, without the sandbox override: the REAL install's base. */
export function realAppDataBase(platform = process.platform, env = process.env) {
  const home = env.HOME || env.USERPROFILE || '.';
  switch (platform) {
    case 'win32':
      return env.APPDATA || path.join(home, 'AppData', 'Roaming');
    case 'darwin':
      return path.join(home, 'Library', 'Application Support');
    default:
      return env.XDG_CONFIG_HOME || path.join(home, '.config');
  }
}

function localMachineNames() {
  return ['localhost', '127.0.0.1', '::1', hostname().toLowerCase()];
}

/**
 * Collapse the Windows spellings of a LOCAL path to the drive form: `\\?\C:\x`, `\\.\C:\x`,
 * `\\?\UNC\server\share`, and the administrative share of this machine (`\\localhost\C$\x`). A genuinely
 * remote share is left alone. Pure string work — safe to call on any platform.
 */
export function canonicalizeWindowsPath(input, localNames = localMachineNames()) {
  let p = String(input);
  let match = /^\\\\\?\\UNC\\(.*)$/i.exec(p);
  if (match) p = `\\\\${match[1]}`;
  else if ((match = /^\\\\[?.]\\(.*)$/.exec(p))) p = match[1];
  match = /^\\\\([^\\]+)\\([A-Za-z])\$(?:\\(.*))?$/.exec(p);
  if (match && localNames.includes(match[1].toLowerCase())) p = `${match[2]}:\\${match[3] ?? ''}`;
  return p;
}

/** Resolve symlinks/junctions/8.3 names on the part of the path that EXISTS; keep the rest as written. */
export function resolveThroughLinks(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** The real, comparable location of a path: Windows spellings collapsed, links followed. */
export function canonicalPath(target, platform = process.platform) {
  const windows = platform === 'win32';
  let p = windows ? canonicalizeWindowsPath(target) : String(target);
  p = resolveThroughLinks(p);
  return windows ? canonicalizeWindowsPath(p) : p;
}

/** True when `candidate` is `root` itself or lies below it. Lexical: canonicalise both sides first. */
export function isPathInside(root, candidate, caseInsensitive = process.platform === 'win32') {
  const norm = (p) => (caseInsensitive ? path.resolve(p).toLowerCase() : path.resolve(p));
  const relative = path.relative(norm(root), norm(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** True when either path is, contains or leads into the other — by REAL location. */
export function pathsOverlap(a, b) {
  const [ca, cb] = [canonicalPath(a), canonicalPath(b)];
  return isPathInside(ca, cb) || isPathInside(cb, ca);
}

/**
 * The sandbox may never be, contain, or live inside the real Helm data dir (however it is spelled or
 * reached), or be a drive root. Turns the worst misconfiguration into a refused launch.
 */
export function assertSafeSandboxDir(dir, realBase) {
  const resolved = canonicalPath(dir);
  if (path.parse(resolved).root === resolved) throw new Error(`Refusing sandbox dir "${dir}": it is a filesystem root`);
  const realHelmDir = path.join(realBase, HELM_DIR_NAME);
  if (pathsOverlap(realHelmDir, resolved)) {
    throw new Error(`Refusing sandbox dir "${dir}": it overlaps the real Helm data dir (${realHelmDir})`);
  }
}

/** Marks a sandbox made with --mock-clis (tools/mock-cli), for good. Beside the folders it is about, so it outlives them. */
export const MOCK_SANDBOX_MARKER = 'mock-clis.json';

export function isMockSandbox(sandboxDir) {
  return lstatSync(path.join(sandboxDir, MOCK_SANDBOX_MARKER), { throwIfNoEntry: false }) !== undefined;
}

/** Where a sandbox keeps its CLI types. */
export function sandboxCliTypesFile(sandboxDir) {
  return path.join(sandboxDir, 'appdata', HELM_DIR_NAME, 'profiles', '1', 'config', 'cli-types.yaml');
}

/** The home folder of a mock sandbox: it uses this one, so neither Helm nor a mock looks into the real CLI folders. */
export function mockHomeDir(sandboxDir) { return path.join(sandboxDir, 'mock-cli', 'home'); }

/** The user's home as the OS knows it. Unlike os.homedir() it ignores the environment, which a mock sandbox changes. */
export function realHomeDir() { return userInfo().homedir; }

/** Refuse a folder that is, contains or lies in a real CLI folder (~/.claude, ~/.codex-work, …), by real location. */
export function assertOutsideRealCliFolders(target, home = realHomeDir()) {
  const [realHome, resolved] = [canonicalPath(home), canonicalPath(target)];
  const below = isPathInside(realHome, resolved) ? path.relative(realHome, resolved) : '';
  const linked = ['.claude', '.codex', '.copilot'].some(name => pathsOverlap(path.join(home, name), target));
  if (linked || isPathInside(resolved, realHome) || /^\.(claude|codex|copilot)/i.test(below)) {
    throw new Error(`Refusing "${target}": it overlaps a real CLI folder in ${home}`);
  }
}

/** A symbolic link or junction, or a file that has a second name (hard link): writing to it changes another place. */
function isLink(target) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  return stat !== undefined && (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1));
}

/** Refuse a path below `root` that passes through a link: writing there would land wherever the link points. */
export function assertNoLinksBelow(root, target) {
  if (!isPathInside(root, target)) throw new Error(`Refusing "${target}": it is outside ${root}`);
  let current = path.resolve(root);
  for (const part of path.relative(current, path.resolve(target)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (isLink(current)) throw new Error(`Refusing "${target}": "${current}" is a link`);
  }
}

/** Refuse any link among the places a mock sandbox is written to: its mock folders, its CLI types and its marker. */
export function assertNoLinksInMockSandbox(sandboxDir) {
  const mocks = path.join(sandboxDir, 'mock-cli');
  for (const target of [path.join(sandboxDir, MOCK_SANDBOX_MARKER), sandboxCliTypesFile(sandboxDir), mocks]) assertNoLinksBelow(sandboxDir, target);
  if (!lstatSync(mocks, { throwIfNoEntry: false })) return;
  for (const entry of readdirSync(mocks, { recursive: true, withFileTypes: true })) {
    const found = path.join(entry.parentPath, entry.name);
    if (isLink(found)) throw new Error(`Refusing "${sandboxDir}": "${found}" is a link`);
  }
}

/**
 * Every start of a mock sandbox, by the script or directly, goes through here. Returns its home folder, made again
 * when missing. Without its CLI types Helm would fall back to the shipped, real ones, so that start is refused.
 */
export function prepareMockSandbox(sandboxDir) {
  assertNoLinksInMockSandbox(sandboxDir);
  if (!lstatSync(sandboxCliTypesFile(sandboxDir), { throwIfNoEntry: false })) {
    throw new Error(`Refusing "${sandboxDir}": its mock CLI types are missing; start it with --mock-clis`);
  }
  const home = mockHomeDir(sandboxDir);
  mkdirSync(home, { recursive: true });
  return home;
}

/** A directory the user lets sandbox sessions use must not expose the real Helm data dir either. */
export function assertSafeAllowDir(dir, realBase) {
  const realHelmDir = path.join(realBase, HELM_DIR_NAME);
  if (pathsOverlap(realHelmDir, dir)) {
    throw new Error(`Refusing --sandbox-allow-dir "${dir}": it overlaps the real Helm data dir (${realHelmDir})`);
  }
}
