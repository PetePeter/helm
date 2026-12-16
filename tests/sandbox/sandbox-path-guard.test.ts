/**
 * The sandbox-vs-real-data-dir guard must compare REAL locations, not spellings: `\\?\` prefixes, local UNC
 * admin shares, 8.3 short names and junctions all name the same directory as the plain path. The launcher
 * applies the same guard before it writes anything (shared module, so it cannot drift).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain ESM script, no types
import { resolveDir, start } from '../../scripts/sandbox.mjs';
import { defaultAppDataBase } from '../../src/utils/app-paths.js';
import {
  assertSafeAllowDir,
  assertSafeSandboxDir,
  canonicalPath,
  canonicalizeWindowsPath,
  realAppDataBase,
} from '../../src/utils/sandbox-path-guard.mjs';
import { isDirAllowedInSandbox, resolveSandboxContext } from '../../src/utils/sandbox.js';

const onWindows = process.platform === 'win32';
let root: string;
let realBase: string;
let realHelm: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'helm-sandbox-pathguard-')));
  realBase = join(root, 'Roaming');
  realHelm = join(realBase, 'Helm');
  mkdirSync(realHelm, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('canonicalizeWindowsPath', () => {
  it('collapses every Windows spelling of a local path to the drive form', () => {
    expect(canonicalizeWindowsPath('\\\\?\\C:\\Users\\u\\AppData\\Roaming\\Helm')).toBe('C:\\Users\\u\\AppData\\Roaming\\Helm');
    expect(canonicalizeWindowsPath('\\\\.\\C:\\x')).toBe('C:\\x');
    expect(canonicalizeWindowsPath('\\\\localhost\\C$\\Users\\u')).toBe('C:\\Users\\u');
    expect(canonicalizeWindowsPath('\\\\127.0.0.1\\d$\\box')).toBe('d:\\box');
    expect(canonicalizeWindowsPath(`\\\\${hostname()}\\C$\\Users`)).toBe('C:\\Users');
    expect(canonicalizeWindowsPath('\\\\?\\UNC\\server\\share\\x')).toBe('\\\\server\\share\\x');
  });

  it('leaves ordinary and genuinely remote paths alone', () => {
    expect(canonicalizeWindowsPath('C:\\plain\\path')).toBe('C:\\plain\\path');
    expect(canonicalizeWindowsPath('\\\\fileserver\\C$\\x')).toBe('\\\\fileserver\\C$\\x');
    expect(canonicalizeWindowsPath('/usr/local/box')).toBe('/usr/local/box');
  });
});

describe('assertSafeSandboxDir compares real locations', () => {
  it('refuses the plain, the \\\\?\\-prefixed and the local-UNC spelling of the real data dir (Windows)', () => {
    if (!onWindows) return;
    expect(() => assertSafeSandboxDir(realHelm, realBase)).toThrow(/overlaps/);
    expect(() => assertSafeSandboxDir(`\\\\?\\${realHelm}`, realBase)).toThrow(/overlaps/);
    const unc = `\\\\localhost\\${realHelm[0]}$${realHelm.slice(2)}`;
    expect(() => assertSafeSandboxDir(join(unc, 'sandbox'), realBase)).toThrow(/overlaps/);
  });

  it('refuses a junction that leads into the real data dir, even for a dir that does not exist yet', () => {
    const link = join(root, 'innocent-looking');
    symlinkSync(realHelm, link, 'junction');
    expect(() => assertSafeSandboxDir(link, realBase)).toThrow(/overlaps/);
    expect(() => assertSafeSandboxDir(join(link, 'not', 'created', 'yet'), realBase)).toThrow(/overlaps/);
  });

  it('refuses the 8.3 short-name spelling of the real data dir (Windows, when short names exist)', () => {
    if (!onWindows) return;
    const short = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${realHelm}').ShortPath`], { encoding: 'utf8' }).trim();
    if (!short || short.toLowerCase() === realHelm.toLowerCase()) return; // 8.3 generation is off on this volume
    expect(() => assertSafeSandboxDir(short, realBase)).toThrow(/overlaps/);
  });

  it('still accepts a genuinely separate dir', () => {
    expect(() => assertSafeSandboxDir(join(root, 'box'), realBase)).not.toThrow();
  });
});

describe('--sandbox-allow-dir is checked against the real data dir too', () => {
  const ctx = (allow: string) => resolveSandboxContext({
    argv: ['electron', '.', `--sandbox=${join(root, 'box')}`, `--sandbox-allow-dir=${allow}`], env: {}, realAppDataBase: realBase,
  });

  it('refuses an allowed dir that is, contains or leads into the real data dir', () => {
    expect(() => ctx(realHelm)).toThrow(/real Helm data dir/);
    expect(() => ctx(join(realHelm, 'profiles'))).toThrow(/real Helm data dir/);
    expect(() => ctx(realBase)).toThrow(/real Helm data dir/);
    const link = join(root, 'allow-link');
    symlinkSync(realHelm, link, 'junction');
    expect(() => ctx(link)).toThrow(/real Helm data dir/);
  });

  it('accepts a normal repo dir', () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    expect(() => assertSafeAllowDir(repo, realBase)).not.toThrow();
    expect(ctx(repo)?.allowDirs).toHaveLength(1);
  });
});

describe('the session dir guard compares real locations too', () => {
  it('a prefixed spelling of a path under the sandbox is allowed, one outside it is not (Windows)', () => {
    if (!onWindows) return;
    const context = resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: realBase })!;
    mkdirSync(context.workspaceDir, { recursive: true });
    const outside = join(root, 'repo');
    mkdirSync(outside);
    expect(isDirAllowedInSandbox(context, `\\\\?\\${context.workspaceDir}`)).toBe(true);
    expect(isDirAllowedInSandbox(context, `\\\\?\\${outside}`)).toBe(false);
    expect(canonicalPath(`\\\\?\\${outside}`)).toBe(canonicalPath(outside));
  });
});

describe('realAppDataBase mirrors defaultAppDataBase', () => {
  it('agrees on every platform', () => {
    const env = { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', HOME: '/home/u', USERPROFILE: 'C:\\Users\\u', XDG_CONFIG_HOME: '/home/u/.xdg' };
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(realAppDataBase(platform, env), platform).toBe(defaultAppDataBase(platform, env));
    }
    expect(realAppDataBase('linux', { HOME: '/home/u' })).toBe(defaultAppDataBase('linux', { HOME: '/home/u' }));
  });
});

describe('the launcher applies the guard before it writes anything', () => {
  const saved = process.env.APPDATA;
  afterEach(() => { process.env.APPDATA = saved; });

  it('resolveDir refuses a dir inside the real data dir', () => {
    expect(() => resolveDir({ dir: join(realHelm, 'sandbox') }, { APPDATA: realBase }, 'win32')).toThrow(/overlaps/);
  });

  it('start refuses it and leaves the directory exactly as it was', async () => {
    process.env.APPDATA = realBase;
    const target = join(realHelm, 'config');
    mkdirSync(target, { recursive: true });
    const before = readdirSync(target);
    const code = await start({ flags: { dir: target, 'no-build': true } });
    expect(code).not.toBe(0);
    expect(readdirSync(target)).toEqual(before);
    expect(existsSync(join(target, 'sandbox.pid'))).toBe(false);
  });
});
