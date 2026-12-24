import { describe, expect, it, vi } from 'vitest';
import { BroadcastService, SESSIONS_UNCHECKED, type BroadcastDeps } from '../src/session/broadcast-service.js';
import type { SessionInfo } from '../src/types/session.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ID = 'request-0001';

/** Fake delivery and history around the real service. `gates` holds a session's delivery until released. */
function build(patch: Partial<BroadcastDeps> = {}) {
  const sessions: SessionInfo[] = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), cliType: 'claude', processId: 1 }));
  const delivered: Array<[string, string]> = [];
  const history = new Set<string>();
  const gates = new Map<string, Promise<void>>();
  const quit = new Set<string>();
  const deps: BroadcastDeps = {
    sessions: () => sessions,
    facts: async () => ({ cliEntry: () => ({ provider: 'claude' }), isRunning: () => true, hasCliExited: () => false, isCliLive: id => !quit.has(id), isAtPrompt: () => false }),
    deliver: async (sessionId, text, assertStillWanted) => {
      await gates.get(sessionId);
      await assertStillWanted();
      delivered.push([sessionId, text]);
      return { verified: true, targetBusy: false };
    },
    wasDelivered: (sessionId, originId) => history.has(`${sessionId}|${originId}`),
    record: async (sessionId, _text, originId) => { history.add(`${sessionId}|${originId}`); },
    answerWithinMs: 40,
    ...patch,
  };
  const hold = (sessionId: string) => {
    let release!: () => void;
    gates.set(sessionId, new Promise<void>(resolve => { release = resolve; }));
    return release;
  };
  return { service: new BroadcastService(deps), deps, sessions, delivered, history, hold, quit };
}

const ids = (rows: Array<{ sessionId: string }>) => rows.map(row => row.sessionId);

describe('BroadcastService', () => {
  it('works the recipients out again when sending', async () => {
    const { service, sessions, delivered } = build();
    expect((await service.preview()).recipients).toHaveLength(3);
    sessions[1].frozen = true;
    const result = await service.send({ requestId: ID, text: 'hello' });
    expect(ids(result.sent)).toEqual(['a', 'c']);
    expect(result.skipped).toEqual({ frozen: 1 });
    expect(delivered.map(([id]) => id)).toEqual(['a', 'c']);
  });

  it('still writes to an API tool when the CLIs cannot be checked right before the write', async () => {
    const { service, deps, sessions, delivered } = build();
    sessions[0].apiTool = true;
    let live: boolean | null = true;
    deps.facts = async () => ({
      cliEntry: type => type === 'api' ? { api: {} } : { provider: 'claude' },
      isRunning: () => true, hasCliExited: () => false, isCliLive: () => live, isAtPrompt: () => false,
    });
    sessions[0].cliType = 'api';
    const { deliver } = deps;
    deps.deliver = (...args) => { live = null; return deliver(...args); };
    const { sent, failed } = await service.send({ requestId: ID, text: 'hello' });
    expect(ids(sent)).toEqual(['a']);
    expect(failed.map(({ sessionId, error }) => [sessionId, error])).toEqual([['b', SESSIONS_UNCHECKED], ['c', SESSIONS_UNCHECKED]]);
    expect(ids(delivered.map(([sessionId]) => ({ sessionId })))).toEqual(['a']);
  });

  it('never lets one failing or waiting recipient stop the others', async () => {
    const { service, hold, deps, history } = build();
    const deliver = deps.deliver;
    deps.deliver = async (id, text, check) => {
      if (id === 'a') throw new Error('pty broke');
      return deliver(id, text, check);
    };
    hold('b');
    const result = await service.send({ requestId: ID, text: 'hello' });
    expect(result.failed).toEqual([{ sessionId: 'a', name: 'A', error: 'pty broke' }]);
    expect(result.queued).toEqual([{ sessionId: 'b', name: 'B', reason: 'sending' }]);
    expect(ids(result.sent)).toEqual(['c']);
    expect([...history]).toEqual([`c|broadcast:${ID}`]);
  });

  it.each([
    ['frozen', (s: SessionInfo) => { s.frozen = true; }],
    ['notReady', (s: SessionInfo, quit: Set<string>) => { quit.add(s.id); }],
  ])('does not write to a queued recipient that became %s after the answer', async (reason, change) => {
    const { service, sessions, delivered, history, hold, quit } = build();
    const release = hold('b');
    expect(ids((await service.send({ requestId: ID, text: 'hello' })).queued)).toEqual(['b']);
    change(sessions[1], quit);
    release();
    await vi.waitFor(async () => {
      const repeat = await service.send({ requestId: ID, text: 'hello' });
      expect(repeat.failed).toEqual([{ sessionId: 'b', name: 'B', error: `No longer a recipient: ${reason}` }]);
    });
    expect(delivered.map(([id]) => id)).not.toContain('b');
    expect(history.has(`b|broadcast:${ID}`)).toBe(false);
  });

  it('sends once for a repeated request id, also while the first send still runs', async () => {
    const { service, delivered, hold } = build();
    const release = hold('a');
    const first = service.send({ requestId: ID, text: 'hello' });
    const second = service.send({ requestId: ID, text: 'hello' });
    release();
    expect(await second).toEqual(await first);
    await service.send({ requestId: ID, text: 'hello' });
    expect(delivered.map(([id]) => id).sort()).toEqual(['a', 'b', 'c']);
    await expect(service.send({ requestId: ID, text: 'other' })).rejects.toThrow('different notice');
  });

  it('after a restart, resends only to recipients with no history row', async () => {
    const before = build();
    const deliver = before.deps.deliver;
    before.deps.deliver = async (id, text, check) => {
      if (id === 'b') throw new Error('pty broke');
      return deliver(id, text, check);
    };
    await before.service.send({ requestId: ID, text: 'hello' });

    const after = build({ wasDelivered: before.deps.wasDelivered });
    const result = await after.service.send({ requestId: ID, text: 'hello' });
    expect(after.delivered.map(([id]) => id)).toEqual(['b']);
    expect(ids(result.sent)).toEqual(['a', 'b', 'c']);
  });

  it('keeps an unfinished request past the size limit, and evicts only finished ones when adding', async () => {
    const { service, delivered, hold } = build({ answerWithinMs: 1 });
    const release = hold('a');
    await service.send({ requestId: 'pending-request', text: 'hello' });
    for (let i = 0; i < 205; i++) await service.send({ requestId: `filler-${i}-xxxx`, text: 'x' });
    const countB = () => delivered.filter(([id, text]) => id === 'b' && text === 'hello').length;
    expect(ids((await service.send({ requestId: 'pending-request', text: 'hello' })).queued)).toEqual(['a']);
    expect(countB()).toBe(1);
    release();
    await vi.waitFor(() => expect(delivered.filter(([id]) => id === 'a')).toHaveLength(206));
  });
});
