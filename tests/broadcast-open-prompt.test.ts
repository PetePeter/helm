/**
 * A broadcast and a session standing at a prompt: the real service, delivery, PtyManager and screen
 * check over a scripted PTY.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createBroadcastServices } from '../src/electron/ipc/broadcast-handlers.js';
import { HelmSessionDeliveryService } from '../src/mcp/services/helm-session-delivery-service.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { scheduleSessionReloadPrompt } from '../src/session/session-reload-prompt.js';
import { CliExitedError, waitWhileStartupPrompt } from '../src/session/startup-prompt-gate.js';
import { StartupPromptWatcher } from '../src/session/startup-prompt-watcher.js';
import type { SessionInfo } from '../src/types/session.js';
import { copilotCommandApproval } from './fixtures/startup-prompts.js';

const ID = 'request-0001';
const PROMPT = `\x1b[H\x1b[2J${copilotCommandApproval}`;
const COMPOSER = '\x1b[H\x1b[2Jworking on it\r\n> ';
/** The CLI left: paste mode off, and the shell's own prompt on a cleared screen. */
const QUIT = '\x1b[?2004l\x1b[2J\x1b[HC:\\work>';
const SHELL_PID = 7;

function build(onWrite: (data: string, print: (data: string) => void) => void = () => {}) {
  const session: SessionInfo = { id: 's1', name: 'One', cliType: 'copilot', processId: 1 };
  const sessions = [session];
  const writes: string[] = [];
  let print: (data: string) => void = () => {};
  const ptyManager = new PtyManager({ spawn: () => ({
    pid: SHELL_PID, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = cb; },
    write: (data: string) => { writes.push(data); onWrite(data, print); },
  }) as any });
  ptyManager.spawn({ sessionId: session.id, command: '' });
  print('\x1b[?2004h');
  const sessionManager = {
    getAllSessions: () => sessions,
    getSession: (id: string) => sessions.find(entry => entry.id === id) ?? null,
    updateSession: (_id: string, patch: Partial<SessionInfo>) => { Object.assign(session, patch); },
  };
  const configLoader = { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r' }) };
  const delivery = new HelmSessionDeliveryService(sessionManager as any, ptyManager, configLoader as any);
  const service = createBroadcastServices({
    runtimeFor: () => ({ sessionManager, configLoader }) as any,
    serviceFor: () => delivery as any,
    ptyManager,
    journal: { findByOriginId: () => null } as any,
    chatBroker: { send: async () => {} } as any,
    probe: { read: async () => new Set([SHELL_PID]) },
  })('profile');
  return { service, session, sessions, sessionManager, ptyManager, writes, delivery, print: (data: string) => print(data) };
}

describe('broadcast to a session at an open prompt', () => {
  beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is skipped with its reason while the prompt is on screen, and a recipient once answered', async () => {
    const { service, writes, print } = build();
    print(PROMPT);
    expect(await service.preview()).toEqual({ recipients: [], skipped: { atPrompt: 1 }, skippedTotal: 1 });
    expect(await service.send({ requestId: ID, text: 'hello' })).toMatchObject({ sent: [], skipped: { atPrompt: 1 } });
    expect(writes).toEqual([]);

    print(COMPOSER);
    expect((await service.preview()).recipients).toHaveLength(1);
  });

  it('gets no text when the prompt opened after the recipients were chosen', async () => {
    const { service, writes, delivery, print } = build();
    const send = delivery.sendNoticeToSession.bind(delivery);
    delivery.sendNoticeToSession = (...args) => { print(PROMPT); return send(...args); };
    const { failed } = await service.send({ requestId: ID, text: 'hello' });
    expect(failed).toEqual([{ sessionId: 's1', name: 'One', error: 'No longer a recipient: atPrompt' }]);
    expect(writes).toEqual([]);
  });

  it('gets no Enter when the prompt opened after the text', async () => {
    const { service, writes } = build((data, print) => { if (data.includes('hello')) print(PROMPT); });
    const { queued } = await service.send({ requestId: ID, text: 'hello' });
    expect(queued).toEqual([{ sessionId: 's1', name: 'One', reason: 'unconfirmed' }]);
    expect(writes).toHaveLength(1);
  });

  it('gets no second Enter when the prompt opened after the first', async () => {
    const { service, writes } = build((data, print) => { if (data === '\r') print(PROMPT); });
    await service.send({ requestId: ID, text: 'hello' });
    await vi.waitFor(async () => {
      const { queued } = await service.send({ requestId: ID, text: 'hello' });
      expect(queued.some(entry => entry.reason === 'sending')).toBe(false);
    }, 20_000);
    expect(writes.filter(data => data === '\r')).toHaveLength(1);
  }, 30_000);

  it('names the same reason when a startup prompt came up while the notice was held', async () => {
    const { delivery, session, writes } = build();
    session.blockedOn = 'startup-prompt';
    await expect(delivery.sendNoticeToSession('s1', 'hello', async () => {})).rejects.toThrow('No longer a recipient: atPrompt');
    expect(writes).toEqual([]);
  });

  it('skips only the session whose screen cannot be read', async () => {
    const { service, sessions, ptyManager, print } = build();
    sessions.push({ id: 's2', name: 'Two', cliType: 'copilot', processId: 1 });
    ptyManager.spawn({ sessionId: 's2', command: '' });
    print('\x1b[?2004h');
    const read = ptyManager.getTerminalViewport.bind(ptyManager);
    ptyManager.getTerminalViewport = async id => { if (id === 's1') throw new Error('screen gone'); return read(id); };

    expect(await service.preview()).toEqual({
      recipients: [{ sessionId: 's2', name: 'Two', kind: 'individual' }], skipped: { notReady: 1 }, skippedTotal: 1,
    });
    const result = await service.send({ requestId: ID, text: 'hello' });
    expect(result.failed).toEqual([]);
    expect([...result.sent, ...result.queued].map(entry => entry.sessionId)).toEqual(['s2']);
  });
});

