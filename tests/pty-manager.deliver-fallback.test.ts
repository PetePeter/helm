/**
 * PtyManager.deliverText framing — the DEC 2004 decision the main process makes
 * from the PTY output stream, with no xterm to ask. Once the fallback for a
 * never-rendered session; now the default `pty` delivery path for every session.
 *
 * Routing between this path and the renderer lives in
 * pty-manager.direct-delivery.test.ts; this file stays on bytes and ordering,
 * which is what the head-loss bug was about.
 *
 * Real PtyManager and a fake PTY that records the exact write calls.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PtyManager } from '../src/session/pty-manager.js';
import type { PtyProcess, PtyFactory } from '../src/session/pty-manager.js';
import {
  BRACKETED_PASTE_POLL_MS,
  BRACKETED_PASTE_READY_BUDGET_MS,
  SUBMIT_SETTLE_DELAY_MS,
} from '../src/session/delivery-context.js';

const ENABLE = '\x1b[?2004h';
const DISABLE = '\x1b[?2004l';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const MULTILINE = 'first line\nsecond line\nthird line';

function createRecordingPty(): {
  pty: PtyProcess;
  writes: string[];
  triggerData: (data: string) => void;
  triggerExit: (exitCode: number) => void;
} {
  const writes: string[] = [];
  let dataCallback: ((data: string) => void) | undefined;
  let exitCallback: ((exit: { exitCode: number; signal?: number }) => void) | undefined;

  const pty: PtyProcess = {
    pid: 4242,
    write: (data: string) => { writes.push(data); },
    resize: () => {},
    kill: () => {},
    onData: (cb) => { dataCallback = cb; },
    onExit: (cb) => { exitCallback = cb; },
  };

  return {
    pty,
    writes,
    triggerData: (data: string) => dataCallback?.(data),
    triggerExit: (exitCode: number) => exitCallback?.({ exitCode }),
  };
}

describe('PtyManager.deliverText — main-process framing', () => {
  let mock: ReturnType<typeof createRecordingPty>;
  let manager: PtyManager;
  /** PTYs handed out by later spawns; empty means "the default mock". */
  let respawnQueue: PtyProcess[];

  beforeEach(() => {
    vi.useFakeTimers();
    mock = createRecordingPty();
    respawnQueue = [];
    const factory: PtyFactory = { spawn: () => respawnQueue.shift() ?? mock.pty };
    manager = new PtyManager(factory);
    // Empty command so the spawn itself writes nothing and `writes` holds
    // only what delivery produced.
    manager.spawn({ sessionId: 's1', command: '' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Run a delivery to completion off the fake clock. Covers the readiness budget
   * (spent in full whenever multi-line text meets a CLI that has not announced
   * the mode), the poll interval the deadline check can overshoot by, and the
   * settle delay before the submit suffix.
   */
  async function deliver(text: string, options?: Parameters<PtyManager['deliverText']>[2]): Promise<void> {
    const done = manager.deliverText('s1', text, options);
    await vi.advanceTimersByTimeAsync(
      BRACKETED_PASTE_READY_BUDGET_MS + BRACKETED_PASTE_POLL_MS + SUBMIT_SETTLE_DELAY_MS * 2,
    );
    await done;
  }

  it('detects the announcement even when node-pty splits the sequence', async () => {
    mock.triggerData('claude ready \x1b[?20');
    mock.triggerData('04h> ');

    await deliver(MULTILINE, { withReturn: true });

    expect(mock.writes[0]).toBe(`${PASTE_START}${MULTILINE}${PASTE_END}`);
  });

  it('writes raw again after the CLI turns the mode off', async () => {
    mock.triggerData(ENABLE);
    mock.triggerData(DISABLE);

    await deliver(MULTILINE, { withReturn: true });

    expect(mock.writes).toEqual([MULTILINE, '\r']);
  });

  it('sends the submit suffix as a separate write after the settle delay', async () => {
    mock.triggerData(ENABLE);

    const done = manager.deliverText('s1', MULTILINE, { withReturn: true });
    await vi.advanceTimersByTimeAsync(0);

    // Coalescing the suffix onto the payload is the bug 5a981b3 fixed: a CR on
    // the tail of a paste block does not submit, so the text sits on the prompt.
    expect(mock.writes).toEqual([`${PASTE_START}${MULTILINE}${PASTE_END}`]);

    await vi.advanceTimersByTimeAsync(SUBMIT_SETTLE_DELAY_MS);
    await done;

    expect(mock.writes).toEqual([`${PASTE_START}${MULTILINE}${PASTE_END}`, '\r']);
  });

  it('sends a submit-only delivery immediately, with no framing and no settle', async () => {
    mock.triggerData(ENABLE);

    const done = manager.deliverText('s1', '', { submitSuffix: '\r' });
    await vi.advanceTimersByTimeAsync(0);
    await done;

    expect(mock.writes).toEqual(['\r']);
  });

  it('does not leak the mode into a new session reusing the id after exit', async () => {
    mock.triggerData(ENABLE);
    mock.triggerExit(0);

    const respawn = createRecordingPty();
    respawnQueue.push(respawn.pty);
    manager.spawn({ sessionId: 's1', command: '' });

    await deliver(MULTILINE, { withReturn: true });

    expect(respawn.writes).toEqual([MULTILINE, '\r']);
  });

  it('does not leak the mode into a new session reusing the id after kill', async () => {
    mock.triggerData(ENABLE);
    manager.kill('s1');

    const respawn = createRecordingPty();
    respawnQueue.push(respawn.pty);
    manager.spawn({ sessionId: 's1', command: '' });

    await deliver(MULTILINE, { withReturn: true });

    expect(respawn.writes).toEqual([MULTILINE, '\r']);
  });
});
