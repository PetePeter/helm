import { existsSync, statSync } from 'node:fs';
import { assertDirAllowedInSandbox } from '../utils/sandbox.js';

/**
 * Validates that a path points to an existing directory on disk.
 * @throws Error if the path is empty, does not exist, or is not a directory.
 */
export function validateProjectDirectory(dirPath: string): void {
  validateProjectPath(dirPath);
  // Sandbox mode: every project create, added folder and PTY spawn passes through
  // here, so this is the one place that keeps sandbox sessions out of real repos.
  assertDirAllowedInSandbox(dirPath);
  if (!existsSync(dirPath)) {
    throw new Error(`Directory does not exist: ${dirPath}`);
  }
  if (!statSync(dirPath).isDirectory()) {
    throw new Error(`Path is not a directory: ${dirPath}`);
  }
}

/** Validates a configured path string when filesystem existence is not required. */
export function validateProjectPath(dirPath: string): void {
  if (!dirPath?.trim()) {
    throw new Error('Directory path must not be empty');
  }
}

/** True when the path exists and is a directory; never throws. */
export function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
