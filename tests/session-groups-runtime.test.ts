/**
 * Tests for runtime session groups — buildSessionGroups + buildFlatNavList
 * interplay with RuntimeGroup exclusive membership.
 */

import { describe, it, expect } from 'vitest';
import type { Session } from '../renderer/state';
import { buildSessionGroups } from '../renderer/session-groups';
import type { SessionGroupPrefs } from '../renderer/session-groups';
import { type RuntimeGroup } from '../src/types/runtime-group';

// ============================================================================
// Helpers
// ============================================================================

function makeSession(id: string, workingDir: string, name = id): Session {
  return { id, name, cliType: 'claude-code', processId: 1000 + parseInt(id.replace(/\D/g, '') || '0'), workingDir };
}

/** getDir resolves each session id to its own workingDir. */
function makeGetDir(sessions: Session[]): (id: string) => string {
  const map = new Map(sessions.map(s => [s.id, s.workingDir]));
  return (id: string) => map.get(id) ?? '';
}

function makeRuntimeGroup(id: string, name: string, sessionIds: string[], collapsed = false): RuntimeGroup {
  return { id, name, sessionIds, collapsed, createdAt: 1, updatedAt: 1 };
}

const emptyPrefs: SessionGroupPrefs = { order: [], collapsed: [] };

// ============================================================================
// buildSessionGroups
// ============================================================================

describe('buildSessionGroups', () => {
  it('G1: runtime group claims a session, excluding it from its directory group', () => {
    const s1 = makeSession('s1', 'X:\\dirA');
    const s2 = makeSession('s2', 'X:\\dirA');
    const sessions = [s1, s2];
    const rgs = [makeRuntimeGroup('g1', 'G', ['s1'])];

    const groups = buildSessionGroups(sessions, makeGetDir(sessions), emptyPrefs, rgs);

    const runtimeGroup = groups.find(g => g.kind === 'runtime' && g.groupId === 'g1');
    expect(runtimeGroup).toBeDefined();
    expect(runtimeGroup!.sessions.map(s => s.id)).toEqual(['s1']);

    const dirGroup = groups.find(g => g.kind === 'directory' && g.dirPath === 'X:\\dirA');
    expect(dirGroup).toBeDefined();
    expect(dirGroup!.sessions.map(s => s.id)).toEqual(['s2']);
  });

  it('G4: directory drops out entirely when all its sessions are claimed and it is not bookmarked', () => {
    const s1 = makeSession('s1', 'X:\\dirA');
    const s2 = makeSession('s2', 'X:\\dirA');
    const sessions = [s1, s2];
    const rgs = [makeRuntimeGroup('g1', 'G', ['s1', 's2'])];

    const groups = buildSessionGroups(sessions, makeGetDir(sessions), emptyPrefs, rgs);

    const dirGroup = groups.find(g => g.kind === 'directory' && g.dirPath === 'X:\\dirA');
    expect(dirGroup).toBeUndefined();

    // The runtime group still holds both sessions.
    const runtimeGroup = groups.find(g => g.groupId === 'g1');
    expect(runtimeGroup!.sessions.map(s => s.id)).toEqual(['s1', 's2']);
  });
});

describe('buildSessionGroups — attached remote rows stay out of local groups', () => {
  const remote = (id: string, peerId: string, dir = '/w/proj'): Session =>
    ({ ...makeSession(id, dir), remote: { peerId, sessionId: `${id}-there` } });

  it('runtime groups cannot claim Remote rows', () => {
    const sessions = [remote('r1', 'p1')];
    const groups = buildSessionGroups(sessions, makeGetDir(sessions), emptyPrefs, [makeRuntimeGroup('g1', 'G', ['r1'])]);
    expect(groups).toMatchObject([{ kind: 'runtime', groupId: 'g1', sessions: [] }]);
  });
});
