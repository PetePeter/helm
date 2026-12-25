/**
 * A handover note is text to read: a key name in braces inside it must reach the terminal as written,
 * never as a key press that submits the note in pieces. Real handover, delivery and PtyManager over a scripted PTY.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createAdminHandoverDelivery } from '../src/electron/ipc/profile-runtime-routing.js';
import { PtyManager } from '../src/session/pty-manager.js';

describe('a handover note on the admin profile', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('arrives whole, with key names in braces as text and one submit', async () => {
    const session = { id: 'literal-note', name: 'One', cliType: 'copilot', processId: 1 };
    const writes: string[] = [];
    let print: (data: string) => void = () => {};
    const ptyManager = new PtyManager({ spawn: () => ({
      pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
      onData: (cb: (data: string) => void) => { print = cb; },
      write: (data: string) => { writes.push(data); if (data === '\r') setTimeout(() => print('ok'), 50); },
    }) as any });
    ptyManager.spawn({ sessionId: session.id, command: '' });
    print('\x1b[?2004h> ');
    const sessionManager = Object.assign(new EventEmitter(), {
      getSession: (id: string) => (id === session.id ? session : null),
    });
    const configLoader = { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r' }) };
    const handover = createAdminHandoverDelivery(
      { userProfileId: '1', sessionManager, configLoader } as any, ptyManager, { notifyLlmDirected: () => {} } as any,
      {}, 0, { requireAdmin: () => {} } as any,
    );
    const note = 'Press {Enter} twice, then {Ctrl+C}, {Wait 500} and {NoSend}; config is {"a":{"b":1}}.';

    handover.arm(session.id, note, { floorMs: 0 });
    handover.sendNow(session.id);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(writes.join('').replace(/\x1b\[20[01]~/g, '')).toBe(`${note}\r`);
    expect(handover.isPending(session.id)).toBe(false);
    handover.dispose();
  });
});
