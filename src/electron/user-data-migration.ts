/**
 * User Data Migration — copy %APPDATA%/gamepad-cli-hub → %APPDATA%/Helm on first launch.
 *
 * Only runs in packaged builds (app.isPackaged). Old folder is preserved for rollback.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'fs';
import { join } from 'path';
import { logger } from '../utils/logger.js';

const OLD_APP_NAME = 'gamepad-cli-hub';
const NEW_APP_NAME = 'Helm';

export function migrateUserDataFolder(appDataDir: string, isPackaged: boolean): void {
  if (!isPackaged) return;

  const oldDir = join(appDataDir, OLD_APP_NAME);
  const newDir = join(appDataDir, NEW_APP_NAME);

  if (!existsSync(oldDir)) return;
  if (hasEntry(join(newDir, 'config')) || hasEntry(join(newDir, 'profiles'))) return;

  mkdirSync(newDir, { recursive: true });

  try {
    const copied: string[] = [];
    for (const name of readdirSync(oldDir)) {
      const from = join(oldDir, name);
      const to = join(newDir, name);
      if (existsSync(to)) continue;
      cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
      copied.push(name);
    }
    if (copied.length) logger.info(`[Migration] Copied legacy user-data entries: ${copied.join(', ')}`);
  } catch (err) {
    logger.error(`[Migration] Failed to migrate user data: ${err}`);
  }
}

function hasEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