describe('a CLI that quits while the Enter of a notice is held at a startup prompt', () => {
  beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it.each(['startup', 'handover'])('stops what is queued behind the notice after a %s: the shell gets nothing', async (queue) => {
    const { session, sessionManager, ptyManager, writes, delivery, print } = build((data, show) => { if (data.includes('hello')) show(PROMPT); });
    const watcher = new StartupPromptWatcher({
      getPrompts: () => [],
      updateSession: (_id, updates) => { Object.assign(session, updates); },
      readScreen: id => ptyManager.getTerminalViewport(id),
      hasCliExited: id => ptyManager.hasCliLeftShell(id),
    });
    ptyManager.on('data', (id: string, data: string) => watcher.processOutput(id, data));
    let answered = false;
    ptyManager.setDeliveryGate((id, isCancelled) => waitWhileStartupPrompt(id, {
      getSession: () => session,
      isAlive: sid => ptyManager.has(sid),
      // The CLI quits just as the hold ends, once the watch has forgotten the prompt.
      isHeld: async sid => {
        const held = await watcher.isHoldingDelivery(sid);
        if (!held && answered && !ptyManager.hasCliLeftShell(sid)) print(QUIT);
        return held;
      },
      hasCliExited: sid => ptyManager.hasCliLeftShell(sid),
      wasPrompted: sid => watcher.wasPrompted(sid),
    }, isCancelled));
    watcher.watch({ sessionId: 's1', cliType: 'copilot' });

    let handoverPending = queue === 'handover';
    let settle: () => void = () => {};
    const settled = new Promise<void>(resolve => { settle = resolve; });
    if (queue === 'handover') delivery.setHandoverDelivery({ isPending: () => handoverPending, whenSettled: () => settled } as any);
    else scheduleSessionReloadPrompt({
      sessionId: 's1', cliSessionName: 'new', isResume: false, cfg: { initialPromptDelay: 100 } as any,
      sessionManager: sessionManager as any, ptyManager,
    });

    const outcome = (sent: Promise<unknown>) => sent.catch((error: unknown) => error);
    const notice = outcome(delivery.sendNoticeToSession('s1', 'hello', async () => {}));
    const chat = outcome(delivery.sendDesktopChatTextToSession('s1', 'dir'));
    const secondNotice = outcome(delivery.sendNoticeToSession('s1', 'second', async () => {}));
    await vi.advanceTimersByTimeAsync(0);
    handoverPending = false;
    settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.blockedOn).toBe('startup-prompt');
    expect(writes).toHaveLength(1);

    answered = true;
    print(COMPOSER);
    watcher.markReady('s1');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ptyManager.hasCliLeftShell('s1')).toBe(true);
    expect(watcher.wasPrompted('s1')).toBe(false);
    expect(writes).toHaveLength(1);
    expect(await notice).toEqual({ verified: false, targetBusy: false });
    expect(await secondNotice).toBeInstanceOf(CliExitedError);
    // Behind a handover the chat was answered when it was queued.
    if (queue === 'startup') expect(await chat).toBeInstanceOf(CliExitedError);
    else expect(await chat).toMatchObject({ deliveryStatus: 'held-for-handover' });
    watcher.dispose();
  });
});
