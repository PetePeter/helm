import { describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../src/session/manager.js';
import { sweepEtaOverruns, type EtaOverrunDeps } from '../src/session/eta-overrun-watchdog.js';
import type { SessionInfo } from '../src/types/session.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function session(id: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name: id, cliType: 'claude-code', processId: 1, ...extra };
}

/** A worker whose 20-minute estimate opened at T0. */
function worker(extra: Partial<SessionInfo> = {}): SessionInfo {
  return session('worker', { eta: { at: T0 + 20 * MIN, setAt: T0, startedAt: T0, firstAt: T0 + 20 * MIN }, ...extra });
}

/** idleAfter: stops needed before the session reads idle (Infinity = never). */
function setup(sessions: SessionInfo[], percent = 50, idleAfter = 1, delivered = true) {
  const manager = new SessionManager();
  for (const s of sessions) manager.addSession(s, true);
  let now = T0;
  const stopped: string[] = [];
  const nudges: Array<{ id: string; text: string }> = [];
  const order: string[] = [];
  /** The stops, counted from 1, that find a prompt open. */
  const atPrompt = new Set<number>();
  let stopCalls = 0;
  const deps: EtaOverrunDeps = {
    sessions: manager,
    percentFor: () => percent,
    stop: async (id) => {
      if (atPrompt.has(++stopCalls)) return false;
      stopped.push(id); order.push('stop');
      return true;
    },
    isIdle: () => stopped.length >= idleAfter,
    sleep: async (ms) => { order.push(`sleep ${ms}`); },
    nudge: async (id, text) => { nudges.push({ id, text }); order.push('nudge'); return delivered; },
    now: () => now,
  };
  return {
    manager, stopped, nudges, order, atPrompt,
    sweepAt: async (minutes: number) => { now = T0 + minutes * MIN; await sweepEtaOverruns(deps); },
  };
}

describe('sweepEtaOverruns', () => {
  it('fires once the estimate is overrun by the threshold, not before', async () => {
    const t = setup([worker()]);
    await t.sweepAt(29.9);
    expect(t.stopped).toEqual([]);
    await t.sweepAt(30);
    expect(t.stopped).toEqual(['worker']);
    expect(t.nudges).toHaveLength(1);
    expect(t.nudges[0].text).not.toMatch(/\n/);
  });

  it('nudges only once a stop has left the session idle, so the submit is not eaten mid-cancel', async () => {
    const t = setup([worker()], 50, 3);
    await t.sweepAt(30);
    expect(t.order).toEqual(['stop', 'sleep 3000', 'stop', 'sleep 3000', 'stop', 'sleep 3000', 'nudge']);
  });

  it('gives up without nudging after 5 stops that never leave it idle', async () => {
    const t = setup([worker()], 50, Infinity);
    await t.sweepAt(30);
    expect(t.stopped).toHaveLength(5);
    expect(t.nudges).toEqual([]);
  });

  it('at an open prompt it is not marked, and a later sweep stops and nudges, once', async () => {
    const t = setup([worker()]);
    t.atPrompt.add(1);
    await t.sweepAt(31);
    expect(t.manager.getSession('worker')?.eta).toEqual(worker().eta);
    expect(t.order).toEqual([]);
    await t.sweepAt(32);
    await t.sweepAt(33);
    expect([t.stopped, t.nudges.length]).toEqual([['worker'], 1]);
  });

  it('a prompt that opens after a stop went through ends it: that stop is never repeated', async () => {
    const t = setup([worker()], 50, 2);
    t.atPrompt.add(2);
    await t.sweepAt(31);
    await t.sweepAt(32);
    expect([t.stopped, t.nudges.length]).toEqual([['worker'], 0]);
  });

  it('does not fire twice for the same estimate', async () => {
    const t = setup([worker()]);
    await t.sweepAt(30);
    await t.sweepAt(31);
    await t.sweepAt(45);
    expect(t.stopped).toEqual(['worker']);
  });

  it('points at the orchestrator first, then the creator, then the user', async () => {
    const both = setup([session('orch'), session('maker'), worker({ reportsTo: 'orch', createdBySessionId: 'maker' })]);
    await both.sweepAt(30);
    expect(both.nudges[0].text).toContain('orch');

    const creatorOnly = setup([session('maker'), worker({ createdBySessionId: 'maker' })]);
    await creatorOnly.sweepAt(30);
    expect(creatorOnly.nudges[0].text).toContain('"maker"');

    const nobody = setup([worker()]);
    await nobody.sweepAt(30);
    expect(nobody.nudges[0].text).toMatch(/the user/);
  });

  it('a failed stop still marks the estimate and does not throw', async () => {
    const t = setup([worker()]);
    const manager = t.manager;
    const deps: EtaOverrunDeps = {
      sessions: manager,
      percentFor: () => 50,
      stop: async () => { throw new Error('pty gone'); },
      isIdle: () => true,
      sleep: async () => {},
      nudge: async () => true,
      now: () => T0 + 30 * MIN,
    };
    await expect(sweepEtaOverruns(deps)).resolves.toBeUndefined();
    expect(manager.getSession('worker')?.eta?.overrunAt).toBe(T0 + 30 * MIN);
  });
});

