/**
 * Copy the per-session artifact folders while the app may be writing (and
 * removing) them. An artifact's meta.json is written LAST (it lists the version
 * files), so taking it FIRST means any body written meanwhile is at worst an
 * extra file, never a version the copied meta names but the copy lacks. A file or
 * folder that vanishes mid-copy (the app removed it) is skipped: the snapshot is
 * of a moving target, and a gone artifact is simply not in it.
 *
 * `ops` is a seam for tests.
 */
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const realOps = { copyFileSync, mkdirSync, readdirSync };

export function copyArtifactTree(source, destination, ops = realOps) {
  const gone = error => error && error.code === 'ENOENT';
  let entries;
  try {
    entries = ops.readdirSync(source, { withFileTypes: true });
  } catch (error) {
    if (gone(error)) return;
    throw error;
  }
  ops.mkdirSync(destination, { recursive: true });
  entries.sort((a, b) => Number(b.name === 'meta.json') - Number(a.name === 'meta.json'));
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    try {
      if (entry.isDirectory()) copyArtifactTree(from, to, ops);
      else if (entry.isFile()) ops.copyFileSync(from, to);
    } catch (error) {
      if (!gone(error)) throw error;
    }
  }
}
