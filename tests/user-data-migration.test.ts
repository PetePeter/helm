import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('migrateUserDataFolder', () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = join(tmpdir(), `helm-migration-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(baseDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(baseDir)) rmSync(baseDir, { recursive: true, force: true });
  });

  it('copies old dir to new dir when old exists and new does not', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const oldDir = join(baseDir, 'gamepad-cli-hub');
    const newDir = join(baseDir, 'Helm');
    mkdirSync(join(oldDir, 'config'), { recursive: true });
    writeFileSync(join(oldDir, 'config', 'test.yaml'), 'key: value');

    const { migrateUserDataFolder } = await import('../src/electron/user-data-migration.js');
    migrateUserDataFolder(baseDir, true);

    expect(existsSync(join(newDir, 'config', 'test.yaml'))).toBe(true);
    // Old dir preserved
    expect(existsSync(oldDir)).toBe(true);
  });

  it('copies missing legacy entries into an existing user-data directory without overwriting it', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const oldDir = join(baseDir, 'gamepad-cli-hub');
    const newDir = join(baseDir, 'Helm');
    mkdirSync(join(oldDir, 'config'), { recursive: true });
    writeFileSync(join(oldDir, 'config', 'settings.yaml'), 'old settings');
    mkdirSync(join(newDir, 'existing'), { recursive: true });
    writeFileSync(join(newDir, 'existing', 'keep.txt'), 'kept');

    const { migrateUserDataFolder } = await import('../src/electron/user-data-migration.js');
    migrateUserDataFolder(baseDir, true);

    expect(existsSync(join(newDir, 'config', 'settings.yaml'))).toBe(true);
    expect(readFileSync(join(newDir, 'config', 'settings.yaml'), 'utf8')).toBe('old settings');
    expect(existsSync(join(newDir, 'existing', 'keep.txt'))).toBe(true);
  });

  it('does not restore legacy entries or session caches once Helm already has config', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const oldDir = join(baseDir, 'gamepad-cli-hub');
    const newDir = join(baseDir, 'Helm');
    mkdirSync(join(oldDir, 'config'), { recursive: true });
    mkdirSync(join(oldDir, 'session-data'), { recursive: true });
    writeFileSync(join(oldDir, 'config', 'removed.yaml'), 'legacy config');
    writeFileSync(join(oldDir, 'session-data', 'Cookies'), 'legacy cache');
    mkdirSync(join(newDir, 'config'), { recursive: true });
    writeFileSync(join(newDir, 'config', 'current.yaml'), 'current config');

    const { migrateUserDataFolder } = await import('../src/electron/user-data-migration.js');
    migrateUserDataFolder(baseDir, true);

    expect(existsSync(join(newDir, 'config', 'removed.yaml'))).toBe(false);
    expect(existsSync(join(newDir, 'session-data', 'Cookies'))).toBe(false);
  });

  it('does not restore legacy config when Helm already has profiles', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const oldDir = join(baseDir, 'gamepad-cli-hub');
    const newDir = join(baseDir, 'Helm');
    mkdirSync(join(oldDir, 'config'), { recursive: true });
    writeFileSync(join(oldDir, 'config', 'removed.yaml'), 'legacy config');
    mkdirSync(join(newDir, 'profiles', '1', 'config'), { recursive: true });

    const { migrateUserDataFolder } = await import('../src/electron/user-data-migration.js');
    migrateUserDataFolder(baseDir, true);

    expect(existsSync(join(newDir, 'config', 'removed.yaml'))).toBe(false);
  });

  it('is a no-op when old dir does not exist', async () => {
    const newDir = join(baseDir, 'Helm');

    const { migrateUserDataFolder } = await import('../src/electron/user-data-migration.js');
    migrateUserDataFolder(baseDir, true);

    expect(existsSync(newDir)).toBe(false);
  });

  it('is skipped when isPackaged is false', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const oldDir = join(baseDir, 'gamepad-cli-hub');
    mkdirSync(join(oldDir, 'config'), { recursive: true });
    writeFileSync(join(oldDir, 'config', 'test.yaml'), 'key: value');

    const { migrateUserDataFolder } = await import('../src/electron/user-data-migration.js');
    migrateUserDataFolder(baseDir, false);

    expect(existsSync(join(baseDir, 'Helm'))).toBe(false);
  });
});
