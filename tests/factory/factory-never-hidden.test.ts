/**
 * Factory members are never hidden: their factory tree, folded by collapsing an
 * FM or SM, is how they leave view. One rule across the setter, the list filter,
 * the hidden count and the row menu.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '../../src/session/manager.js';
import { filterVisibleSessions } from '../../renderer/session-groups.js';
import { countHiddenSessions } from '../../renderer/hidden-sessions.js';
import { buildContextMenuGroups } from '../../renderer/modals/context-menu-items.js';
import type { Session } from '../../renderer/state.js';
import type { SessionInfo } from '../../src/types/session.js';

describe('factory members are never hidden', () => {
  it('the manager refuses to hide a member but still lets one be shown', () => {
    const manager = new SessionManager({ userProfileId: '1', sessionsFile: join(mkdtempSync(join(tmpdir(), 'helm-hide-')), 'sessions.yaml') });
    manager.addSession({ id: 'w', name: 'w', cliType: 'claude-code', processId: 1, factoryId: 'f1' } as SessionInfo);
    manager.addSession({ id: 'plain', name: 'p', cliType: 'claude-code', processId: 1 } as SessionInfo);

    expect(() => manager.setSessionHidden('w', true)).toThrow(/factory member/);
    expect(manager.getSession('w')?.hidden).toBeUndefined();
    expect(manager.setSessionHidden('w', false).hidden).toBe(false);
    expect(manager.setSessionHidden('plain', true).hidden).toBe(true);
  });

  it('the list shows and does not count a member, even one stored hidden', () => {
    const sessions = [
      { id: 'sm', name: 'sm', cliType: 'claude', processId: 1, hidden: true },
      { id: 'plain', name: 'p', cliType: 'claude', processId: 1, hidden: true },
    ] as Session[];
    const members = new Set(['sm']);

    expect(filterVisibleSessions(sessions, null, false, members).map(s => s.id)).toEqual(['sm']);
    expect(countHiddenSessions(sessions, members)).toBe(1);
  });

  it('the row menu offers no Hide for a member', () => {
    const items = (factoryMember: boolean) => buildContextMenuGroups({
      mode: 'session', targetSessionId: 's', hasSelection: false, isInGrid: false, canSpawn: true, currentGroupName: null,
      session: { locked: false, frozen: false, keepWarm: false, factoryMember },
    }).flatMap(group => group.items.map(item => item.id));

    expect(items(false)).toContain('toggle-hidden');
    expect(items(true)).not.toContain('toggle-hidden');
  });
});
