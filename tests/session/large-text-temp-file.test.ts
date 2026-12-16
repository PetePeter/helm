/**
 * Large session_send_text payloads land in Helm's temp dir. A recipient in a
 * worktree cannot delete outside its working dir, so Helm sweeps them itself.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLargeTextTempFileNotice, sweepLargeTextTempFiles } from '../../src/session/large-text-temp-file.js';

const HOUR = 60 * 60 * 1000;
let dir: string;

function file(name: string, ageMs: number, now: number): string {
  const path = join(dir, name);
  writeFileSync(path, 'x');
  const at = (now - ageMs) / 1000;
  utimesSync(path, at, at);
  return path;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helm-large-text-sweep-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('sweepLargeTextTempFiles', () => {
  it('deletes large-text files past the TTL, keeps fresh ones and anything that is not ours', () => {
    const now = Date.now();
    const stale = file('helm-large-text-handover-1-aaaa.md', 25 * HOUR, now);
    const fresh = file('helm-large-text-handover-2-bbbb.md', 1 * HOUR, now);
    const foreign = file('transcript-old.md', 99 * HOUR, now);

    expect(sweepLargeTextTempFiles({ dir, maxAgeMs: 24 * HOUR, now })).toBe(1);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
  });

  it('is a no-op when the temp dir does not exist yet', () => {
    expect(sweepLargeTextTempFiles({ dir: join(dir, 'missing'), maxAgeMs: HOUR })).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('buildLargeTextTempFileNotice', () => {
  it('no longer asks the recipient to delete a file it may not be allowed to touch', () => {
    const notice = buildLargeTextTempFileNotice('C:/tmp/helm-large-text-x.md', 'message');
    expect(notice).toContain('Read the full file at: C:/tmp/helm-large-text-x.md');
    expect(notice).not.toMatch(/delete the temp file/i);
    expect(notice).toContain('do not delete it');
  });

  it('never ends on the path: the delivery appends its directive with no separator', () => {
    const notice = buildLargeTextTempFileNotice('C:/tmp/helm-large-text-x.md', 'message');
    expect(notice.split('\n').at(-1)).not.toContain('helm-large-text-x.md');
  });
});
