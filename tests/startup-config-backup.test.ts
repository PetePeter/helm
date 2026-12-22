import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { startRuntimeAfterGate } from '../src/electron/startup-gate-lifecycle.js';
import {
  cleanupStalePendingBackupSets,
  retainCompleteBackupSets,
} from '../src/electron/startup-config-backup-storage.js';
import { writeZipPart } from '../src/electron/startup-config-backup-zip.js';
import {
  buildHelmConfigBackupRoots,
  getHelmConfigBackupDirectory,
  didStartupConfigBackupContain,
  ensureStartupConfigBackup,
  verifyZipPart,
} from '../src/electron/startup-config-backup.js';
import type { StartupConfigBackupOptions } from '../src/electron/startup-config-backup.js';
import type { StartupConfigBackupDependencies } from '../src/electron/startup-config-backup-types.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'helm-p3020-'));
  tempDirs.push(path);
  return path;
}

function file(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function backupOptions(
  root: string,
  version: string,
  sourceRoots: StartupConfigBackupOptions['roots'],
  extra: Partial<StartupConfigBackupOptions> = {},
): StartupConfigBackupOptions {
  return {
    backupRoot: join(root, 'Helm-backups'),
    roots: sourceRoots,
    version,
    now: () => new Date('2026-12-22T12:00:00.000Z'),
    retryDelayMs: 0,
    getFreeSpaceBytes: async () => 32 * 1024 ** 3,
    ...extra,
  };
}

function backupZipFiles(backupDirectory: string): string[] {
  return readdirSync(backupDirectory)
    .filter(name => name.endsWith('.zip'))
    .map(name => join(backupDirectory, name))
    .sort();
}

async function expectRuntimeNotStarted(signal: AbortSignal): Promise<void> {
  let runtimeStarts = 0;
  await expect(startRuntimeAfterGate(async () => {
    runtimeStarts++;
    return { waitForStartupWindow: async () => undefined };
  }, signal, () => undefined)).rejects.toMatchObject({ name: 'AbortError' });
  expect(runtimeStarts).toBe(0);
}

function backupSetDirectories(backupRoot: string): string[] {
  return readdirSync(backupRoot)
    .filter(name => name.startsWith('Helm-config-backup-from-'))
    .filter(name => lstatSync(join(backupRoot, name)).isDirectory())
    .map(name => join(backupRoot, name));
}

function readBackupEntries(backupDirectory: string): Record<string, Uint8Array> {
  const entries: Record<string, Uint8Array> = {};
  for (const archivePath of backupZipFiles(backupDirectory)) {
    Object.assign(entries, unzipSync(readFileSync(archivePath)));
  }
  return entries;
}

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('startup config backup', () => {
  it('backs up all profile files byte-for-byte before a changed version starts', async () => {
    const root = tempDir();
    const globalConfig = join(root, 'Helm', 'config');
    const firstProfile = join(root, 'Helm', 'profiles', '1', 'config');
    const secondProfile = join(root, 'Helm', 'profiles', '2', 'config');
    const globalFile = join(globalConfig, 'settings.yaml');
    const planFile = join(firstProfile, 'plans', 'P-2993.json');
    const secondFile = join(secondProfile, 'mess', 'journal.jsonl');
    const restorePoint = join(globalConfig, 'restore-points', 'old.zip');
    file(globalFile, Buffer.from([0, 1, 2, 255]));
    file(planFile, '{"oldPlanField":"kept in backup"}\n');
    file(secondFile, '{"oldProfileData":true}\n');
    file(restorePoint, 'excluded restore point');
    const oldBytes = [globalFile, planFile, secondFile].map(path => readFileSync(path));
    const roots = await buildHelmConfigBackupRoots({ appDataDir: root });
    const options = backupOptions(root, '5.0.14', roots);

    const result = await ensureStartupConfigBackup(options);

    expect(result.backupCreated).toBe(true);
    expect(didStartupConfigBackupContain()).toBe(true);
    const previousCwd = process.cwd();
    process.chdir(firstProfile);
    try {
      expect(didStartupConfigBackupContain('')).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
    expect(didStartupConfigBackupContain(secondProfile)).toBe(true);
    expect(didStartupConfigBackupContain(join(root, 'outside'))).toBe(false);
    const complete = JSON.parse(readFileSync(join(result.backupDirectory!, 'COMPLETE.json'), 'utf8'));
    expect(complete.parts).toEqual(backupZipFiles(result.backupDirectory!).map(path => basename(path)));
    expect(complete.partSizes).toEqual(Object.fromEntries(complete.parts.map((name: string) => [
      name,
      readFileSync(join(result.backupDirectory!, name)).length,
    ])));
    const entries = readBackupEntries(result.backupDirectory!);
    expect(Buffer.from(entries['Helm/config/settings.yaml']!)).toEqual(oldBytes[0]);
    expect(Buffer.from(entries['Helm/profiles/1/config/plans/P-2993.json']!)).toEqual(oldBytes[1]);
    expect(Buffer.from(entries['Helm/profiles/2/config/mess/journal.jsonl']!)).toEqual(oldBytes[2]);
    expect(entries['Helm/config/restore-points/old.zip']).toBeUndefined();
    expect(JSON.parse(Buffer.from(entries['backup-manifest.json']!).toString('utf8')).parts).toHaveLength(1);
  });

  it('uses one timestamp for the set directory and its manifest across a second boundary', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'settings\n');
    let calls = 0;
    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ], {
      now: () => {
        calls++;
        return calls === 1
          ? new Date('2026-12-22T12:00:59.900Z')
          : new Date('2026-12-22T12:01:00.100Z');
      },
    }));
    const base = basename(result.backupDirectory!);
    const complete = JSON.parse(readFileSync(join(result.backupDirectory!, 'COMPLETE.json'), 'utf8'));
    const manifest = JSON.parse(Buffer.from(readBackupEntries(result.backupDirectory!)['backup-manifest.json']!).toString('utf8'));
    const stampInDirectory = base.match(/-(\d{8}T\d{6}Z)(?:-\d+)?$/)?.[1];
    const stampInManifest = complete.createdAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

    expect(stampInDirectory).toBe(stampInManifest);
    expect(manifest.createdAt).toBe(complete.createdAt);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('includes a collision suffix in both the set directory and its ZIP part names', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'settings\n');
    const backupRoot = join(root, 'Helm-backups');
    const reservedBase = 'Helm-config-backup-from-unknown-to-5.0.14-20261222T120000Z';
    file(join(backupRoot, reservedBase, 'reserved.txt'), 'keep the existing directory');

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]));
    const base = basename(result.backupDirectory!);
    const complete = JSON.parse(readFileSync(join(result.backupDirectory!, 'COMPLETE.json'), 'utf8'));
    const manifest = JSON.parse(Buffer.from(readBackupEntries(result.backupDirectory!)['backup-manifest.json']!).toString('utf8'));

    expect(base).toBe(`${reservedBase}-1`);
    expect(complete.parts).toEqual([`${base}.zip`]);
    expect(manifest.parts).toEqual(complete.parts);
    await retainCompleteBackupSets(backupRoot, 1);
    expect(existsSync(join(result.backupDirectory!, 'COMPLETE.json'))).toBe(true);
    expect(existsSync(join(backupRoot, reservedBase, 'reserved.txt'))).toBe(true);
  });

  it('includes only config roots and leaves logs, temp, session data, and Electron caches out', async () => {
    const appDataDir = join(tempDir(), 'appdata');
    file(join(appDataDir, 'Helm', 'config', 'settings.yaml'), 'kept config');
    file(join(appDataDir, 'Helm', 'logs', 'combined.log'), 'excluded log');
    file(join(appDataDir, 'Helm', 'tmp', 'draft.txt'), 'excluded temp');
    file(join(appDataDir, 'Helm', 'session-data', 'Cookies'), 'excluded session data');
    file(join(appDataDir, 'Helm', 'Cache', 'cache.bin'), 'excluded cache');
    const roots = await buildHelmConfigBackupRoots({ appDataDir });

    const result = await ensureStartupConfigBackup(backupOptions(appDataDir, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);

    expect(Object.keys(entries)).toEqual(['Helm/config/', 'Helm/config/settings.yaml', 'backup-manifest.json']);
  });

  it('backs up the default app-data Helm config under its own archive prefix when bases differ', async () => {
    const root = tempDir();
    const electronAppData = join(root, 'electron-app-data');
    const defaultAppData = join(root, 'default-app-data');
    file(join(electronAppData, 'Helm', 'config', 'settings.yaml'), 'electron config');
    file(join(defaultAppData, 'Helm', 'config', 'peer-secrets.json'), 'peer secret fixture');
    file(join(defaultAppData, 'Helm', 'profiles', '2', 'config', 'settings.yaml'), 'default profile');
    const roots = await buildHelmConfigBackupRoots({
      appDataDir: electronAppData,
      defaultAppDataBase: defaultAppData,
    });

    const result = await ensureStartupConfigBackup(backupOptions(electronAppData, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);

    expect(roots.map(rootEntry => rootEntry.archivePath)).toContain('default-app-data/Helm/config');
    expect(Buffer.from(entries['Helm/config/settings.yaml']!).toString('utf8')).toBe('electron config');
    expect(Buffer.from(entries['default-app-data/Helm/config/peer-secrets.json']!).toString('utf8'))
      .toBe('peer secret fixture');
    expect(Buffer.from(entries['default-app-data/Helm/profiles/2/config/settings.yaml']!).toString('utf8'))
      .toBe('default profile');
  });

  it('does not add duplicate default app-data roots when resolved bases match', async () => {
    const appDataDir = join(tempDir(), 'appdata');
    file(join(appDataDir, 'Helm', 'config', 'settings.yaml'), 'settings');
    const ordinaryRoots = await buildHelmConfigBackupRoots({ appDataDir });
    const sameBaseSpelling = process.platform === 'win32' ? appDataDir.toLowerCase() : appDataDir;
    const rootsWithDefaultBase = await buildHelmConfigBackupRoots({
      appDataDir,
      defaultAppDataBase: sameBaseSpelling,
    });

    expect(rootsWithDefaultBase).toEqual(ordinaryRoots);
  });

  it('does not add the default app-data Helm root again as a legacy home root', async () => {
    const root = tempDir();
    const appDataDir = join(root, 'electron-app-data');
    const defaultAppDataBase = join(root, 'default-app-data');
    file(join(defaultAppDataBase, 'Helm', 'config', 'settings.yaml'), 'default settings');

    const roots = await buildHelmConfigBackupRoots({
      appDataDir,
      defaultAppDataBase,
      homeDir: defaultAppDataBase,
    });
    const defaultHelmConfig = join(defaultAppDataBase, 'Helm', 'config');
    const matchingRoots = roots.filter(rootEntry => rootEntry.path === defaultHelmConfig);

    expect(matchingRoots).toHaveLength(1);
    expect(matchingRoots[0]).toMatchObject({
      path: defaultHelmConfig,
      archivePath: 'default-app-data/Helm/config',
    });
  });

  it('records a clean first install without making a zip and skips a same-version restart', async () => {
    const root = tempDir();
    const emptyConfig = join(root, 'Helm', 'config');
    mkdirSync(emptyConfig, { recursive: true });
    const roots = [{ path: emptyConfig, archivePath: 'Helm/config', excludeRestorePoints: true }];
    const options = backupOptions(root, '5.0.14', roots);

    const first = await ensureStartupConfigBackup(options);
    file(join(emptyConfig, 'settings.yaml'), 'seeded after first startup\n');
    const second = await ensureStartupConfigBackup(options);

    expect(first.backupCreated).toBe(false);
    expect(second.backupCreated).toBe(false);
    expect(existsSync(join(root, 'Helm-backups', 'last-version.json'))).toBe(true);
    expect(readdirSync(join(root, 'Helm-backups')).some(name => name.endsWith('.zip'))).toBe(false);
    expect(didStartupConfigBackupContain()).toBe(false);
  });

  it('backs up when a legacy version marker is missing, and also backs up after a downgrade', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const configFile = join(config, 'settings.yaml');
    file(configFile, 'version-one\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];

    const missing = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    file(configFile, 'version-two\n');
    const downgraded = await ensureStartupConfigBackup(backupOptions(root, '5.0.10', roots, {
      now: () => new Date('2026-12-22T12:01:00.000Z'),
    }));

    expect(missing.backupCreated).toBe(true);
    expect(downgraded.backupCreated).toBe(true);
    expect(Buffer.from(readBackupEntries(missing.backupDirectory!)['Helm/config/settings.yaml']!).toString('utf8')).toBe('version-one\n');
    expect(Buffer.from(readBackupEntries(downgraded.backupDirectory!)['Helm/config/settings.yaml']!).toString('utf8')).toBe('version-two\n');
    expect(readdirSync(join(root, 'Helm-backups')).filter(name => name.startsWith('Helm-config-backup-')).length).toBe(2);
  });

  it('keeps only the five newest complete sets and leaves unrelated files alone', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'settings\n');
    file(join(root, 'Helm-backups', 'notes.txt'), 'leave this alone');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    const versions = ['5.0.10', '5.0.11', '5.0.12', '5.0.13', '5.0.14', '5.0.15'];

    for (let index = 0; index < versions.length; index++) {
      await ensureStartupConfigBackup(backupOptions(root, versions[index]!, roots, {
        now: () => new Date(Date.UTC(2026, 11, 22, 12, index, 0)),
      }));
    }

    expect(readdirSync(join(root, 'Helm-backups')).filter(name => name.startsWith('Helm-config-backup-')).length).toBe(5);
    expect(readFileSync(join(root, 'Helm-backups', 'notes.txt'), 'utf8')).toBe('leave this alone');
  });

  it('records links without following them and lists the target in the zip manifest', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const outside = join(root, 'outside');
    mkdirSync(config, { recursive: true });
    file(join(outside, 'private.txt'), 'must not be read');
    const linkPath = join(config, 'linked-folder');
    symlinkSync(outside, linkPath, 'junction');

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]));

    const entries = readBackupEntries(result.backupDirectory!);
    const manifest = JSON.parse(Buffer.from(entries['backup-manifest.json']!).toString('utf8'));
    expect(manifest.links).toContainEqual({ path: 'Helm/config/linked-folder', target: readlinkSync(linkPath) });
    expect(entries['Helm/config/linked-folder/private.txt']).toBeUndefined();
    expect(manifest.links[0].target).toBeTruthy();
  });

  it('backs up linked Helm, config, profiles, and profile roots while keeping their link records', async () => {
    const root = tempDir();
    const appDataDir = join(root, 'appdata');
    const targetHelm = join(root, 'target-Helm');
    const targetConfig = join(root, 'target-config');
    const targetProfiles = join(root, 'target-profiles');
    const targetProfile = join(root, 'target-profile');
    const targetProfileConfig = join(root, 'target-profile-config');
    file(join(targetConfig, 'settings.yaml'), 'linked global config\n');
    file(join(targetProfileConfig, 'profile.yaml'), 'linked profile config\n');
    mkdirSync(targetHelm, { recursive: true });
    mkdirSync(targetProfiles, { recursive: true });
    mkdirSync(targetProfile, { recursive: true });
    symlinkSync(targetConfig, join(targetHelm, 'config'), 'junction');
    symlinkSync(targetProfiles, join(targetHelm, 'profiles'), 'junction');
    symlinkSync(targetProfile, join(targetProfiles, '1'), 'junction');
    symlinkSync(targetProfileConfig, join(targetProfile, 'config'), 'junction');
    mkdirSync(appDataDir, { recursive: true });
    symlinkSync(targetHelm, join(appDataDir, 'Helm'), 'junction');

    const roots = await buildHelmConfigBackupRoots({ appDataDir });
    const result = await ensureStartupConfigBackup(backupOptions(appDataDir, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);
    const links = JSON.parse(Buffer.from(entries['backup-manifest.json']!).toString('utf8')).links;

    expect(Buffer.from(entries['Helm/config/settings.yaml']!).toString('utf8')).toBe('linked global config\n');
    expect(Buffer.from(entries['Helm/profiles/1/config/profile.yaml']!).toString('utf8')).toBe('linked profile config\n');
    for (const path of ['Helm', 'Helm/config', 'Helm/profiles', 'Helm/profiles/1', 'Helm/profiles/1/config']) {
      expect(links).toContainEqual(expect.objectContaining({ path }));
    }
  });

  it('fails closed when a linked config root target cannot be read', async () => {
    const root = tempDir();
    const appDataDir = join(root, 'appdata');
    const helmDir = join(appDataDir, 'Helm');
    mkdirSync(helmDir, { recursive: true });
    symlinkSync(join(root, 'missing-config-target'), join(helmDir, 'config'), 'junction');
    const roots = await buildHelmConfigBackupRoots({ appDataDir });

    const result = await ensureStartupConfigBackup(backupOptions(appDataDir, '5.0.14', roots));

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain('config');
    expect(existsSync(join(appDataDir, 'Helm-backups', 'last-version.json'))).toBe(false);
  });

  it('rejects a profiles link that points back to its Helm root', async () => {
    const root = tempDir();
    const appDataDir = join(root, 'appdata');
    const helmDir = join(appDataDir, 'Helm');
    file(join(helmDir, 'config', 'settings.yaml'), 'settings\n');
    symlinkSync(helmDir, join(helmDir, 'profiles'), 'junction');

    await expect(buildHelmConfigBackupRoots({ appDataDir })).rejects.toThrow(/root loop/i);
  });

  it('keeps the link record but reads a shared root target only once', async () => {
    const root = tempDir();
    const target = join(root, 'shared-config');
    const link = join(root, 'linked-config');
    file(join(target, 'settings.yaml'), 'shared config\n');
    symlinkSync(target, link, 'junction');
    const roots = [
      { path: target, archivePath: 'Helm/config', excludeRestorePoints: true },
      { path: link, archivePath: 'Helm/config', excludeRestorePoints: true, followRootLinkContents: true },
    ];

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);
    const complete = JSON.parse(readFileSync(join(result.backupDirectory!, 'COMPLETE.json'), 'utf8'));
    const manifest = JSON.parse(Buffer.from(entries['backup-manifest.json']!).toString('utf8'));

    expect(complete.entryCount).toBe(2);
    expect(manifest.links).toContainEqual(expect.objectContaining({ path: 'Helm/config' }));
    expect(Buffer.from(entries['Helm/config/settings.yaml']!).toString('utf8')).toBe('shared config\n');
  });

  it('reports only exact folders or entries contained in the verified backup', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const savedFile = join(config, 'settings.yaml');
    const excludedFolder = join(config, 'restore-points');
    const linkedFolder = join(config, 'linked-folder');
    const linkedTarget = join(root, 'outside-link-target');
    const walkedFolder = join(config, 'plans');
    const walkedFile = join(walkedFolder, 'P-2993.json');
    file(savedFile, 'kept\n');
    file(walkedFile, 'plan\n');
    file(join(excludedFolder, 'old.zip'), 'excluded');
    file(join(linkedTarget, 'not-followed.txt'), 'not included');
    symlinkSync(linkedTarget, linkedFolder, 'junction');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    expect(result.backupCreated).toBe(true);

    expect(didStartupConfigBackupContain(config)).toBe(true);
    expect(didStartupConfigBackupContain(walkedFolder)).toBe(true);
    expect(didStartupConfigBackupContain(walkedFile)).toBe(true);
    expect(didStartupConfigBackupContain(savedFile)).toBe(true);
    expect(didStartupConfigBackupContain(join(root, 'Helm'))).toBe(false);
    expect(didStartupConfigBackupContain(join(config, 'missing-folder'))).toBe(false);
    expect(didStartupConfigBackupContain(excludedFolder)).toBe(false);
    expect(didStartupConfigBackupContain(linkedFolder)).toBe(false);
    expect(didStartupConfigBackupContain(join(linkedFolder, 'not-followed.txt'))).toBe(false);
  });

  it('removes a stale pending folder only when every child is a writer-owned archive file', async () => {
    const backupRoot = join(tempDir(), 'Helm-backups');
    const cleanPending = join(backupRoot, `.helm-config-backup-pending-${process.pid}-${randomUUID()}`);
    const unknownPending = join(backupRoot, `.helm-config-backup-pending-${process.pid}-${randomUUID()}`);
    const zipPart = 'Helm-config-backup-from-5.0.13-to-5.0.14-20261222T120000Z.zip';
    const staleTime = new Date('2026-12-20T00:00:00.000Z');
    file(join(cleanPending, zipPart), 'part');
    file(join(cleanPending, 'COMPLETE.json'), '{}\n');
    file(join(unknownPending, zipPart), 'part');
    file(join(unknownPending, 'COMPLETE.json'), '{}\n');
    file(join(unknownPending, 'unrelated.txt'), 'keep me');
    utimesSync(cleanPending, staleTime, staleTime);
    utimesSync(unknownPending, staleTime, staleTime);

    await cleanupStalePendingBackupSets(backupRoot, Date.parse('2026-12-23T12:00:00.000Z'));

    expect(existsSync(cleanPending)).toBe(false);
    expect(existsSync(unknownPending)).toBe(true);
    expect(readFileSync(join(unknownPending, 'unrelated.txt'), 'utf8')).toBe('keep me');
    expect(readFileSync(join(unknownPending, zipPart), 'utf8')).toBe('part');
  });

  it('re-lists roots after copying and retries when a profile appears during the write', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const profileConfig = join(root, 'Helm', 'profiles', '2', 'config');
    file(join(config, 'settings.yaml'), 'global\n');
    let calls = 0;
    const baseRoots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    const expandedRoots = [
      ...baseRoots,
      { path: profileConfig, archivePath: 'Helm/profiles/2/config', excludeRestorePoints: true },
    ];
    const roots = () => {
      calls++;
      if (calls === 2) file(join(profileConfig, 'profile.yaml'), 'created during copy\n');
      return calls === 1 ? baseRoots : expandedRoots;
    };

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);

    expect(result.backupCreated).toBe(true);
    expect(result.attempts).toBe(2);
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(Buffer.from(entries['Helm/profiles/2/config/profile.yaml']!).toString('utf8')).toBe('created during copy\n');
  });

  it('re-lists even empty roots before recording a clean first install', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'appeared during scan\n');
    let calls = 0;
    const roots = () => ++calls === 1 ? [] : [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ];

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);

    expect(result.backupCreated).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(Buffer.from(entries['Helm/config/settings.yaml']!).toString('utf8')).toBe('appeared during scan\n');
  });

  it('invalidates the previous marker before a failed replacement and backs up again after downgrade', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const settings = join(config, 'settings.yaml');
    file(settings, 'version A\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    file(settings, 'version B\n');

    const updated = await ensureStartupConfigBackup(
      backupOptions(root, '5.0.15', roots),
      { writeLastBackupVersion: async () => { throw new Error('simulated new marker failure'); } },
    );
    expect(updated.backupCreated).toBe(true);
    expect(updated.warning).toContain('simulated new marker failure');
    expect(updated.warning).toContain('may make another backup at the next start');
    expect(JSON.parse(readFileSync(join(root, 'Helm-backups', 'last-version.json'), 'utf8')).version).toBeNull();

    file(settings, 'version B changed before downgrade\n');
    const downgraded = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots, {
      now: () => new Date('2026-12-22T12:01:00.000Z'),
    }));
    const entries = readBackupEntries(downgraded.backupDirectory!);

    expect(downgraded.backupCreated).toBe(true);
    expect(Buffer.from(entries['Helm/config/settings.yaml']!).toString('utf8')).toBe('version B changed before downgrade\n');
  });

  it('does not start when the previous marker cannot be durably invalidated', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'settings\n');
    const backupRoot = join(root, 'Helm-backups');
    file(join(backupRoot, 'last-version.json'), '{"version":"5.0.13"}\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots), {
      invalidateLastBackupVersion: async () => { throw new Error('simulated marker invalidation failure'); },
    });

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain('simulated marker invalidation failure');
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.13');
  });

  it('splits one logical backup into numbered zip parts under test limits', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    for (let index = 0; index < 5; index++) file(join(config, `f-${index}.bin`), Buffer.alloc(128, index));
    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ], { maxEntriesPerPart: 3 }));

    expect(backupZipFiles(result.backupDirectory!)).toHaveLength(3);
    const entries = readBackupEntries(result.backupDirectory!);
    expect(Object.keys(entries).filter(name => name.startsWith('Helm/config/') && !name.endsWith('/'))).toHaveLength(5);
    expect(JSON.parse(Buffer.from(entries['backup-manifest.json']!).toString('utf8')).parts).toHaveLength(3);
  });

  it('splits on full ZIP part size including headers and central-directory margin', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    for (let index = 0; index < 3; index++) file(join(config, `payload-${index}.bin`), Buffer.alloc(400, index));
    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ], { maxPartBytes: 1800 }));

    const parts = backupZipFiles(result.backupDirectory!);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(path => lstatSync(path).size < 1800)).toBe(true);
    expect(readBackupEntries(result.backupDirectory!)['Helm/config/payload-2.bin']).toHaveLength(400);
  });

  it('fails by path for a single file larger than the safe ZIP32 part limit', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const hugePath = join(config, 'oversized-attachment.bin');
    file(hugePath, 'small fixture standing in for an oversized file');
    const result = await ensureStartupConfigBackup(
      backupOptions(root, '5.0.14', [
        { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
      ]),
      { getFileSize: path => path === hugePath ? 4 * 1024 ** 3 + 1 : lstatSync(path).size },
    );
    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain(hugePath);
    expect(readFileSync(hugePath, 'utf8')).toContain('oversized file');
  });

  it('retries when the source list or file metadata changes during a zip', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const changingFile = join(config, 'settings.yaml');
    file(changingFile, 'before\n');
    let changed = false;
    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ], {
      onProgress(progress) {
        if (!changed && progress.stage === 'write' && progress.sourcePath === changingFile) {
          changed = true;
          file(changingFile, 'after\n');
        }
      },
    }));

    expect(result.backupCreated).toBe(true);
    expect(result.attempts).toBe(2);
    expect(Buffer.from(readBackupEntries(result.backupDirectory!)['Helm/config/settings.yaml']!).toString('utf8')).toBe('after\n');
  });

  it('leaves every old file and the old version marker unchanged when a source cannot be read', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const settings = join(config, 'settings.yaml');
    const locked = join(config, 'locked.yaml');
    file(settings, 'old settings\n');
    file(locked, 'old locked bytes\n');
    const backupRoot = join(root, 'Helm-backups');
    file(join(backupRoot, 'last-version.json'), '{"version":"5.0.13"}\n');
    const before = [settings, locked, join(backupRoot, 'last-version.json')].map(path => readFileSync(path));

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]), {
      openSource: async path => {
        if (path === locked) throw new Error('simulated sharing violation');
        return open(path, 'r');
      },
    });

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain(locked);
    expect(didStartupConfigBackupContain()).toBe(false);
    [settings, locked, join(backupRoot, 'last-version.json')].forEach((path, index) => {
      expect(readFileSync(path)).toEqual(before[index]);
    });
  });

  it('retries when a file disappears between scan and open', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const source = join(config, 'settings.yaml');
    file(source, 'stable settings\n');
    let firstOpen = true;

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]), {
      openSource: async path => {
        if (firstOpen) {
          firstOpen = false;
          const error = new Error('source disappeared during open') as NodeJS.ErrnoException;
          error.code = 'ENOENT';
          throw error;
        }
        return open(path, 'r');
      },
    });

    expect(result.backupCreated, result.error).toBe(true);
    expect(result.attempts).toBe(2);
    expect(Buffer.from(readBackupEntries(result.backupDirectory!)['Helm/config/settings.yaml']!).toString('utf8'))
      .toBe('stable settings\n');
  });

  it('reports archive output errors as disk writes and does not mislabel them as source reads', async () => {
    const root = tempDir();
    const missingOutputDirectory = join(root, 'missing-output-directory');

    await expect(writeZipPart({
      outputPath: join(missingOutputDirectory, 'backup.zip'),
      entries: [],
      manifest: Buffer.from('{}'),
      attempt: 1,
      bytesDone: 0,
      bytesTotal: 0,
      filesDone: 0,
      filesTotal: 0,
    })).rejects.toMatchObject({ name: 'ConfigArchiveWriteError' });
  });

  it('races output backpressure against a disk error instead of waiting forever for drain', async () => {
    const root = tempDir();
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        setTimeout(() => callback(new Error('simulated disk write failure')), 0);
      },
    });

    await expect(writeZipPart({
      outputPath: join(root, 'backup.zip'),
      entries: [],
      manifest: Buffer.from('{}'),
      attempt: 1,
      bytesDone: 0,
      bytesTotal: 0,
      filesDone: 0,
      filesTotal: 0,
      createOutput: () => output,
    })).rejects.toMatchObject({ name: 'ConfigArchiveWriteError' });
  });

  it('retains the current complete set after clock rollback and skips lookalike or linked folders', async () => {
    const root = tempDir();
    const backupRoot = join(root, 'Helm-backups');
    mkdirSync(backupRoot, { recursive: true });
    const currentName = 'Helm-config-backup-from-5.0.13-to-5.0.14-20261222T120000Z';
    const futureName = 'Helm-config-backup-from-5.0.12-to-5.0.13-20261223T120000Z';
    const invalidName = 'Helm-config-backup-from-5.0.11-to-5.0.12-20261221T120000Z';
    const incompleteName = 'Helm-config-backup-from-5.0.09-to-5.0.10-20261219T120000Z';
    const makeSet = (name: string, partName: string, createdAt: string) => {
      const path = join(backupRoot, name);
      const partBytes = Buffer.from('zip placeholder');
      file(join(path, partName), partBytes);
      file(join(path, 'COMPLETE.json'), JSON.stringify({
        format: 'helm-config-backup-set-v1',
        createdAt,
        parts: [partName],
        partSizes: { [partName]: partBytes.length },
      }));
      return path;
    };
    const currentPart = `${currentName}.zip`;
    const futurePart = `${futureName}.zip`;
    const currentPath = makeSet(currentName, currentPart, '2026-12-22T12:00:00.000Z');
    const futurePath = makeSet(futureName, futurePart, '2026-12-23T12:00:00.000Z');
    const invalidPath = join(backupRoot, invalidName);
    file(join(invalidPath, 'private.zip'), 'must not be removed');
    file(join(invalidPath, 'COMPLETE.json'), JSON.stringify({
      format: 'helm-config-backup-set-v1',
      createdAt: '2026-12-21T12:00:00.000Z',
      parts: ['private.zip'],
    }));
    const incompletePath = join(backupRoot, incompleteName);
    file(join(incompletePath, 'COMPLETE.json'), JSON.stringify({
      format: 'helm-config-backup-set-v1',
      createdAt: '2026-12-19T12:00:00.000Z',
      parts: [`${incompleteName}.zip`],
    }));
    const externalSet = join(root, 'external-backup-set');
    file(join(externalSet, `${invalidName}.zip`), 'external bytes');
    file(join(externalSet, 'COMPLETE.json'), JSON.stringify({
      format: 'helm-config-backup-set-v1',
      createdAt: '2026-12-20T12:00:00.000Z',
      parts: [`${invalidName}.zip`],
    }));
    const linkedName = 'Helm-config-backup-from-5.0.10-to-5.0.11-20261220T120000Z';
    symlinkSync(externalSet, join(backupRoot, linkedName), 'junction');

    await retainCompleteBackupSets(backupRoot, 1, currentPath);

    expect(existsSync(currentPath)).toBe(true);
    expect(existsSync(futurePath)).toBe(false);
    expect(existsSync(join(invalidPath, 'private.zip'))).toBe(true);
    expect(existsSync(join(incompletePath, 'COMPLETE.json'))).toBe(true);
    expect(existsSync(join(externalSet, 'COMPLETE.json'))).toBe(true);
    expect(lstatSync(join(backupRoot, linkedName)).isSymbolicLink()).toBe(true);
  });

  it('does not count or delete a cut-off ZIP part during retention', async () => {
    const root = tempDir();
    const backupRoot = join(root, 'Helm-backups');
    mkdirSync(backupRoot, { recursive: true });
    const setPaths: string[] = [];

    for (let index = 0; index < 5; index++) {
      const createdAt = new Date(Date.UTC(2026, 11, 18 + index, 12));
      const stamp = createdAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const setName = `Helm-config-backup-from-5.0.${10 + index}-to-5.0.${11 + index}-${stamp}`;
      const setPath = join(backupRoot, setName);
      const partName = `${setName}.zip`;
      const originalPart = `verified archive ${index}`;
      file(join(setPath, partName), index === 0 ? originalPart.slice(0, -1) : originalPart);
      file(join(setPath, 'COMPLETE.json'), JSON.stringify({
        format: 'helm-config-backup-set-v1',
        createdAt: createdAt.toISOString(),
        parts: [partName],
        partSizes: { [partName]: Buffer.byteLength(originalPart) },
      }));
      setPaths.push(setPath);
    }

    await retainCompleteBackupSets(backupRoot, 3);

    expect(existsSync(join(setPaths[0]!, 'COMPLETE.json'))).toBe(true);
    const damagedPartName = `${basename(setPaths[0]!)}.zip`;
    const recordedSize = JSON.parse(readFileSync(join(setPaths[0]!, 'COMPLETE.json'), 'utf8')).partSizes[damagedPartName];
    expect(readFileSync(join(setPaths[0]!, damagedPartName)).length).toBeLessThan(recordedSize);
    expect(existsSync(setPaths[1]!)).toBe(false);
    expect(setPaths.slice(2).every(path => existsSync(join(path, 'COMPLETE.json')))).toBe(true);
  });

  it('refuses to retain through a linked backup root', async () => {
    const root = tempDir();
    const realRoot = join(root, 'real-backups');
    const linkedRoot = join(root, 'linked-backups');
    mkdirSync(realRoot, { recursive: true });
    const currentName = 'Helm-config-backup-from-5.0.13-to-5.0.14-20261222T120000Z';
    file(join(realRoot, currentName, `${currentName}.zip`), 'keep');
    file(join(realRoot, currentName, 'COMPLETE.json'), JSON.stringify({
      format: 'helm-config-backup-set-v1',
      createdAt: '2026-12-22T12:00:00.000Z',
      parts: [`${currentName}.zip`],
    }));
    symlinkSync(realRoot, linkedRoot, 'junction');

    await expect(retainCompleteBackupSets(linkedRoot, 1)).rejects.toThrow(/local directory/i);
    expect(existsSync(join(realRoot, currentName, 'COMPLETE.json'))).toBe(true);
  });

  it('removes only old exact pending folders after a verified backup and leaves linked targets alone', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'settings before startup\n');
    const backupRoot = join(root, 'Helm-backups');
    mkdirSync(backupRoot, { recursive: true });
    const stalePending = join(backupRoot, `.helm-config-backup-pending-${process.pid}-${randomUUID()}`);
    mkdirSync(stalePending);
    utimesSync(stalePending, new Date(0), new Date(0));
    const lookalikePending = join(backupRoot, '.helm-config-backup-pending-123-not-a-uuid');
    mkdirSync(lookalikePending);
    utimesSync(lookalikePending, new Date(0), new Date(0));
    const outsideTarget = join(root, 'pending-link-target');
    file(join(outsideTarget, 'do-not-remove.txt'), 'outside data');
    const linkedPending = join(backupRoot, `.helm-config-backup-pending-${process.pid}-${randomUUID()}`);
    symlinkSync(outsideTarget, linkedPending, 'junction');

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]));

    expect(result.backupCreated).toBe(true);
    expect(existsSync(stalePending)).toBe(false);
    expect(existsSync(lookalikePending)).toBe(true);
    expect(lstatSync(linkedPending).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outsideTarget, 'do-not-remove.txt'), 'utf8')).toBe('outside data');
  });

  it('does not publish a zip or version marker when readback verification fails', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const settings = join(config, 'settings.yaml');
    file(settings, 'old bytes\n');
    const backupRoot = join(root, 'Helm-backups');
    file(join(backupRoot, 'last-version.json'), '{"version":"5.0.13"}\n');
    const before = readFileSync(settings);
    const oldMarker = readFileSync(join(backupRoot, 'last-version.json'));

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]), { verifyZipPart: async () => { throw new Error('simulated CRC mismatch'); } });

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain('CRC mismatch');
    expect(readFileSync(settings)).toEqual(before);
    expect(readFileSync(join(backupRoot, 'last-version.json'))).toEqual(oldMarker);
    expect(readdirSync(backupRoot).filter(name => name.startsWith('backup-'))).toHaveLength(0);
  });

  it('detects a corrupted zip by entry CRC during streaming readback', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'crc-check-payload\n');
    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]));
    const zipPath = backupZipFiles(result.backupDirectory!)[0]!;
    const bytes = readFileSync(zipPath);
    const needle = Buffer.from('crc-check-payload');
    const payloadOffset = bytes.indexOf(needle);
    expect(payloadOffset).toBeGreaterThan(0);
    bytes[payloadOffset] = bytes[payloadOffset]! ^ 0x20;
    writeFileSync(zipPath, bytes);

    await expect(verifyZipPart(zipPath)).rejects.toThrow(/CRC/i);
  });

  it('backs up legacy data roots before the runtime migration can move them', async () => {
    const appDataDir = join(tempDir(), 'appdata');
    const homeDir = join(tempDir(), 'home');
    const currentConfig = join(appDataDir, 'Helm', 'config');
    const oldAppConfig = join(appDataDir, 'gamepad-cli-hub', 'config');
    const oldHomeConfig = join(homeDir, 'Helm', 'config');
    file(join(currentConfig, 'settings.yaml'), 'current\n');
    file(join(oldAppConfig, 'old-app.yaml'), 'old app bytes\n');
    file(join(oldHomeConfig, 'old-home.yaml'), 'old home bytes\n');
    const roots = await buildHelmConfigBackupRoots({ appDataDir, homeDir });

    const result = await ensureStartupConfigBackup(backupOptions(appDataDir, '5.0.14', roots));
    const entries = readBackupEntries(result.backupDirectory!);

    expect(Buffer.from(entries['legacy-gamepad-cli-hub/config/old-app.yaml']!).toString('utf8')).toBe('old app bytes\n');
    expect(Buffer.from(entries['legacy-home/Helm/config/old-home.yaml']!).toString('utf8')).toBe('old home bytes\n');
  });

  it('runs a real plan load/save after the gate and preserves the exact pre-write bytes in the zip', async () => {
    const root = tempDir();
    const globalConfig = join(root, 'Helm', 'config');
    const profileConfig = join(root, 'Helm', 'profiles', '1', 'config');
    const plansDir = join(profileConfig, 'plans');
    const sequenceFile = join(profileConfig, 'plan-sequences.json');
    const planId = 'old-plan-id';
    const dirPath = join(root, 'project');
    const planPath = join(plansDir, `${encodeURIComponent(dirPath)}@${planId}.json`);
    const oldPlan = {
      _fileVersion: 1,
      id: planId,
      humanId: 'P-2993',
      dirPath,
      title: 'Retired plan flags',
      description: 'old fields must survive the backup',
      status: 'planning',
      createdAt: 1,
      updatedAt: 1,
      autoImplement: true,
      completionRecap: true,
    };
    const oldSequences = {
      version: 1,
      sequences: [{
        id: 'old-sequence-id',
        dirPath,
        title: 'Old sequence',
        order: 0,
        createdAt: 1,
        updatedAt: 1,
        sharedMemory: 'retired sequence data',
      }],
    };
    file(planPath, `${JSON.stringify(oldPlan, null, 2)}\n`);
    file(sequenceFile, `${JSON.stringify(oldSequences, null, 2)}\n`);
    const oldPlanBytes = readFileSync(planPath);
    const oldSequenceBytes = readFileSync(sequenceFile);

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: globalConfig, archivePath: 'Helm/config', excludeRestorePoints: true },
      { path: profileConfig, archivePath: 'Helm/profiles/1/config' },
    ]));
    expect(existsSync(join(result.backupDirectory!, 'COMPLETE.json'))).toBe(true);
    const { PlanManager } = await import('../src/session/plan-manager.js');
    const { getProfilePersistencePaths } = await import('../src/session/persistence-paths.js');
    const manager = new PlanManager(undefined, getProfilePersistencePaths(profileConfig));
    expect(manager.update(planId, { description: 'saved by the new runtime' })).not.toBeNull();
    expect(manager.updateSequence('old-sequence-id', { title: 'Updated old sequence' })).not.toBeNull();

    const entries = readBackupEntries(result.backupDirectory!);
    expect(Buffer.from(entries['Helm/profiles/1/config/plans/' + `${encodeURIComponent(dirPath)}@${planId}.json`]!)).toEqual(oldPlanBytes);
    expect(Buffer.from(entries['Helm/profiles/1/config/plan-sequences.json']!)).toEqual(oldSequenceBytes);
    expect(readFileSync(planPath, 'utf8')).not.toContain('autoImplement');
    expect(readFileSync(planPath, 'utf8')).not.toContain('completionRecap');
    expect(readFileSync(sequenceFile, 'utf8')).not.toContain('sharedMemory');
  });

  it('uses sandbox-only source and backup paths', async () => {
    const sandboxAppData = join(tempDir(), 'sandbox', 'appdata');
    const sandboxConfig = join(sandboxAppData, 'Helm', 'config');
    file(join(sandboxConfig, 'settings.yaml'), 'sandbox settings');
    const roots = await buildHelmConfigBackupRoots({ appDataDir: sandboxAppData, isSandbox: true });
    expect(roots).toHaveLength(1);
    expect(roots[0]?.path).toBe(sandboxConfig);
    expect(getHelmConfigBackupDirectory(sandboxAppData)).toBe(join(sandboxAppData, 'Helm-backups'));
  });

  it('cancels a close during backup without a marker, pending folder, or completed set', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const source = join(config, 'large-settings.bin');
    file(source, Buffer.alloc(2 * 1024 * 1024, 7));
    const abort = new AbortController();
    const backupRoot = join(root, 'Helm-backups');

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ], {
      signal: abort.signal,
      onProgress(progress) {
        if (progress.stage === 'write' && progress.sourcePath === source) abort.abort();
      },
    }));

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain('cancel');
    expect(readdirSync(backupRoot)).toEqual([]);
    expect(existsSync(join(backupRoot, 'last-version.json'))).toBe(false);
  });

  it('backs up again when close stops startup between invalidation and publication', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const backupRoot = join(root, 'Helm-backups');
    file(join(config, 'settings.yaml'), 'old settings\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    const abort = new AbortController();

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots, { signal: abort.signal }), {
      invalidateLastBackupVersion: async markerPath => {
        file(markerPath, '{"version":null}\n');
        abort.abort();
      },
    });

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain('cancel');
    expect(backupSetDirectories(backupRoot)).toEqual([]);
    expect(readdirSync(backupRoot).filter(name => name.startsWith('.helm-config-backup-pending-'))).toEqual([]);
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBeNull();
    await expectRuntimeNotStarted(abort.signal);

    const retry = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));

    expect(retry.backupCreated).toBe(true);
    expect(retry.attempts).toBe(1);
    expect(backupSetDirectories(backupRoot)).toHaveLength(1);
  });

  it('retries a name collision that appears after marker invalidation', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const backupRoot = join(root, 'Helm-backups');
    file(join(config, 'settings.yaml'), 'settings\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    const baseName = 'Helm-config-backup-from-unknown-to-5.0.14-20261222T120000Z';
    let invalidations = 0;

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots), {
      invalidateLastBackupVersion: async markerPath => {
        invalidations++;
        file(markerPath, '{"version":null}\n');
        if (invalidations === 1) file(join(backupRoot, baseName, 'reserved.txt'), 'keep this collision');
      },
    });

    expect(result.backupCreated).toBe(true);
    expect(result.attempts).toBe(2);
    expect(basename(result.backupDirectory!)).toBe(`${baseName}-1`);
    expect(invalidations).toBe(2);
    expect(readFileSync(join(backupRoot, baseName, 'reserved.txt'), 'utf8')).toBe('keep this collision');
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.14');
  });

  it('finishes retention after close and keeps five complete sets including the new backup', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const backupRoot = join(root, 'Helm-backups');
    file(join(config, 'settings.yaml'), 'old settings\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    for (let version = 10; version < 15; version++) {
      const previous = await ensureStartupConfigBackup(backupOptions(root, `5.0.${version}`, roots, {
        keep: 5,
        now: () => new Date(Date.UTC(2026, 11, 18 + version - 10, 12)),
      }));
      expect(previous.backupCreated).toBe(true);
    }
    const abort = new AbortController();
    let retentionStarted = false;
    const dependencies = {
      retainBackupSets: async (...args: Parameters<typeof retainCompleteBackupSets>) => {
        retentionStarted = true;
        abort.abort();
        await retainCompleteBackupSets(...args);
      },
    } as StartupConfigBackupDependencies & {
      retainBackupSets: typeof retainCompleteBackupSets;
    };

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.15', roots, {
      keep: 5,
      signal: abort.signal,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    }), dependencies);

    expect(retentionStarted).toBe(true);
    expect(result.backupCreated).toBe(true);
    expect(result.error).toBeUndefined();
    expect(backupSetDirectories(backupRoot)).toHaveLength(5);
    expect(backupSetDirectories(backupRoot)).toContain(result.backupDirectory);
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.15');
    await expectRuntimeNotStarted(abort.signal);

    const retry = await ensureStartupConfigBackup(backupOptions(root, '5.0.15', roots, {
      keep: 5,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    }));
    expect(retry.backupCreated).toBe(false);
    expect(retry.attempts).toBe(0);
    expect(backupSetDirectories(backupRoot)).toHaveLength(5);
  }, 15_000);

  it('keeps an empty-start version marker when close arrives after marker recording', async () => {
    const root = tempDir();
    const backupRoot = join(root, 'Helm-backups');
    const abort = new AbortController();
    let invalidations = 0;

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [], { signal: abort.signal }), {
      invalidateLastBackupVersion: async markerPath => {
        invalidations++;
        file(markerPath, '{"version":null}\n');
      },
      writeLastBackupVersion: async (markerPath, version) => {
        file(markerPath, JSON.stringify({ version }));
        abort.abort();
      },
    });

    expect(result.backupCreated).toBe(false);
    expect(result.error).toBeUndefined();
    expect(invalidations).toBe(1);
    expect(backupSetDirectories(backupRoot)).toEqual([]);
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.14');
  });

  it('does not publish or accumulate sets when marker invalidation fails on Retry', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const backupRoot = join(root, 'Helm-backups');
    const settings = join(config, 'settings.yaml');
    file(settings, 'version A\n');
    const roots = [{ path: config, archivePath: 'Helm/config', excludeRestorePoints: true }];
    const first = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', roots));
    file(settings, 'version B\n');

    for (let retry = 0; retry < 3; retry++) {
      const failed = await ensureStartupConfigBackup(backupOptions(root, '5.0.15', roots), {
        invalidateLastBackupVersion: async () => { throw new Error('invalidation failed'); },
      });
      expect(failed.backupCreated).toBe(false);
      expect(failed.error).toContain('invalidation failed');
      expect(backupSetDirectories(backupRoot)).toEqual([first.backupDirectory]);
      expect(readdirSync(backupRoot).filter(name => name.startsWith('.helm-config-backup-pending-'))).toEqual([]);
      expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.14');
    }
  });

  it('syncs every ZIP, COMPLETE and its directories before updating the version marker', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    file(join(config, 'settings.yaml'), 'settings\n');
    const events: string[] = [];
    const dependencies = {
      syncFile: async (path: string) => { events.push(`file:${basename(path)}`); },
      syncDirectory: async (path: string) => { events.push(`dir:${basename(path)}`); },
    } as StartupConfigBackupDependencies;

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]), dependencies);

    expect(result.backupCreated).toBe(true);
    const zipSync = events.findIndex(event => event.startsWith('file:') && event.endsWith('.zip'));
    const completeSync = events.findIndex(event => event === 'file:COMPLETE.json');
    const pendingDirectorySync = events.findIndex(event => event.startsWith('dir:.helm-config-backup-pending-'));
    const backupRootSyncs = events.flatMap((event, index) => event === 'dir:Helm-backups' ? [index] : []);
    const markerFileSyncs = events.flatMap((event, index) => event.startsWith('file:last-version.json') ? [index] : []);

    expect(events.filter(event => event.startsWith('file:') && event.endsWith('.zip'))).toHaveLength(1);
    expect(backupRootSyncs).toHaveLength(3);
    expect(markerFileSyncs).toHaveLength(4);
    expect(zipSync).toBeLessThan(markerFileSyncs[0]!);
    expect(markerFileSyncs[0]).toBeLessThan(markerFileSyncs[1]!);
    expect(markerFileSyncs[1]).toBeLessThan(backupRootSyncs[0]!);
    expect(backupRootSyncs[0]!).toBeLessThan(completeSync);
    expect(completeSync).toBeLessThan(pendingDirectorySync);
    expect(pendingDirectorySync).toBeLessThan(backupRootSyncs[1]!);
    expect(backupRootSyncs[1]).toBeLessThan(markerFileSyncs[2]!);
    expect(markerFileSyncs[2]).toBeLessThan(markerFileSyncs[3]!);
    expect(markerFileSyncs[3]).toBeLessThan(backupRootSyncs[2]!);
  });

  it('keeps the published set and continues startup when the post-rename folder sync fails', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const backupRoot = join(root, 'Helm-backups');
    file(join(config, 'settings.yaml'), 'settings\n');
    let backupRootSyncs = 0;
    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]), {
      syncFile: async () => {},
      syncDirectory: async path => {
        if (path !== backupRoot) return;
        backupRootSyncs++;
        if (backupRootSyncs === 2) throw new Error('post-rename folder fsync failed');
      },
    });

    expect(result.backupCreated).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.warning).toContain('post-rename folder fsync failed');
    expect(backupRootSyncs).toBe(3);
    expect(backupSetDirectories(backupRoot)).toEqual([result.backupDirectory]);
    expect(existsSync(join(result.backupDirectory!, 'COMPLETE.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.14');
  });

  it('does not write the current version marker when archive or directory sync fails', async () => {
    const failures: Array<'zip' | 'complete' | 'directory'> = ['zip', 'complete', 'directory'];

    for (const failure of failures) {
      const root = tempDir();
      const config = join(root, 'Helm', 'config');
      const backupRoot = join(root, 'Helm-backups');
      file(join(config, 'settings.yaml'), 'settings\n');
      file(join(backupRoot, 'last-version.json'), '{"version":"5.0.13"}\n');
      const dependencies = {
        syncFile: async (path: string) => {
          if (failure === 'zip' && path.endsWith('.zip')) throw new Error('zip fsync failed');
          if (failure === 'complete' && basename(path) === 'COMPLETE.json') throw new Error('complete fsync failed');
        },
        syncDirectory: async (path: string) => {
          if (failure === 'directory' && path === backupRoot) throw new Error('directory fsync failed');
        },
      } as StartupConfigBackupDependencies;

      const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
        { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
      ]), dependencies);

      expect(result.backupCreated, failure).toBe(false);
      expect(result.error, failure).toBeTruthy();
      expect(result.userMessage, failure).toContain('backup');
      const markerVersion = JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version;
      expect(markerVersion, failure).toBe(failure === 'zip' ? '5.0.13' : null);
    }
  });

  it('does not publish a backup when marker invalidation cannot be synced', async () => {
    const root = tempDir();
    const config = join(root, 'Helm', 'config');
    const backupRoot = join(root, 'Helm-backups');
    file(join(config, 'settings.yaml'), 'settings\n');
    file(join(backupRoot, 'last-version.json'), '{"version":"5.0.13"}\n');
    let invalidationSyncs = 0;
    const dependencies = {
      syncFile: async (path: string) => {
        if (!path.endsWith('.tmp')) return;
        const value = JSON.parse(readFileSync(path, 'utf8')).version;
        if (value === null) {
          invalidationSyncs++;
          throw new Error('marker fsync failed');
        }
      },
      syncDirectory: async () => {},
    } as StartupConfigBackupDependencies;

    const result = await ensureStartupConfigBackup(backupOptions(root, '5.0.14', [
      { path: config, archivePath: 'Helm/config', excludeRestorePoints: true },
    ]), dependencies);

    expect(result.backupCreated).toBe(false);
    expect(result.error).toContain('marker fsync failed');
    expect(invalidationSyncs).toBe(1);
    expect(JSON.parse(readFileSync(join(backupRoot, 'last-version.json'), 'utf8')).version).toBe('5.0.13');
    expect(backupSetDirectories(backupRoot)).toHaveLength(0);
    expect(readdirSync(backupRoot).filter(name => name.startsWith('.helm-config-backup-pending-'))).toEqual([]);
  });
});
