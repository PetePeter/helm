import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A temp directory with symlinks already resolved.
 *
 * Helm's attachment storage refuses a temp path containing a symlink or reparse
 * point, and it compares real paths to enforce that. macOS hands out
 * `/var/folders/...` where `/var` is a symlink to `/private/var`, so a bare
 * `mkdtempSync` root fails that guard on macOS while passing on Windows —
 * a platform difference in the fixture, not in the code under test.
 *
 * Resolving here keeps such tests asserting on behaviour rather than on the
 * host's temp-directory layout.
 */
export function makeTempRoot(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * The same, but never in the data folder of a Helm: a Helm session's temp folder is in there, and the session
 * temp setting rightly refuses every folder in it.
 */
export function makeTempRootOutsideHelm(prefix: string): string {
  const inHelm = tmpdir().split(/[\\/]/).some(part => part.toLowerCase() === 'helm');
  const normal = process.platform === 'win32' ? join(process.env.LOCALAPPDATA ?? '', 'Temp') : '/tmp';
  return realpathSync.native(mkdtempSync(join(inHelm ? normal : tmpdir(), prefix)));
}
