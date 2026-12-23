import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionManager } from '../src/session/manager.js';
import { loadSessionsWithStatus, saveSessions } from '../src/session/session-persistence.js';
import type { SessionInfo } from '../src/types/session.js';

const session = (id: string): SessionInfo => ({ id, name: id, cliType: 'claude', processId: 1, userProfileId: '1' });
const ids = (rows: SessionInfo[]) => rows.map(row => row.id);

// Regression: a power cut on 2026-12-24 damaged sessions.yaml and Helm restored nothing.
describe('session list after a power cut', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'helm-power-cut-'));
    file = join(dir, 'sessions.yaml');
    saveSessions([session('a')], file);
    saveSessions([session('a'), session('b')], file);
    saveSessions([session('a'), session('b')], file);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['zero bytes', '\0'.repeat(4096)],
    ['nothing', ''],
    ['broken YAML', 'sessions:\n  - id: "a\n'],
  ])('restores every session when the file holds %s, and keeps the damaged file', (_name, damaged) => {
    writeFileSync(file, damaged);
    const manager = new SessionManager({ userProfileId: '1', sessionsFile: file });
    expect(ids(manager.restoreSessions())).toEqual(['a', 'b']);
    // Restoring saves again: the list is whole for the next start.
    expect(ids(loadSessionsWithStatus(file, '1').sessions)).toEqual(['a', 'b']);
    const aside = readdirSync(dir).filter(name => name.includes('.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]), 'utf8')).toBe(damaged);
  });

  it('restores from the backup when the power went between the two renames', () => {
    rmSync(file);
    expect(loadSessionsWithStatus(file, '1')).toMatchObject({ loaded: false, sessions: [{ id: 'a' }, { id: 'b' }] });
  });

  it('never lets a damaged list replace the good backup', () => {
    writeFileSync(file, '');
    loadSessionsWithStatus(file, '1');
    saveSessions([session('c')], file);
    writeFileSync(file, '');
    expect(ids(loadSessionsWithStatus(file, '1').sessions)).toEqual(['a', 'b']);
  });

  it('does not bring closed sessions back from the backup', () => {
    saveSessions([], file);
    expect(loadSessionsWithStatus(file, '1')).toEqual({ sessions: [], loaded: true });
  });
});
