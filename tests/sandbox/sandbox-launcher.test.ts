/**
 * scripts/sandbox.mjs decides the sandbox dir and the Electron argv before the app
 * exists, so its idea of the default dir must match src/utils/sandbox.ts exactly —
 * a divergence would have `status`/`stop` look in a different dir than the app wrote.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error plain ESM script, no types
import { buildSandboxArgs, commandLineMatchesSandbox, defaultSandboxDir, parseArgs, resolveDir, sandboxLaunchEnv, shouldBuild } from '../../scripts/sandbox.mjs';
import { resolveSandboxContext } from '../../src/utils/sandbox.js';

const ENV = { LOCALAPPDATA: resolve('C:/Users/u/AppData/Local') } as NodeJS.ProcessEnv;

describe('sandbox launcher', () => {
  it('agrees with the app on the default sandbox dir for every name', () => {
    for (const name of ['default', 'ux-review', 'a b/c', 'x'.repeat(50)]) {
      const fromApp = resolveSandboxContext({
        argv: ['electron', '.', '--sandbox', `--sandbox-name=${name}`], env: ENV,
        realAppDataBase: resolve('C:/Users/u/AppData/Roaming'), platform: 'win32',
      })!;
      expect(defaultSandboxDir(name, ENV, 'win32'), name).toBe(fromApp.dir);
    }
  });

  it('seeds only a dir that was never seeded, and never after --no-seed', () => {
    const base = { dir: 'D:/box', allowDirs: [] as string[] };
    expect(buildSandboxArgs({ ...base, flags: {} }, false)).toContain('--sandbox-seed');
    expect(buildSandboxArgs({ ...base, flags: {} }, true)).not.toContain('--sandbox-seed');
    expect(buildSandboxArgs({ ...base, flags: { 'no-seed': true } }, false)).not.toContain('--sandbox-seed');
  });

  it('forwards the isolation flags to the app', () => {
    const parsed = parseArgs(['start', '--debug-port=9333', '--enable=scheduler', '--allow-dir=D:/repos/a', '--allow-dir=D:/repos/b', '--reseed']);
    const args = buildSandboxArgs({ dir: 'D:/box', flags: parsed.flags, allowDirs: parsed.allowDirs }, true);
    expect(args).toEqual([
      '--sandbox=D:/box', '--sandbox-reseed', '--sandbox-debug-port=9333', '--sandbox-enable=scheduler',
      `--sandbox-allow-dir=${resolve('D:/repos/a')}`, `--sandbox-allow-dir=${resolve('D:/repos/b')}`,
    ]);
    // ...and the app accepts exactly what the launcher produces.
    const ctx = resolveSandboxContext({ argv: ['electron', '.', ...args], env: {}, realAppDataBase: resolve('C:/real') })!;
    expect(ctx.reseed).toBe(true);
    expect(ctx.debugPort).toBe(9333);
    expect([...ctx.enabledServices]).toEqual(['scheduler']);
    expect(ctx.allowDirs).toHaveLength(2);
  });

  it('resolves the dir from --dir, HELM_SANDBOX_DIR or the default, in that order', () => {
    expect(resolveDir({ dir: 'D:/a' }, { HELM_SANDBOX_DIR: 'D:/b' }, 'win32')).toBe(resolve('D:/a'));
    expect(resolveDir({}, { HELM_SANDBOX_DIR: 'D:/b' }, 'win32')).toBe(resolve('D:/b'));
    expect(resolveDir({ name: 'n' }, ENV, 'win32')).toBe(join(ENV.LOCALAPPDATA!, 'helm-sandbox', 'n'));
  });

  it('starts the app with the sandbox temp folder and nothing of the launching session', () => {
    const root = mkdtempSync(join(tmpdir(), 'helm-launch-env-'));
    try {
      const dir = join(root, 'box');
      const outer = {
        Temp: 'outer', TMP: 'outer', tmpdir: 'outer', HELM_TMP: 'outer', Helm_Session_Id: 'outer', HELM_MCP_TOKEN: 'outer',
        ELECTRON_RUN_AS_NODE: '1', Path: 'C:/bin', HELM_SANDBOX_NAME: 'kept',
      };
      const env = sandboxLaunchEnv(dir, outer, 'win32');
      const tmp = join(dir, 'tmp');
      expect(env).toEqual({ TEMP: tmp, TMP: tmp, TMPDIR: tmp, Path: 'C:/bin', HELM_SANDBOX_NAME: 'kept' });
      expect(existsSync(tmp)).toBe(true);
      // The same folder the app picks for itself once it runs.
      expect(resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${dir}`], env: {}, realAppDataBase: resolve('C:/real') })!.tempDir).toBe(tmp);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('forwards the phone-bridge flags and the app accepts them', () => {
    const parsed = parseArgs(['start', '--mobile', '--mobile-host=0.0.0.0', '--mobile-port=47710']);
    const args = buildSandboxArgs({ dir: 'D:/box', flags: parsed.flags, allowDirs: [] }, true);
    expect(args).toEqual(['--sandbox=D:/box', '--sandbox-mobile', '--sandbox-mobile-host=0.0.0.0', '--sandbox-mobile-port=47710']);
    const ctx = resolveSandboxContext({ argv: ['electron', '.', ...args], env: {}, realAppDataBase: resolve('C:/real') })!;
    expect([...ctx.enabledServices, ctx.mobileHost, ctx.mobilePort]).toEqual(['mobile-lan', '0.0.0.0', 47710]);
  });

  it('only treats a process as THIS sandbox when its command line carries --sandbox=<this dir>', () => {
    const dir = 'C:\\Users\\u\\AppData\\Local\\helm-sandbox\\e2e';
    const mine = `electron.exe X:\\repo --sandbox=${dir} --sandbox-name=e2e --sandbox-debug-port=9333`;
    expect(commandLineMatchesSandbox(mine, dir)).toBe(true);
    expect(commandLineMatchesSandbox(`electron.exe X:\\repo --sandbox="${dir}"`, dir.toLowerCase())).toBe(true);
    // The REAL Helm (no --sandbox), another sandbox, a recycled pid running something else, and no command line at all:
    expect(commandLineMatchesSandbox('electron.exe X:\\repo', dir)).toBe(false);
    expect(commandLineMatchesSandbox(mine, dir.replace('e2e', 'other'))).toBe(false);
    expect(commandLineMatchesSandbox('notepad.exe', dir)).toBe(false);
    expect(commandLineMatchesSandbox('', dir)).toBe(false);
  });

  it('does NOT build by default: a build writes dist/ in the checkout, which a live dev Helm may be loading', () => {
    expect(shouldBuild({}, true)).toBe(false);
    expect(shouldBuild(parseArgs(['start']).flags, true)).toBe(false);
  });

  it('builds only on --build, or when there is nothing built to launch', () => {
    expect(shouldBuild(parseArgs(['start', '--build']).flags, true)).toBe(true);
    expect(shouldBuild({}, false)).toBe(true);
  });
});
