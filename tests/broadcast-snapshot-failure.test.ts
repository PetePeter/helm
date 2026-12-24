/**
 * A broadcast while the process list fails, as on a busy PC: "unknown" must never read as "no sessions",
 * and nothing is written without proof that the CLI is live.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { SESSIONS_UNCHECKED } from '../src/session/broadcast-service.js';
import { ParentProbe } from '../src/session/process-parents.js';
import { buildBroadcastSession, SHELL_PID } from './fixtures/broadcast-session.js';

const NOTICE = { requestId: 'request-0001', text: 'hello' };

type Look = 'ok' | 'fails' | Promise<unknown>;

/** `looks` are the process lists to come, in order; after them every one works. */
function build(looks: Look[] = [], onWrite?: Parameters<typeof buildBroadcastSession>[0]) {
  const probe = new ParentProbe(async () => {
    const look = looks.shift() ?? 'ok';
    if (look === 'fails') throw new Error('timed out');
    if (look !== 'ok') await look;
    return new Set([SHELL_PID]);
  }, 0);
  return { ...buildBroadcastSession(onWrite, probe), looks };
}

const texts = (writes: string[]) => writes.filter(data => data.includes('hello'));

describe('broadcast while the process list fails', () => {
  beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('says so instead of "no sessions", writes nothing, and the same request works afterwards', async () => {
    const { service, writes, looks } = build(['fails', 'fails']);
    await expect(service.preview()).rejects.toThrow(SESSIONS_UNCHECKED);
    looks.push('fails', 'fails');
    await expect(service.send(NOTICE)).rejects.toThrow(SESSIONS_UNCHECKED);
    expect(writes).toEqual([]);

    await service.send(NOTICE);
    expect(texts(writes)).toHaveLength(1);
  });

  it('finds the sessions when only the first list fails', async () => {
    const { service } = build(['fails']);
    expect((await service.preview()).recipients).toHaveLength(1);
  });

  it('writes nothing and names the reason when the check before the write fails', async () => {
    const { service, writes } = build(['ok', 'fails', 'fails']);
    const { failed } = await service.send(NOTICE);
    expect(failed).toEqual([{ sessionId: 's1', name: 'One', error: SESSIONS_UNCHECKED }]);
    expect(writes).toEqual([]);
  });

  it('still tells who is no recipient for a reason that needs no process list', async () => {
    const { service, session } = build(['fails', 'fails']);
    session.frozen = true;
    expect(await service.preview()).toEqual({ recipients: [], skipped: { frozen: 1 }, skippedTotal: 1 });
  });

  it('writes the text once when the phone gave up on a slow send and tried again', async () => {
    vi.useFakeTimers();
    let finishFirst!: () => void;
    let finishCheck!: () => void;
    const slowFirst = new Promise<void>(resolve => { finishFirst = resolve; });
    const slowCheck = new Promise<void>(resolve => { finishCheck = resolve; });
    const { service, writes } = build(['fails', slowFirst, slowCheck]);
    const answers = [service.send(NOTICE)];
    await vi.advanceTimersByTimeAsync(4_000);
    answers.push(service.send(NOTICE)); // the sessions are still being chosen
    finishFirst();
    await vi.advanceTimersByTimeAsync(3_000);
    answers.push(service.send(NOTICE)); // the check before the write still runs
    for (const answer of await Promise.all(answers)) {
      expect(answer.queued).toEqual([{ sessionId: 's1', name: 'One', reason: 'sending' }]);
    }
    expect(writes).toEqual([]);

    finishCheck();
    await vi.advanceTimersByTimeAsync(30_000);
    const { sent, queued } = await service.send(NOTICE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect([...sent, ...queued].map(entry => entry.sessionId)).toEqual(['s1']);
    expect(queued.map(entry => entry.reason)).not.toContain('sending');
    expect(texts(writes)).toHaveLength(1);
  });
});
