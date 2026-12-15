/**
 * Sandbox activation: which launches are sandboxes, where they live, and which
 * dirs they refuse. Pure resolution — real module, no mocks.
 */
import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import {
  SANDBOX_SERVICES,
  assertSafeSandboxDir,
  isPathInside,
  resolveSandboxContext,
  sanitizeSandboxName,
} from '../../src/utils/sandbox.js';

const REAL_BASE = resolve('C:/Users/someone/AppData/Roaming');
const ENV = { LOCALAPPDATA: resolve('C:/Users/someone/AppData/Local') } as NodeJS.ProcessEnv;

function resolveWith(argv: string[], env: NodeJS.ProcessEnv = ENV) {
  return resolveSandboxContext({ argv: ['electron.exe', '.', ...argv], env, realAppDataBase: REAL_BASE, platform: 'win32', cwd: resolve('C:/work') });
}

describe('sandbox activation', () => {
  it('a normal launch is not a sandbox', () => {
    expect(resolveWith([])).toBeNull();
    expect(resolveWith(['--startup-delay=3000'])).toBeNull();
  });

  it('--sandbox defaults to %LOCALAPPDATA%\\helm-sandbox\\default', () => {
    const ctx = resolveWith(['--sandbox'])!;
    expect(ctx.name).toBe('default');
    expect(ctx.dir).toBe(join(ENV.LOCALAPPDATA!, 'helm-sandbox', 'default'));
  });

  it('--sandbox-name picks the default dir name', () => {
    const ctx = resolveWith(['--sandbox', '--sandbox-name=ux review'])!;
    expect(ctx.name).toBe('ux-review');
    expect(ctx.dir).toBe(join(ENV.LOCALAPPDATA!, 'helm-sandbox', 'ux-review'));
  });

  it('--sandbox=<dir> uses that dir and names the sandbox after it', () => {
    const ctx = resolveWith(['--sandbox=D:/scratch/my-box'])!;
    expect(ctx.dir).toBe(resolve('D:/scratch/my-box'));
    expect(ctx.name).toBe('my-box');
  });

  it('HELM_SANDBOX_DIR activates it without a flag', () => {
    const ctx = resolveWith([], { ...ENV, HELM_SANDBOX_DIR: 'D:/envbox', HELM_SANDBOX_NAME: 'agent' })!;
    expect(ctx.dir).toBe(resolve('D:/envbox'));
    expect(ctx.name).toBe('agent');
  });

  it('ANY --sandbox-* flag activates it, so a lone --sandbox-seed fails safe into a sandbox', () => {
    expect(resolveWith(['--sandbox-seed'])).not.toBeNull();
    expect(resolveWith(['--sandbox-port=47650'])).not.toBeNull();
  });

  it('keeps all writable roots under the sandbox dir', () => {
    const ctx = resolveWith(['--sandbox=D:/box'])!;
    for (const dir of [ctx.appDataBase, ctx.tempDir, ctx.workspaceDir]) {
      expect(isPathInside(ctx.dir, dir)).toBe(true);
    }
  });

  it('all optional services are off unless re-enabled by flag', () => {
    expect([...resolveWith(['--sandbox'])!.enabledServices]).toEqual([]);
    const ctx = resolveWith(['--sandbox', '--sandbox-enable=scheduler,mqtt'])!;
    expect([...ctx.enabledServices].sort()).toEqual(['mqtt', 'scheduler']);
    expect(SANDBOX_SERVICES).toEqual(expect.arrayContaining(['mobile-lan', 'fleet', 'scheduler', 'mqtt', 'updater', 'voice']));
  });

  it('--sandbox-mobile enables ONLY the LAN phone bridge, bound to loopback, with no BLE service to enable', () => {
    const ctx = resolveWith(['--sandbox', '--sandbox-mobile'])!;
    expect([...ctx.enabledServices]).toEqual(['mobile-lan']);
    expect(ctx.mobileHost).toBe('127.0.0.1');
    expect(SANDBOX_SERVICES as readonly string[]).not.toContain('mobile');
    expect(() => resolveWith(['--sandbox', '--sandbox-enable=ble'])).toThrow(/Unknown --sandbox-enable/);
  });

  it('the phone bridge only leaves the machine when --sandbox-mobile-host says so', () => {
    expect(resolveWith(['--sandbox'])!.mobileHost).toBe('127.0.0.1');
    const ctx = resolveWith(['--sandbox', '--sandbox-mobile', '--sandbox-mobile-host=0.0.0.0', '--sandbox-mobile-port=47710'])!;
    expect([ctx.mobileHost, ctx.mobilePort]).toEqual(['0.0.0.0', 47710]);
  });

  it('rejects an unknown service rather than silently ignoring a typo', () => {
    expect(() => resolveWith(['--sandbox', '--sandbox-enable=mobil'])).toThrow(/Unknown --sandbox-enable/);
  });

  it('collects --sandbox-allow-dir (repeatable) and HELM_SANDBOX_ALLOW_DIRS', () => {
    const ctx = resolveWith(
      ['--sandbox', '--sandbox-allow-dir=D:/repos/a', '--sandbox-allow-dir=D:/repos/b'],
      { ...ENV, HELM_SANDBOX_ALLOW_DIRS: 'D:/repos/c' },
    )!;
    expect(ctx.allowDirs).toEqual([resolve('D:/repos/a'), resolve('D:/repos/b'), resolve('D:/repos/c')]);
  });

  it('--sandbox-seed seeds, --sandbox-reseed seeds and forces', () => {
    expect(resolveWith(['--sandbox'])!.seed).toBe(false);
    const seed = resolveWith(['--sandbox', '--sandbox-seed'])!;
    expect([seed.seed, seed.reseed]).toEqual([true, false]);
    const reseed = resolveWith(['--sandbox', '--sandbox-reseed'])!;
    expect([reseed.seed, reseed.reseed]).toEqual([true, true]);
  });
});

describe('sandbox dir safety', () => {
  it('refuses a sandbox dir that is, contains or lives inside the real Helm data dir', () => {
    const realHelm = join(REAL_BASE, 'Helm');
    expect(() => resolveWith([`--sandbox=${realHelm}`])).toThrow(/overlaps the real Helm data dir/);
    expect(() => resolveWith([`--sandbox=${join(realHelm, 'sandbox')}`])).toThrow(/overlaps/);
    expect(() => resolveWith([`--sandbox=${REAL_BASE}`])).toThrow(/overlaps/);
  });

  it('refuses a drive root', () => {
    expect(() => assertSafeSandboxDir('C:\\', REAL_BASE)).toThrow(/filesystem root/);
  });

  it('a sibling that merely shares a name prefix is not "inside"', () => {
    expect(isPathInside('C:/a/Helm', 'C:/a/Helm-sandbox')).toBe(false);
    expect(isPathInside('C:/a/Helm', 'C:/a/Helm/x')).toBe(true);
  });

  it('sanitises names to a safe path segment', () => {
    expect(sanitizeSandboxName('../../evil name')).toBe('evil-name');
    expect(sanitizeSandboxName('***')).toBe('default');
    expect(sanitizeSandboxName('a'.repeat(80))).toHaveLength(32);
  });
});
