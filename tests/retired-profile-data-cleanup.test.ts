import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { didStartupConfigBackupContain, ensureStartupConfigBackup } from '../src/electron/startup-config-backup.js';
import { cleanupRetiredProfileDataAtStartup } from '../src/electron/retired-profile-data-cleanup.js';

let root: string;

function makeLayout() {
  const appDataDir = join(root, 'app-data');
  const helmDir = join(appDataDir, 'Helm');
  const globalConfigDir = join(helmDir, 'config');
  const profile1ConfigDir = join(helmDir, 'profiles', '1', 'config');
  const profile2ConfigDir = join(helmDir, 'profiles', '2', 'config');
  for (const path of [globalConfigDir, profile1ConfigDir, profile2ConfigDir]) mkdirSync(path, { recursive: true });
  return { appDataDir, helmDir, globalConfigDir, profile1ConfigDir, profile2ConfigDir };
}

async function makeVerifiedBackup(helmDir: string, version = 'test-version') {
  return ensureStartupConfigBackup({
    backupRoot: join(root, 'backups'),
    roots: [{ path: helmDir, archivePath: 'Helm' }],
    version,
    retryAttempts: 1,
    retryDelayMs: 0,
  });
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

describe('retired profile data startup cleanup', () => {
  it('removes only exact backed-up folders and context files across profiles', async () => {
    root = mkdtempSync(join(tmpdir(), 'p3001-retired-cleanup-'));
    const { appDataDir, helmDir, globalConfigDir, profile1ConfigDir, profile2ConfigDir } = makeLayout();
    const outsideDir = join(root, 'outside-dir');
    mkdirSync(outsideDir);
    const target = join(outsideDir, 'outside-target.txt');
    writeFileSync(target, 'must survive');
    const outsideProfileMess = join(root, 'outside-profile', 'config', 'mess');
    mkdirSync(outsideProfileMess, { recursive: true });
    writeFileSync(join(outsideProfileMess, 'must-survive.jsonl'), 'outside profile');
    symlinkSync(join(root, 'outside-profile'), join(helmDir, 'profiles', '3'), 'junction');

    const globalMess = join(globalConfigDir, 'mess');
    const profile1Mess = join(profile1ConfigDir, 'mess');
    const profile2Mess = join(profile2ConfigDir, 'mess');
    for (const path of [globalMess, profile1Mess]) mkdirSync(path);
    writeFileSync(join(globalMess, 'old.jsonl'), 'legacy');
    writeFileSync(join(profile1Mess, 'old.jsonl'), 'profile one');
    symlinkSync(outsideDir, join(profile1Mess, 'linked-dir'), 'junction');
    symlinkSync(outsideDir, profile2Mess, 'junction');

    const legacyContexts = ['plan-contexts.json', 'plan-context-bindings.json'];
    for (const name of legacyContexts) writeFileSync(join(globalConfigDir, name), name);
    writeFileSync(join(profile1ConfigDir, 'plan-contexts.json'), 'profile one context');
    symlinkSync(outsideDir, join(profile2ConfigDir, 'plan-contexts.json'), 'junction');
    writeFileSync(join(profile2ConfigDir, 'plan-context-bindings.json'), 'profile two bindings');

    const neighborFile = join(profile1ConfigDir, 'keep.json');
    const memoriesFile = join(profile1ConfigDir, 'memories.json');
    writeFileSync(neighborFile, '{"keep":true}');
    writeFileSync(memoriesFile, '{"memories":["keep"]}');

    const backup = await makeVerifiedBackup(helmDir);
    expect(backup.error).toBeUndefined();
    expect(didStartupConfigBackupContain(profile1Mess)).toBe(true);
    expect(didStartupConfigBackupContain(join(profile1ConfigDir, 'plan-contexts.json'))).toBe(true);

    const warnings: string[] = [];
    await cleanupRetiredProfileDataAtStartup({ appDataDir, globalConfigDir }, { warn: message => warnings.push(message) });

    expect(existsSync(globalMess)).toBe(false);
    expect(existsSync(profile1Mess)).toBe(true);
    expect(existsSync(join(profile1Mess, 'old.jsonl'))).toBe(false);
    expect(lstatSync(join(profile1Mess, 'linked-dir')).isSymbolicLink()).toBe(true);
    expect(existsSync(profile2Mess)).toBe(true);
    for (const name of legacyContexts) expect(existsSync(join(globalConfigDir, name))).toBe(false);
    expect(existsSync(join(profile1ConfigDir, 'plan-contexts.json'))).toBe(false);
    expect(existsSync(join(profile2ConfigDir, 'plan-context-bindings.json'))).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('must survive');
    expect(readFileSync(join(outsideProfileMess, 'must-survive.jsonl'), 'utf8')).toBe('outside profile');
    expect(readFileSync(neighborFile, 'utf8')).toBe('{"keep":true}');
    expect(readFileSync(memoriesFile, 'utf8')).toBe('{"memories":["keep"]}');
    expect(warnings.some(message => message.includes(profile2Mess) && message.includes('link'))).toBe(true);
    expect(warnings.some(message => message.includes(join(profile2ConfigDir, 'plan-contexts.json')) && message.includes('link'))).toBe(true);
    expect(warnings.some(message => message.includes(join(helmDir, 'profiles', '3')) && message.includes('link'))).toBe(true);
  });

  it('keeps files added after the verified backup while removing backed-up files', async () => {
    root = mkdtempSync(join(tmpdir(), 'p3001-retired-cleanup-'));
    const { appDataDir, helmDir, globalConfigDir } = makeLayout();
    const messDir = join(globalConfigDir, 'mess');
    const nestedDir = join(messDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const backedUpFile = join(messDir, 'old.jsonl');
    const backedUpNestedFile = join(nestedDir, 'old-nested.jsonl');
    writeFileSync(backedUpFile, 'old');
    writeFileSync(backedUpNestedFile, 'old nested');

    const backup = await makeVerifiedBackup(helmDir);
    expect(backup.error).toBeUndefined();
    expect(didStartupConfigBackupContain(backedUpFile)).toBe(true);

    const addedAfterBackup = join(messDir, 'new.jsonl');
    writeFileSync(addedAfterBackup, 'new');
    const warnings: string[] = [];
    await cleanupRetiredProfileDataAtStartup({ appDataDir, globalConfigDir }, {
      warn: message => warnings.push(message),
    });

    expect(existsSync(backedUpFile)).toBe(false);
    expect(existsSync(backedUpNestedFile)).toBe(false);
    expect(existsSync(nestedDir)).toBe(false);
    expect(readFileSync(addedAfterBackup, 'utf8')).toBe('new');
    expect(existsSync(messDir)).toBe(true);
    expect(warnings.filter(message => message.includes(addedAfterBackup))).toHaveLength(1);
  });

  it('keeps a new folder and its contents when the backup stored mess as a file', async () => {
    root = mkdtempSync(join(tmpdir(), 'p3001-retired-cleanup-'));
    const { appDataDir, helmDir, globalConfigDir } = makeLayout();
    const messPath = join(globalConfigDir, 'mess');
    writeFileSync(messPath, 'legacy file');

    const backup = await makeVerifiedBackup(helmDir);
    expect(backup.error).toBeUndefined();
    expect(didStartupConfigBackupContain(messPath)).toBe(true);

    unlinkSync(messPath);
    mkdirSync(messPath);
    const newFile = join(messPath, 'new.jsonl');
    writeFileSync(newFile, 'new data');
    const warnings: string[] = [];
    await cleanupRetiredProfileDataAtStartup({ appDataDir, globalConfigDir }, {
      warn: message => warnings.push(message),
    });

    expect(existsSync(messPath)).toBe(true);
    expect(readFileSync(newFile, 'utf8')).toBe('new data');
    expect(warnings.filter(message => message.includes(newFile))).toHaveLength(1);
  });

  it('does nothing after backup failure and does not retry a failed delete on a same-version start', async () => {
    root = mkdtempSync(join(tmpdir(), 'p3001-retired-cleanup-'));
    const { appDataDir, helmDir, globalConfigDir, profile1ConfigDir, profile2ConfigDir } = makeLayout();
    const firstMess = join(profile1ConfigDir, 'mess');
    const secondMess = join(profile2ConfigDir, 'mess');
    mkdirSync(firstMess);
    mkdirSync(secondMess);
    const firstFile = join(firstMess, 'saved.jsonl');
    const secondFile = join(firstMess, 'also-saved.jsonl');
    const profileTwoFile = join(secondMess, 'saved.jsonl');
    const contextFile = join(globalConfigDir, 'plan-contexts.json');
    writeFileSync(firstFile, 'one');
    writeFileSync(secondFile, 'also one');
    writeFileSync(profileTwoFile, 'two');
    writeFileSync(contextFile, 'retired context');

    const failedBackup = await ensureStartupConfigBackup({
      backupRoot: join(root, 'failed-backups'),
      roots: [{ path: helmDir, archivePath: 'Helm' }],
      version: 'failed-version',
      retryAttempts: 1,
      retryDelayMs: 0,
    }, { verifyZipPart: async () => { throw new Error('verification failed'); } });
    expect(failedBackup.error).toContain('verification failed');
    expect(didStartupConfigBackupContain(firstMess)).toBe(false);
    await cleanupRetiredProfileDataAtStartup({ appDataDir, globalConfigDir });
    expect(existsSync(firstMess)).toBe(true);
    expect(existsSync(secondMess)).toBe(true);

    const backup = await makeVerifiedBackup(helmDir, 'same-version');
    expect(backup.error).toBeUndefined();
    const warnings: string[] = [];
    const unlinkCalls: string[] = [];
    await cleanupRetiredProfileDataAtStartup({ appDataDir, globalConfigDir }, {
      warn: message => warnings.push(message),
      unlinkPath: async path => {
        unlinkCalls.push(path);
        if (path === firstFile) throw new Error('busy');
        unlinkSync(path);
      },
    });
    expect(existsSync(firstFile)).toBe(true);
    expect(existsSync(secondFile)).toBe(false);
    expect(existsSync(secondMess)).toBe(false);
    expect(existsSync(contextFile)).toBe(false);
    expect(warnings.some(message => message.includes(firstFile) && message.includes('busy'))).toBe(true);
    expect(unlinkCalls).toContain(firstFile);
    expect(unlinkCalls).toContain(secondFile);

    const sameVersion = await makeVerifiedBackup(helmDir, 'same-version');
    expect(sameVersion.backupCreated).toBe(false);
    expect(didStartupConfigBackupContain(firstFile)).toBe(false);
    await cleanupRetiredProfileDataAtStartup({ appDataDir, globalConfigDir }, {
      unlinkPath: async path => { unlinkCalls.push(path); unlinkSync(path); },
    });
    expect(existsSync(firstFile)).toBe(true);
    expect(unlinkCalls.filter(path => path === firstFile)).toHaveLength(1);
  });
});
