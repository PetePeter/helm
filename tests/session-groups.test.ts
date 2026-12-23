/**
 * Tests for session-groups.ts — pure grouping, nav list, and reorder logic.
 */

import { describe, it, expect } from 'vitest';
import type { Session } from '../renderer/state';
import {
  pathsMatch,
  resolveGroupDisplayName,
  groupSessionsByDirectory,
  filterVisibleSessions,
} from '../renderer/session-groups';
import type { SessionGroupPrefs } from '../renderer/session-groups';

// ============================================================================
// Helpers
// ============================================================================

function makeSession(id: string, workingDir: string, name = id): Session {
  return { id, name, cliType: 'claude-code', processId: 1000 + parseInt(id.replace(/\D/g, '') || '0'), workingDir };
}

describe('filterVisibleSessions', () => {
  const sessions: Session[] = [
    { ...makeSession('active', '/repo'), hidden: true },
    { ...makeSession('hidden', '/repo'), hidden: true },
    makeSession('visible', '/repo'),
    { ...makeSession('remote-hidden', '/repo'), hidden: true, remote: { peerId: 'peer-a', sessionId: 'remote-1' } },
  ];

  it('keeps ordinary hidden sessions out while retaining the active hidden session', () => {
    expect(filterVisibleSessions(sessions, 'active', false).map(session => session.id))
      .toEqual(['active', 'visible', 'remote-hidden']);
  });
});

// ============================================================================
// dirDisplayName
// ============================================================================

// ============================================================================
// resolveGroupDisplayName
// ============================================================================

describe('resolveGroupDisplayName', () => {

  describe('project matching', () => {
    // Multi-directory projects (canonical + at least one alternate).
    const projects = [
      { name: 'Helm Hub', canonicalPath: 'X:\\coding\\helm-hub', alternatePaths: ['X:\\coding\\helm-hub-worktree'] },
      { name: 'Work App', canonicalPath: '/home/user/work', alternatePaths: ['/home/user/work-v2'] },
    ];

    it('project identity takes priority over configured directory aliases', () => {
      expect(resolveGroupDisplayName('X:\\coding\\helm-hub', [{ name: 'Custom Dir Name', path: 'X:\\coding\\helm-hub' }], projects)).toBe('Helm Hub - helm-hub');
    });
  });
});

describe('pathsMatch', () => {
  it('matches equivalent separator spellings', () => {
    expect(pathsMatch('X:\\coding\\gamepad-cli-hub', 'X:/coding/gamepad-cli-hub')).toBe(true);
  });
});

describe('groupSessionsByDirectory', () => {
  const sessions: Session[] = [
    makeSession('s1', 'X:\\coding\\project-a'),
    makeSession('s2', 'X:\\coding\\project-b'),
    makeSession('s3', 'X:\\coding\\project-a'),
    makeSession('s4', 'X:\\coding\\project-b'),
    makeSession('s5', 'X:\\coding\\project-c'),
  ];

  const getDir = (id: string) => sessions.find(s => s.id === id)?.workingDir || '';

  it('falls back to session.workingDir when getDir returns empty', () => {
    const s = [makeSession('s1', 'X:\\fallback\\dir')];
    const groups = groupSessionsByDirectory(s, () => '', { order: [], collapsed: [] });
    expect(groups).toHaveLength(1);
    expect(groups[0].dirPath).toBe('X:\\fallback\\dir');
  });

  it('groups by projectPath before concrete working directory', () => {
    const projectSessions = [
      { ...makeSession('s1', 'X:\\coding\\repo\\packages\\ui'), projectPath: 'X:\\coding\\repo' },
      { ...makeSession('s2', 'X:\\coding\\repo\\apps\\desktop'), projectPath: 'X:\\coding\\repo' },
    ];
    const groups = groupSessionsByDirectory(
      projectSessions,
      id => projectSessions.find(s => s.id === id)?.workingDir || '',
      { order: [], collapsed: [] },
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].dirPath).toBe('X:\\coding\\repo');
    expect(groups[0].sessions.map(session => session.id)).toEqual(['s1', 's2']);
  });

  // ── Bookmarked directories ──

  it('does not duplicate group when bookmarked dir also has active sessions', () => {
    const prefs: SessionGroupPrefs = {
      order: [],
      collapsed: [],
      bookmarked: ['X:\\coding\\project-a'],
    };
    const groups = groupSessionsByDirectory(sessions, getDir, prefs);
    const matching = groups.filter(g => g.dirPath === 'X:\\coding\\project-a');
    expect(matching).toHaveLength(1);
    expect(matching[0].sessions.length).toBeGreaterThan(0);
  });
});

// ============================================================================
// buildFlatNavList
// ============================================================================

// ============================================================================
// findNavIndexBySessionId
// ============================================================================

// ============================================================================
// moveGroupUp / moveGroupDown
// ============================================================================

// ============================================================================
// toggleCollapse
// ============================================================================
