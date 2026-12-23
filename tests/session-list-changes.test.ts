/**
 * session_list as a delta — the retrieval half of the session change feed.
 *
 * Real HelmControlService over a real SessionManager and the real feed; only
 * the PTY, config and plan collaborators are stand-ins, because a session row
 * is built from them and nothing here is about what they say.
 */

import { describe, it, expect } from 'vitest';
import { HelmControlService } from '../src/mcp/helm-control-service';
import { SessionManager } from '../src/session/manager';
import { parseSessionFeedCursor } from '../src/session/session-change-feed';
import { unusedPlanAttachmentManager } from './helpers/plan-attachment-manager.js';

function makeService() {
  const sessionManager = new SessionManager();
  const service = new HelmControlService(
    { getForDirectory: () => [], getItem: () => null, exportAll: () => ({}) } as never,
    sessionManager,
    { has: () => true } as never,
    {
      getCliTypeEntry: () => ({}),
      getCliTypeLabel: (ref: string) => ref,
      getWorkingDirectories: () => [],
    } as never,
    unusedPlanAttachmentManager(),
  );
  service.sessionChangeFeed.attach(sessionManager);
  const add = (id: string) => sessionManager.addSession({ id, name: id, cliType: 'claude', processId: 1 }, true);
  return { service, sessionManager, add };
}

describe('HelmControlService.listSessionChanges', () => {

  it('returns only the rows that changed, carrying their new values', () => {
    const { service, sessionManager, add } = makeService();
    add('a');
    add('b');
    const first = service.listSessionChanges(null);

    sessionManager.updateSession('b', { activityLevel: 'active' });
    const second = service.listSessionChanges({ epoch: first.epoch, seq: first.seq });

    expect(second.full).toBe(false);
    expect(second.sessions).toHaveLength(1);
    expect(second.sessions[0]).toMatchObject({ id: 'b', activityLevel: 'active' });
    expect(second.seq).toBeGreaterThan(first.seq);
  });

  it('names a closed session in removed and sends no row for it', () => {
    const { service, sessionManager, add } = makeService();
    add('a');
    add('b');
    const first = service.listSessionChanges(null);

    sessionManager.removeSession('a');
    const second = service.listSessionChanges({ epoch: first.epoch, seq: first.seq });

    expect(second.sessions).toEqual([]);
    expect(second.removed).toEqual(['a']);
  });

  it('gives the whole list to a cursor from before a restart', () => {
    const { service, add } = makeService();
    add('a');

    const reply = service.listSessionChanges({ epoch: 'the-previous-run', seq: 1 });

    expect(reply.full).toBe(true);
    expect(reply.sessions.map((s) => s.id)).toEqual(['a']);
  });
});

describe('parseSessionFeedCursor', () => {

  it('reads anything else as no cursor, so the caller is given everything', () => {
    expect(parseSessionFeedCursor(undefined, 7)).toBeNull();
    expect(parseSessionFeedCursor('', 7)).toBeNull();
    expect(parseSessionFeedCursor('e1', '')).toBeNull();
    expect(parseSessionFeedCursor('e1', 'soon')).toBeNull();
    expect(parseSessionFeedCursor('e1', -1)).toBeNull();
    expect(parseSessionFeedCursor('e1', 1.5)).toBeNull();
  });
});
