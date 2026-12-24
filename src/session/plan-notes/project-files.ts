/**
 * Which project file a path in the text of an old note means. It needs the list
 * of files, which git loads in the background: nothing ever waits for it, and
 * until it is there no text matches.
 */
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { logger } from '../../utils/logger.js';
import { fileKey } from './file-paths.js';

const REFRESH_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BYTES = 32 * 1024 * 1024;

interface Listing {
  startedAt: number;
  output?: string;
  /** By file name, as compared by `fileKey`. */
  byName: Map<string, string[]>;
}

export class ProjectFiles {
  private readonly listings = new Map<string, Listing>();

  /** `onChanged` runs when a list came in that differs from the one before. */
  constructor(private readonly onChanged: () => void, private readonly now: () => number = Date.now) {}

  /** Load the list of `root`, or renew it when it is older than ten minutes. Returns at once. */
  refresh(root: string): void {
    const known = this.listings.get(root);
    if (known && this.now() - known.startedAt < REFRESH_MS) return;
    const listing: Listing = known ?? { startedAt: 0, byName: new Map() };
    listing.startedAt = this.now();
    this.listings.set(root, listing);
    execFile('git', ['-C', root, 'ls-files', '-z'], {
      encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BYTES, windowsHide: true,
    }, (error, output) => {
      if (error) {
        logger.debug(`[FileNotes] No file list for ${root}: ${error.message}`);
        return;
      }
      if (output === listing.output) return;
      listing.output = output;
      listing.byName = new Map();
      for (const file of output.split('\0')) {
        if (!file) continue;
        const key = fileKey(file);
        const name = basename(key);
        const same = listing.byName.get(name);
        if (same) same.push(key);
        else listing.byName.set(name, [key]);
      }
      this.onChanged();
    });
  }

  /** The files (as `fileKey`) that a text names by a path that fits exactly one of them. */
  namedIn(text: string, root: string, projectDirs: readonly string[]): string[] {
    const byName = this.listings.get(root)?.byName;
    if (!byName?.size) return [];
    const prefixes = projectDirs.map((dir) => `${fileKey(dir).replaceAll('\\', '/').replace(/\/+$/, '')}/`)
      .sort((a, b) => b.length - a.length);
    const found = new Set<string>();
    for (const word of text.split(/[\s"'`<>|,;*?]+|\]\(/)) {
      const path = fileKey(word).replace(/\\+/g, '/')
        .replace(/^[([{]+/, '').replace(/[.:)\]}!]+$/, '')
        .replace(/(?::\d+(?:[-:]\d+)?|#l\d+(?:-l?\d+)?)$/i, '');
      if (!path.includes('/')) continue;
      const prefix = prefixes.find((dir) => path.startsWith(dir));
      const wanted = prefix ? path.slice(prefix.length) : path.replace(/^(?:\.\/)+/, '');
      const matches = (byName.get(basename(wanted)) ?? [])
        .filter((file) => file === wanted || (!prefix && file.endsWith(`/${wanted}`)));
      if (matches.length === 1) found.add(matches[0]);
    }
    return [...found];
  }
}
