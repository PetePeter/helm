import { describe, it, expect } from 'vitest';
import { sortSessions } from '../renderer/sort-logic.js';
import type { Session } from '../renderer/state.js';

// ============================================================================
// Helpers
// ============================================================================

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return { name: '', cliType: '', processId: 0, ...overrides };
}

const noopState = () => 'idle';
const noopDir = () => '';

// ============================================================================
// sortSessions
// ============================================================================

describe('sortSessions', () => {

  describe('sort by name', () => {

    it('sorts numbered names naturally: s4 before s10 (E8)', () => {
      const numbered = ['s10', 's4', 's9', 's1'].map(name => makeSession({ id: name, name }));
      expect(sortSessions(numbered, 'name', 'asc', noopState, noopDir).map(s => s.name)).toEqual(['s1', 's4', 's9', 's10']);
    });
  });

  it('breaks ties deterministically by name, cliType, directory, then id', () => {
    const sessions = [
      makeSession({ id: 'b', name: 'Same', cliType: 'claude-code' }),
      makeSession({ id: 'a', name: 'Same', cliType: 'claude-code' }),
      makeSession({ id: 'c', name: 'Same', cliType: 'copilot-cli' }),
    ];
    const getDir = (id: string): string => id === 'c' ? '/workspace/b' : '/workspace/a';

    const byState = sortSessions(sessions, 'state', 'asc', noopState, getDir);
    expect(byState.map((session) => session.id)).toEqual(['a', 'b', 'c']);

    const byName = sortSessions(sessions, 'name', 'asc', noopState, getDir);
    expect(byName.map((session) => session.id)).toEqual(['a', 'b', 'c']);
  });
});

// ============================================================================
// sortBindingEntries
// ============================================================================

// ============================================================================
// Label exports
// ============================================================================
