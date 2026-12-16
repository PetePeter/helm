/**
 * Every writable path resolves under the sandbox dir while a sandbox is active.
 * Real app-paths / persistence-paths / large-text writer against a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultAppDataBase,
  getConfigDir,
  getLogDir,
  getProfileConfigDir,
  getSessionDataDir,
  getTempDir,
  getUserDataDir,
} from '../../src/utils/app-paths.js';
import { configureElectronAppIdentity } from '../../src/electron/app-identity.js';
import { getGlobalPersistencePaths, getProfilePersistencePaths } from '../../src/session/persistence-paths.js';
import { writeLargeTextTempFile } from '../../src/session/large-text-temp-file.js';
import { activateSandbox, deactivateSandbox } from '../../src/utils/sandbox-state.js';
import {
  AMBIENT_HELM_ENV,
  isPathInside,
  prepareSandboxEnvironment,
  resolveSandboxContext,
  scrubAmbientHelmEnv,
} from '../../src/utils/sandbox.js';

let root: string;

function activate(extraArgs: string[] = []) {
  const realBase = join(root, 'real-appdata');
  const context = resolveSandboxContext({
    argv: ['electron', '.', `--sandbox=${join(root, 'box')}`, ...extraArgs],
    env: {},
    realAppDataBase: realBase,
  })!;
  activateSandbox(context);
  return { context, realBase };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-sandbox-paths-'));
});

afterEach(() => {
  deactivateSandbox();
  rmSync(root, { recursive: true, force: true });
});

describe('sandbox path resolution', () => {
  it('routes every no-arg app-path helper under the sandbox dir', () => {
    const { context } = activate();
    const resolved = [
      defaultAppDataBase(),
      getUserDataDir(),
      getConfigDir(''),
      getLogDir(''),
      getTempDir(''),
      getSessionDataDir(''),
      getProfileConfigDir('1'),
    ];
    for (const dir of resolved) expect(isPathInside(context.dir, dir), dir).toBe(true);
  });

  it('routes the module-level persistence constants\' source (global + profile files) under the sandbox', () => {
    const { context } = activate();
    const global = getGlobalPersistencePaths(getConfigDir(''));
    const profile = getProfilePersistencePaths(getProfileConfigDir('1'));
    for (const file of [...Object.values(global), ...Object.values(profile)]) {
      expect(isPathInside(context.dir, file), file).toBe(true);
    }
  });

  it('the Electron identity (userData, sessionData, logs) lands under the sandbox dir', () => {
    const { context } = activate();
    const paths: Record<string, string> = {};
    configureElectronAppIdentity(
      { setName: () => {}, setPath: (name, value) => { paths[name] = value; }, setAppLogsPath: value => { paths.logs = value; } },
      context.appDataBase,
    );
    for (const dir of Object.values(paths)) expect(isPathInside(context.dir, dir), dir).toBe(true);
    expect(Object.keys(paths).sort()).toEqual(['logs', 'sessionData', 'userData']);
  });

  it('large-text temp files (a direct APPDATA reader before this change) stay in the sandbox', () => {
    const { context } = activate();
    const written = writeLargeTextTempFile('x'.repeat(2000), 'handover');
    expect(isPathInside(context.dir, written)).toBe(true);
    expect(readFileSync(written, 'utf8')).toHaveLength(2000);
  });

  it('writes nothing under the real app-data base', () => {
    const { realBase } = activate();
    writeLargeTextTempFile('hello', 'probe');
    expect(existsSync(realBase)).toBe(false);
  });

  it('after deactivation resolution goes back to the platform base (no leak between instances)', () => {
    activate();
    deactivateSandbox();
    expect(defaultAppDataBase('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' })).toBe('C:\\Users\\u\\AppData\\Roaming');
  });
});

describe('sandbox process environment', () => {
  it('creates the skeleton and points TEMP/TMP at the sandbox', () => {
    const { context } = activate();
    const env: NodeJS.ProcessEnv = { TEMP: 'C:\\Users\\real\\Temp' };
    prepareSandboxEnvironment(context, env);
    expect(env.TEMP).toBe(context.tempDir);
    expect(env.TMP).toBe(context.tempDir);
    for (const dir of [context.appDataBase, context.tempDir, context.workspaceDir]) expect(existsSync(dir)).toBe(true);
  });

  it('scrubs the launching Helm session\'s credentials so they cannot leak into sandbox PTYs', () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\bin', KEEP_ME: '1' };
    for (const key of AMBIENT_HELM_ENV) env[key] = 'real-session-value';
    const removed = scrubAmbientHelmEnv(env);
    expect(removed.sort()).toEqual([...AMBIENT_HELM_ENV].sort());
    expect(env).toEqual({ PATH: 'C:\\bin', KEEP_ME: '1' });
  });
});
