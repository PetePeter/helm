import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync } from 'fflate';
import { buildHelmConfigBackupRoots, ensureStartupConfigBackup } from '../src/electron/startup-config-backup.js';
import { migrateLegacyUserDataIfNeeded } from '../src/utils/app-paths.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'helm-home-resolver-'));
  tempDirs.push(path);
  return path;
}

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('shared legacy home resolver', () => {
  it('backs up and migrates the HOME override ahead of USERPROFILE', async () => {
    const root = tempDir();
    const appDataDir = join(root, 'appdata');
    const redirectedHome = join(root, 'redirected-home');
    const oldUserProfile = join(root, 'old-userprofile');
    const redirectedConfig = join(redirectedHome, 'Helm', 'config');
    mkdirSync(redirectedConfig, { recursive: true });
    writeFileSync(join(redirectedConfig, 'home.yaml'), 'from HOME\n');
    mkdirSync(join(oldUserProfile, 'Helm', 'config'), { recursive: true });
    writeFileSync(join(oldUserProfile, 'Helm', 'config', 'profile.yaml'), 'from USERPROFILE\n');
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;

    try {
      process.env.HOME = redirectedHome;
      process.env.USERPROFILE = oldUserProfile;
      const { resolveConfiguredHomeDirectory } = await import('../src/utils/helm-home-directory.js');
      const homeDir = resolveConfiguredHomeDirectory();
      expect(homeDir).toBe(redirectedHome);

      const roots = await buildHelmConfigBackupRoots({ appDataDir, homeDir });
      const backup = await ensureStartupConfigBackup({
        backupRoot: join(appDataDir, 'Helm-backups'),
        roots,
        version: '5.0.14',
        now: () => new Date('2026-12-22T12:00:00.000Z'),
        getFreeSpaceBytes: async () => 8 * 1024 ** 3,
      });
      const part = join(backup.backupDirectory!, 'Helm-config-backup-from-unknown-to-5.0.14-20261222T120000Z.zip');
      const entries = unzipSync(readFileSync(part));
      expect(Buffer.from(entries['legacy-home/Helm/config/home.yaml']!).toString('utf8')).toBe('from HOME\n');
      expect(entries['legacy-home/Helm/config/profile.yaml']).toBeUndefined();

      const migrated = migrateLegacyUserDataIfNeeded(appDataDir);
      expect(migrated).toContain('config');
      expect(existsSync(join(appDataDir, 'Helm', 'config', 'home.yaml'))).toBe(true);
      expect(existsSync(join(oldUserProfile, 'Helm', 'config', 'profile.yaml'))).toBe(true);
    } finally {
      setEnv('HOME', previousHome);
      setEnv('USERPROFILE', previousUserProfile);
    }
  });
});
