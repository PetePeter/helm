/**
 * SessionChangeFeed — the sequence a far-away session list catches up from.
 *
 * Real feed over a real SessionManager where the wiring matters; the rest is
 * the cursor arithmetic, whose every wrong answer is a phone showing a list
 * that is quietly not the desktop's.
 */

import { describe, it, expect } from 'vitest';
import { SessionChangeFeed } from '../src/session/session-change-feed';
import { EventEmitter } from 'node:events';
import type { ScheduledTask } from '../src/types/scheduled-task';

function feedAt(epoch = 'e1', maxTombstones?: number): SessionChangeFeed {
  return new SessionChangeFeed({ epoch, maxTombstones });
}

describe('SessionChangeFeed cursors', () => {

  it('answers a cursor from another epoch with everything — a restart is not a gap to guess at', () => {
    const feed = feedAt('after-restart');
    feed.touch('a');
    expect(feed.since({ epoch: 'before-restart', seq: 1 })).toEqual({ full: true });
  });

  it('answers a cursor ahead of the feed with everything', () => {
    const feed = feedAt();
    feed.touch('a');
    expect(feed.since({ epoch: 'e1', seq: 99 })).toEqual({ full: true });
  });

  it('reports only what moved after the cursor', () => {
    const feed = feedAt();
    feed.touch('a');
    feed.touch('b');
    const cursor = { epoch: 'e1', seq: feed.seq };
    feed.touch('c');
    feed.touch('a');
    // Order carries no meaning: the reader merges by id.
    expect(feed.since(cursor)).toEqual({ full: false, changed: expect.arrayContaining(['a', 'c']), removed: [] });
    expect((feed.since(cursor) as { changed: string[] }).changed).toHaveLength(2);
  });

  it('reports a session that came back as changed and no longer as removed', () => {
    const feed = feedAt();
    feed.touch('a');
    const cursor = { epoch: 'e1', seq: feed.seq };
    feed.remove('a');
    feed.touch('a');
    expect(feed.since(cursor)).toEqual({ full: false, changed: ['a'], removed: [] });
  });

  it('gives everything to a cursor older than a removal it has had to forget', () => {
    const feed = feedAt('e1', 2);
    const old = { epoch: 'e1', seq: feed.seq };
    feed.remove('a');
    feed.remove('b');
    const recent = { epoch: 'e1', seq: feed.seq };
    feed.remove('c');

    // 'a' was forgotten to make room: a reader that never heard of it going
    // cannot be told, so it must take the whole list.
    expect(feed.since(old)).toEqual({ full: true });
    expect(feed.since(recent)).toEqual({ full: false, changed: [], removed: ['c'] });
  });
});

describe('SessionChangeFeed following a TodoManager', () => {

  it('moves only the rows whose scheduled clock flips on scheduler events', () => {
    const scheduler = Object.assign(new EventEmitter(), { tasks: [] as ScheduledTask[], listTasks() { return this.tasks; } });
    const task = (id: string, targetSessionId: string, status = 'pending') => ({
      id, title: id, mode: 'direct', status, targetSessionId, scheduleKind: 'once',
      scheduledTime: new Date(2030, 0, 1),
    }) as unknown as ScheduledTask;
    const feed = feedAt();
    feed.attachScheduler(scheduler);

    let cursor = { epoch: 'e1', seq: feed.seq };
    scheduler.tasks = [task('t1', 's1')];
    scheduler.emit('task:changed');
    expect(feed.since(cursor)).toEqual({ full: false, changed: ['s1'], removed: [] });

    cursor = { epoch: 'e1', seq: feed.seq };
    scheduler.emit('task:changed');
    expect(feed.seq).toBe(cursor.seq);

    scheduler.tasks = [task('t1', 's2')];
    scheduler.emit('task:changed');
    expect(feed.since(cursor)).toEqual({ full: false, changed: expect.arrayContaining(['s1', 's2']), removed: [] });

    cursor = { epoch: 'e1', seq: feed.seq };
    scheduler.tasks = [task('t1', 's2', 'completed')];
    scheduler.emit('task:deleted');
    expect(feed.since(cursor)).toEqual({ full: false, changed: ['s2'], removed: [] });

    feed.dispose();
    expect(scheduler.listenerCount('task:changed')).toBe(0);
  });
});
