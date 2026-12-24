/**
 * Sandbox activation: which launches are sandboxes, where they live, and which
 * dirs they refuse. Pure resolution — real module, no mocks.
 */
import { describe, expect, it } from 'vitest';
import { join, parse, resolve } from 'node:path';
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
  it('--sandbox=<dir> uses that dir and names the sandbox after it', () => {
    const ctx = resolveWith([`--sandbox=${resolve('D:/scratch/my-box')}`])!;
    expect(ctx.dir).toBe(resolve('D:/scratch/my-box'));
    expect(ctx.name).toBe('my-box');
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
      ['--sandbox', `--sandbox-allow-dir=${resolve('/repos/a')}`, `--sandbox-allow-dir=${resolve('/repos/b')}`],
      { ...ENV, HELM_SANDBOX_ALLOW_DIRS: resolve('/repos/c') },
    )!;
    expect(ctx.allowDirs).toEqual([resolve('/repos/a'), resolve('/repos/b'), resolve('/repos/c')]);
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
    expect(() => assertSafeSandboxDir(parse(REAL_BASE).root, REAL_BASE)).toThrow(/filesystem root/);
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
