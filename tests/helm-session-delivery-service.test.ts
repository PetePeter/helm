/**
 * HelmSessionDeliveryService tests — envelope framing and text delivery.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CliExitedError } from '../src/session/startup-prompt-gate.js';
import { pendingStartup, scheduleSessionReloadPrompt } from '../src/session/session-reload-prompt.js';
import { HelmSessionDeliveryService } from '../src/mcp/services/helm-session-delivery-service.js';
import { buildHelmMsgDirective } from '../src/session/intersession-directive.js';
import { ComfyUiSessionHost, registerComfyUiSessionHost } from '../src/session/comfyui/comfyui-session-host.js';
import { cloneDefaultComfyUiConfigForKind } from '../src/session/comfyui/comfyui-config.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTempDir } from '../src/utils/app-paths.js';
import { setDeliveryObserver } from '../src/session/sequence-delivery.js';
import { EventEmitter } from 'node:events';
import { PtyManager } from '../src/session/pty-manager.js';
import { HandoverDelivery } from '../src/session/handover-delivery.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function makeSession(overrides?: Partial<{ id: string; name: string; cliType: string; activityLevel: 'active' | 'inactive' | 'idle'; hooked: boolean }>) {
  return {
    id: overrides?.id ?? 'recv-session',
    name: overrides?.name ?? 'RecvSession',
    cliType: overrides?.cliType ?? 'claude-code',
    ...(overrides?.activityLevel ? { activityLevel: overrides.activityLevel } : {}),
    ...(overrides?.hooked ? { hooked: true } : {}),
  };
}

function makeDeps(opts?: { api?: boolean; helmPreambleForInterSession?: boolean; largeTextAsTempFile?: boolean; clearCommand?: string; receiverSession?: ReturnType<typeof makeSession>; ptyRunning?: boolean }) {
  const receiver = opts?.receiverSession ?? makeSession();
  const sender = makeSession({ id: 'sender-session', name: 'SenderSession' });

  const capturedTexts: string[] = [];

  const sessionManager = {
    getAllSessions: vi.fn(() => [receiver, sender]),
    updateSession: vi.fn(),
    getSession: vi.fn((id: string) => {
      if (id === receiver.id) return receiver;
      if (id === sender.id) return sender;
      return null;
    }),
  };

  const ptyManager = {
    has: vi.fn(() => opts?.ptyRunning ?? true),
    write: vi.fn(),
    // Parameters are spelled out so assertions on mock.calls stay typed.
    deliverText: vi.fn(async (_sessionId: string, _text: string, _options?: unknown) => {}),
    nudgeResize: vi.fn(async () => {}),
  };

  const configLoader = {
    getCliTypeEntry: vi.fn(() => ({
      helmPreambleForInterSession: opts?.helmPreambleForInterSession ?? true,
      largeTextAsTempFile: opts?.largeTextAsTempFile,
      clearCommand: opts?.clearCommand,
      submitSuffix: '\\r',
      ...(opts?.api ? { api: { baseUrl: 'http://x', model: 'm' } } : {}),
    })),
  };

  const service = new HelmSessionDeliveryService(
    sessionManager as any,
    ptyManager as any,
    configLoader as any,
  );

  return { service, sessionManager, ptyManager, configLoader, receiver, sender, capturedTexts };
}

function getSentText(ptyManager: ReturnType<typeof makeDeps>['ptyManager']): string {
  // Prompt chunks carry delivery options; find the first non-empty message body.
  const calls = ptyManager.deliverText.mock.calls;
  const textCall = calls.find((c: any[]) => typeof c[1] === 'string' && c[1].length > 0);
  return textCall ? textCall[1] : '';
}

describe('HelmSessionDeliveryService', () => {
  describe('chat during CLI startup', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    function starting(renameCommand?: string) {
      const deps = makeDeps();
      scheduleSessionReloadPrompt({
        sessionId: deps.receiver.id, cliSessionName: 'new', isResume: false,
        cfg: { initialPromptDelay: 3000, renameCommand } as any,
        sessionManager: deps.sessionManager as any, ptyManager: deps.ptyManager as any,
      });
      return deps;
    }

    it('holds desktop and phone chat in order even without init items', async () => {
      const { service, receiver, ptyManager } = starting();
      const first = service.sendDesktopChatTextToSession(receiver.id, 'desktop-first');
      await vi.advanceTimersByTimeAsync(2500);
      const second = service.sendTextToSession(receiver.id, 'phone-second', {
        senderSessionId: 'mobile:device', senderSessionName: 'Phone',
      });
      await vi.advanceTimersByTimeAsync(499);
      expect(ptyManager.deliverText).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(getSentText(ptyManager)).toContain('desktop-first');
      await vi.runAllTimersAsync();
      await Promise.all([first, second]);
      expect(ptyManager.deliverText.mock.calls.map(c => c[1]).filter(t => /desktop-first|phone-second/.test(t)))
        .toEqual([expect.stringContaining('desktop-first'), expect.stringContaining('phone-second')]);
    });

    it('waits for rename submit recovery after the delay', async () => {
      const { service, receiver, ptyManager } = starting('/rename new');
      const sent = service.sendDesktopChatTextToSession(receiver.id, 'after-rename');
      await vi.advanceTimersByTimeAsync(3000);
      expect(ptyManager.deliverText).toHaveBeenCalledTimes(1);
      expect(getSentText(ptyManager)).toContain('/rename');
      await vi.runAllTimersAsync();
      await sent;
      expect(ptyManager.deliverText.mock.calls.some(c => c[1].includes('after-rename'))).toBe(true);
    });

    it('rejects every queued turn when the CLI quits during start-up, typing none of them', async () => {
      const { service, receiver, ptyManager } = starting('/rename new');
      ptyManager.deliverText.mockImplementationOnce(async () => { throw new CliExitedError(receiver.id); });
      const sent = ['one', 'two'].map(text => service.sendDesktopChatTextToSession(receiver.id, text)
        .then(() => 'sent', (error: unknown) => error));
      await vi.runAllTimersAsync();
      for (const outcome of await Promise.all(sent)) expect(outcome).toBeInstanceOf(CliExitedError);
      expect(ptyManager.deliverText).toHaveBeenCalledTimes(1);
      expect(ptyManager.write).not.toHaveBeenCalled();
    });

    it('rejects a queued turn when the CLI quits while the first prompt is being re-sent', async () => {
      const deps = makeDeps();
      const { service, receiver, ptyManager } = deps;
      (ptyManager as any).getTerminalTail = () => ({ lastOutputAt: 0 });
      let writes = 0;
      ptyManager.deliverText.mockImplementation(async () => {
        // Text and submit land; the verification's re-send finds the CLI gone.
        if (++writes === 3) throw new CliExitedError(receiver.id);
      });
      scheduleSessionReloadPrompt({
        sessionId: receiver.id, cliSessionName: 'new', isResume: false, contextText: 'first prompt',
        cfg: { initialPromptDelay: 0 } as any, fallbackCompleteDelayMs: 0,
        sessionManager: deps.sessionManager as any, ptyManager: ptyManager as any, configLoader: deps.configLoader as any,
      });
      const startup = pendingStartup(receiver as any)!.then(() => 'settled', (error: unknown) => error);
      const sent = service.sendDesktopChatTextToSession(receiver.id, 'dir').then(() => 'sent', (error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await startup).toBeInstanceOf(CliExitedError);
      expect(await sent).toBeInstanceOf(CliExitedError);
      expect(writes).toBe(3);
    });

    it('rejects a held turn when the session closes before release', async () => {
      const { service, receiver, sessionManager, ptyManager } = starting();
      const rejected = expect(service.sendDesktopChatTextToSession(receiver.id, 'never send'))
        .rejects.toThrow('Session closed during startup');
      sessionManager.getSession.mockReturnValue(null);
      await vi.runAllTimersAsync();
      await rejected;
      expect(ptyManager.deliverText).not.toHaveBeenCalled();
    });
  });

  describe('messages behind a pending handover', () => {
    const from = { senderSessionId: 'sender-session', senderSessionName: 'SenderSession' };

    function withHandover() {
      const deps = makeDeps();
      const order: string[] = [];
      const handover = new HandoverDelivery(
        new EventEmitter(),
        new EventEmitter() as any,
        async (_id, text) => { order.push(`handover:${text}`); },
        () => {},
        { floorMs: 0, ceilingMs: 60_000, silenceMs: 0 },
      );
      deps.service.setHandoverDelivery(handover);
      deps.ptyManager.deliverText.mockImplementation(async (_id: string, text: string) => {
        if (text.includes('msg-')) order.push(text.match(/msg-\d/)![0]);
      });
      const settle = async () => {
        await vi.waitFor(() => expect(order.filter(o => o.startsWith('msg-'))).toHaveLength(2));
      };
      return { ...deps, handover, order, settle };
    }

    it('holds phone and chat messages until the handover pastes, then sends them in order', async () => {
      const { service, ptyManager, receiver, handover, order, settle } = withHandover();
      handover.arm(receiver.id, 'note');

      const phone = await service.sendTextToSession(receiver.id, 'msg-1', from);
      const chat = await service.sendDesktopChatTextToSession(receiver.id, 'msg-2');
      // Answered at once, nothing written: a paste now would reset the silence.
      expect(phone.deliveryStatus).toBe('held-for-handover');
      expect(chat.deliveryStatus).toBe('held-for-handover');
      expect(ptyManager.deliverText).not.toHaveBeenCalled();

      await settle();
      expect(order).toEqual(['handover:note', 'msg-1', 'msg-2']);
      handover.dispose();
    });

    it('holds session_send_input keys too — an Esc mid-compaction would disturb the TUI', async () => {
      const { service, ptyManager, receiver, handover, order } = withHandover();
      handover.arm(receiver.id, 'note');

      const keys = await service.sendInputToSession(receiver.id, 'msg-1', { ...from, verify: false });
      expect(keys.deliveryStatus).toBe('held-for-handover');
      expect(ptyManager.deliverText).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(order).toEqual(['handover:note', 'msg-1']));
      handover.dispose();
    });

    it('sends straight through with no handover pending', async () => {
      const { service, ptyManager, receiver, handover } = withHandover();
      const result = await service.sendTextToSession(receiver.id, 'msg-1', from);
      expect(result.deliveryStatus).not.toBe('held-for-handover');
      expect(ptyManager.deliverText).toHaveBeenCalled();
      handover.dispose();
    });
  });

  describe('wake and freeze', () => {
    const from = { senderSessionId: 'sender-session', senderSessionName: 'SenderSession' };

    it('a delivered message counts as a prompt, re-arming a dormant session', async () => {
      const { service, sessionManager, receiver } = makeDeps();
      await service.sendTextToSession(receiver.id, 'hi', from);
      expect(sessionManager.updateSession).toHaveBeenCalledWith(receiver.id, { lastPromptAt: expect.any(Number) });
    });

    it('a hooked session leaves the cache timer to its UserPromptSubmit hook', async () => {
      const { service, sessionManager, receiver } = makeDeps({ receiverSession: makeSession({ hooked: true }) });
      await service.sendTextToSession(receiver.id, 'hi', { ...from, userPromptSource: 'phone' });
      const patches = sessionManager.updateSession.mock.calls.filter(([id]) => id === receiver.id).map(([, patch]) => patch);
      expect(patches.some(patch => 'lastPromptAt' in patch)).toBe(false);
      expect(patches).toContainEqual({ lastUserPromptAt: expect.any(Number), lastUserPromptSource: 'phone' });
    });

    it('records a phone prompt separately from automated session delivery', async () => {
      const { service, sessionManager, receiver } = makeDeps();
      await service.sendTextToSession(receiver.id, 'hi', { ...from, userPromptSource: 'phone' });
      expect(sessionManager.updateSession).toHaveBeenCalledWith(receiver.id, {
        lastPromptAt: expect.any(Number),
        lastUserPromptAt: expect.any(Number),
        lastUserPromptSource: 'phone',
      });
    });

    it('includes walkthrough context in the desktop envelope', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const walkthrough = { walkthroughId: 'walk', stepId: 'step', kind: 'comment' } as const;
      await service.sendTextToSession(receiver.id, 'show more', { source: 'desktop', walkthrough });
      const sent = getSentText(ptyManager);
      expect(sent).toContain('[HELM_MSG]');
      expect(JSON.parse(sent.slice(sent.indexOf('{'), sent.indexOf('}') + 1))).toMatchObject(walkthrough);
      expect(sent).toContain('show more');
    });

    it('delivers desktop chat CLI turns with a desktop envelope and chat reply routing', async () => {
      const { service, ptyManager, receiver, sessionManager } = makeDeps();
      const origins: string[] = [];
      setDeliveryObserver((_sessionId, origin) => origins.push(origin));

      try {
        await service.sendDesktopChatTextToSession(receiver.id, 'hello from Chat');
      } finally {
        setDeliveryObserver(null);
      }

      const sent = getSentText(ptyManager);
      expect(sent).toContain('[HELM_MSG: expectsResponse=true');
      const envelopeStart = sent.indexOf('{');
      const envelopeEnd = sent.indexOf('}', envelopeStart) + 1;
      expect(JSON.parse(sent.slice(envelopeStart, envelopeEnd))).toMatchObject({
        type: 'inter_llm_message',
        fromSessionId: 'desktop',
        fromSessionName: 'Desktop Chat',
        expectsResponse: true,
      });
      expect(sent.slice(envelopeEnd)).toContain('hello from Chat');
      expect(sent).toContain('EVERY message from desktop Chat with chat_send');
      expect(sent).toContain('mcp__helm__chat_send');
      expect(ptyManager.deliverText).toHaveBeenCalledWith(receiver.id, sent, { writeIntent: 'input' });
      expect(origins).toEqual(['user']);
      expect(sessionManager.updateSession).toHaveBeenCalledWith(receiver.id, {
        lastPromptAt: expect.any(Number),
        lastUserPromptAt: expect.any(Number),
        lastUserPromptSource: 'chat',
      });
    });

    it('keeps desktop chat reply instructions even when inter-session preambles are disabled', async () => {
      const { service, ptyManager, receiver } = makeDeps({ helmPreambleForInterSession: false });

      await service.sendDesktopChatTextToSession(receiver.id, 'hello from Chat');

      expect(getSentText(ptyManager)).toContain('mcp__helm__chat_send');
    });

    it('sends desktop chat text to an API session without adding a session sender tag', async () => {
      const { service, ptyManager, receiver } = makeDeps({ api: true });

      await service.sendDesktopChatTextToSession(receiver.id, 'hello API');

      expect(getSentText(ptyManager)).toBe('hello API');
      expect(ptyManager.deliverText).toHaveBeenCalledWith(receiver.id, 'hello API', { writeIntent: 'input' });
    });

    it('refuses a frozen recipient before anything reaches its PTY', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      (receiver as { frozen?: boolean }).frozen = true;
      await expect(service.sendTextToSession(receiver.id, 'hi', from)).rejects.toThrow(/frozen/);
      expect(ptyManager.deliverText).not.toHaveBeenCalled();
    });
  });


  describe('user notice', () => {
    it('is marked as needing no reply and carries no reply rules, even where the preamble is off', async () => {
      const { service, ptyManager, sessionManager, receiver } = makeDeps({ helmPreambleForInterSession: false });
      await service.sendNoticeToSession(receiver.id, 'office closes {Enter} at 5', async () => {});
      const sent = getSentText(ptyManager);
      expect(sent).toMatch(/^\[HELM_NOTICE\]\{"type":"user_notice"/);
      expect(sent).toContain('office closes {Enter} at 5');
      expect(sent).toContain('No reply is needed');
      expect(sent).not.toContain('[HELM_MSG');
      expect(sent).not.toMatch(/EVERY|expectsResponse/);
      // lastUserPromptAt would settle an open factory_ask question.
      expect(sessionManager.updateSession.mock.calls).toEqual([[receiver.id, { lastPromptAt: expect.any(Number) }]]);
    });

    it('waits behind a handover and drops the text when the recipient no longer qualifies by then', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      let settle!: () => void;
      const settled = new Promise<void>(resolve => { settle = resolve; });
      let pending = true;
      service.setHandoverDelivery({ isPending: () => pending, whenSettled: () => settled } as any);
      let frozen = false;
      const sent = service.sendNoticeToSession(receiver.id, 'hello', async () => { if (frozen) throw new Error('now frozen'); });
      ptyManager.deliverText.mockImplementation(async (_id, _text, options: any) => { await options.guard.check(); });
      const refused = expect(sent).rejects.toThrow('now frozen');
      frozen = true;
      pending = false;
      settle();
      await refused;
    });
  });

  describe('user notice on a real PTY manager', () => {
    beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    /** A real PtyManager over a scripted PTY: `failFrom` is the write that starts throwing. */
    function realPty(failFrom = Infinity) {
      const writes: string[] = [];
      let onData: (data: string) => void = () => {};
      const pty = new PtyManager({ spawn: () => ({
        pid: 7, resize: () => {}, kill: () => {}, onExit: () => {},
        onData: (cb: (data: string) => void) => { onData = cb; },
        write: (data: string) => { if (writes.length >= failFrom) throw new Error('EPIPE'); writes.push(data); },
      }) as any });
      const { sessionManager, configLoader, receiver } = makeDeps();
      pty.spawn({ sessionId: receiver.id, command: '' });
      onData('\x1b[?2004h');
      return { writes, receiver, service: new HelmSessionDeliveryService(sessionManager as any, pty, configLoader as any) };
    }

    it('fails when the text could not be written', async () => {
      const { service, receiver } = realPty(0);
      await expect(service.sendNoticeToSession(receiver.id, 'hello', async () => {})).rejects.toThrow('could not be written');
    });

    it('is unconfirmed when only the submit could not be written', async () => {
      const { service, receiver, writes } = realPty(1);
      await expect(service.sendNoticeToSession(receiver.id, 'hello', async () => {})).resolves.toEqual({ verified: false, targetBusy: false });
      expect(writes).toHaveLength(1);
    });

    it('writes the text once to a CLI that takes it silently, and only repeats the Enter', async () => {
      const { service, receiver, writes } = realPty();
      await expect(service.sendNoticeToSession(receiver.id, 'hello', async () => {})).resolves.toMatchObject({ verified: false });
      expect(writes.filter(data => data.includes('hello'))).toHaveLength(1);
      expect(writes.slice(1).every(data => data === '\r')).toBe(true);
      expect(writes.length).toBeGreaterThan(2);
    }, 30_000);

    it('sends no Enter once the CLI is gone, neither the first nor a retry', async () => {
      const { service, receiver, writes } = realPty();
      let checks = 0;
      // Live for the text and its submit, gone by the verification's retry.
      const check = async () => { if (++checks > 2) throw new Error('No longer a recipient: notReady'); };
      await expect(service.sendNoticeToSession(receiver.id, 'hello', check)).resolves.toMatchObject({ verified: false });
      expect(checks).toBeGreaterThan(2);
      expect(writes).toHaveLength(2);
    }, 30_000);
  });

  describe('target busy report', () => {
    const from = { senderSessionId: 'sender-session', senderSessionName: 'SenderSession' };

    it('tells the sender a busy target will queue the message, and what CLI it is', async () => {
      const { service, receiver } = makeDeps({ receiverSession: makeSession({ cliType: 'codex', activityLevel: 'active' }) });

      const result = await service.sendTextToSession(receiver.id, 'hi', from);

      expect(result).toMatchObject({ targetBusy: true, cliType: 'codex' });
      expect(result.busyHint).toMatch(/queued/i);
    });

    it('reports an idle target as not busy, with no hint', async () => {
      const { service, receiver } = makeDeps({ receiverSession: makeSession({ activityLevel: 'idle' }) });

      const result = await service.sendTextToSession(receiver.id, 'hi', from);

      expect(result).toMatchObject({ targetBusy: false, cliType: 'claude-code' });
      expect(result.busyHint).toBeUndefined();
    });

    it('gives no {Enter} advice for a busy API tool — its loop queues input, nothing sits unsent', async () => {
      // Regression: a 2B operator read the hint and sent "{Enter}" via session_send_text in a loop.
      const { service, receiver } = makeDeps({ api: true, receiverSession: makeSession({ activityLevel: 'active' }) });

      const result = await service.sendTextToSession(receiver.id, 'hi', from);

      expect(result.targetBusy).toBe(true);
      expect(result.busyHint).toBeUndefined();
    });

    it('rejects a message that is empty or only key tokens, pointing at session_send_input', async () => {
      const { service, receiver, ptyManager } = makeDeps();

      await expect(service.sendTextToSession(receiver.id, '{Enter}', from)).rejects.toThrow(/empty.*session_send_input/);
      await expect(service.sendTextToSession(receiver.id, '   ', from)).rejects.toThrow(/empty/);
      expect(ptyManager.deliverText).not.toHaveBeenCalled();
    });
  });

  describe('a target on its startup prompt', () => {
    const from = { senderSessionId: 'sender-session', senderSessionName: 'SenderSession' };

    function onTrustPrompt() {
      const deps = makeDeps({ receiverSession: { ...makeSession({ name: 'worker-1' }), blockedOn: 'startup-prompt' } as ReturnType<typeof makeSession> });
      return deps;
    }

    it('refuses a message: its Enter would answer the folder-trust prompt with "No, exit"', async () => {
      const { service, receiver, ptyManager } = onTrustPrompt();
      await expect(service.sendTextToSession(receiver.id, 'start on P-1', from)).rejects.toThrow(/worker-1 is showing a startup prompt.*answered first/);
      expect(ptyManager.deliverText).not.toHaveBeenCalled();
    });

    it.each(['{Enter}', 'y{Send}', 'yes\r', 'yes'])('refuses input that would submit: %j', async (sequence) => {
      const { service, receiver, ptyManager } = onTrustPrompt();
      const impliedSubmit = sequence === 'yes';
      await expect(service.sendInputToSession(receiver.id, sequence, { ...from, verify: false, impliedSubmit })).rejects.toThrow(/startup prompt/);
      expect(ptyManager.write).not.toHaveBeenCalled();
      expect(ptyManager.deliverText).not.toHaveBeenCalled();
    });

    it.each(['{Enter}', 'yes{Send}'])('lets mobile Terminal answer with %j', async sequence => {
      const { service, receiver, ptyManager } = onTrustPrompt();
      await service.sendInputToSession(receiver.id, sequence, {
        senderSessionId: 'mobile:device', senderSessionName: 'Phone', verify: false,
      });
      expect(ptyManager.deliverText).toHaveBeenCalledWith(receiver.id, '', expect.objectContaining({ directTerminal: true, submitSuffix: '\r' }));
    });

    it('still takes bare keys, so a caller can move the prompt cursor', async () => {
      const { service, receiver } = onTrustPrompt();
      await expect(service.sendInputToSession(receiver.id, '{Down}', { ...from, verify: false })).resolves.toMatchObject({ ok: true });
    });
  });

  it('delivers system reminders without a sender envelope and with system intent', async () => {
    const { service, ptyManager, receiver } = makeDeps({ helmPreambleForInterSession: true });

    await service.sendSystemReminder(receiver.id, 'A startup prompt needs your attention.');

    expect(ptyManager.deliverText).toHaveBeenCalledWith(
      receiver.id,
      'A startup prompt needs your attention.',
      expect.objectContaining({ deliveryContext: 'background', writeIntent: 'system' }),
    );
  });

  it('interrupts a turn with one Esc, and with nothing once it is cancelled', async () => {
    const { service, ptyManager, receiver } = makeDeps();
    const sent = () => [...ptyManager.write.mock.calls, ...ptyManager.deliverText.mock.calls].map((call: unknown[]) => call[1]);

    await service.interruptTurn(receiver.id, () => true);
    expect(sent()).toEqual([]);
    await service.interruptTurn(receiver.id, () => false);
    // A second Esc, or an Enter, would empty the input box or send what is in it.
    expect(sent()).toEqual(['\x1b']);
  });

  describe('envelope framing (preamble=true)', () => {
    /**
     * The envelope, the user text and the directive used to be separated by
     * {Wait 80} tokens, which the sequence executor turns into three separate
     * PTY writes — three bracketed pastes into the recipient's composer, and
     * three chances for a full-screen TUI to still be mid-ingest when the Enter
     * arrives. The bytes were always glued together anyway, so one write says
     * the same thing with one race instead of three.
     */
    it('delivers tag, envelope, user text and directive as a single write', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();

      await service.sendTextToSession(receiver.id, 'hello world', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
        expectsResponse: false,
      });

      const textCalls = ptyManager.deliverText.mock.calls.filter((c: any[]) => c[1]);
      expect(textCalls).toHaveLength(1);

      const sent = textCalls[0][1] as string;
      expect(sent.indexOf('[HELM_MSG]')).toBe(0);
      // Envelope JSON, then the user text, then the directive — in that order.
      const envelopeEnd = sent.indexOf('}') + 1;
      expect(sent.slice(0, envelopeEnd)).not.toContain('\n');
      expect(sent.indexOf('hello world')).toBe(envelopeEnd);
      expect(sent.indexOf('[HELM_MSG_RULES]')).toBeGreaterThan(sent.indexOf('hello world'));
    });

    it('user text containing a literal \\n is preserved unchanged', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      const userText = 'line one\nline two';

      await service.sendTextToSession(receiver.id, userText, {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
        expectsResponse: false,
      });

      const sent = ptyManager.deliverText.mock.calls.find((c: any[]) => c[1])?.[1] as string;
      // The payload newline must survive intact
      expect(sent).toContain('line one\nline two');
    });
  });

  describe('non-blocking recipient directive', () => {
    function allDeliveredText(ptyManager: ReturnType<typeof makeDeps>['ptyManager']): string {
      return ptyManager.deliverText.mock.calls.map((c: any[]) => c[1] ?? '').join('\n');
    }

    it('tells fire-and-forget recipients not to use AskUserQuestion', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();

      await service.sendTextToSession(receiver.id, 'do the thing', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
        expectsResponse: false,
      });

      expect(allDeliveredText(ptyManager)).toContain('AskUserQuestion');
    });

    it('keeps the reply-routing instruction alongside the directive when expectsResponse=true', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();

      await service.sendTextToSession(receiver.id, 'what branch?', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
        expectsResponse: true,
      });

      const all = allDeliveredText(ptyManager);
      expect(all).toContain('expectsResponse=true');
      expect(all).toContain('AskUserQuestion');
    });

    it('names session_send_text and the sender id as the question channel', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();

      await service.sendTextToSession(receiver.id, 'ambiguous task', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      const all = allDeliveredText(ptyManager);
      expect(all).toContain('session_send_text');
      expect(all).toContain(sender.id);
    });

    it('instructs the recipient to stand by rather than assume', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();

      await service.sendTextToSession(receiver.id, 'ambiguous task', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      const all = allDeliveredText(ptyManager);
      expect(all).toContain('stand by');
      expect(all).not.toContain('session_set_aiagent_state');
    });

    it('carries the same directive for a cross-machine fleet sender address', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const fleetSender = 'fleet:peer-abc:remote-session-1';

      await service.sendTextToSession(receiver.id, 'remote task', {
        senderSessionId: fleetSender,
        senderSessionName: 'RemoteMac',
      });

      const all = allDeliveredText(ptyManager);
      expect(all).toContain('AskUserQuestion');
      expect(all).toContain(fleetSender);
    });

    /**
     * A phone is not a session. `mobile:<deviceId>` is a synthetic proxy
     * identity (docs/mobile-gate.md) that session_send_text cannot resolve, so
     * pointing a recipient at it guaranteed "Session not found" on every reply.
     * The phone's own surface is chat_send, following remote chat rules
     * replies through chat_send.
     */
    it('routes a phone sender to chat_send instead of an unresolvable address', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const phoneSender = 'mobile:008a8ddd-1c4a-4f5e-9a2b-000000000000';

      await service.sendTextToSession(receiver.id, 'from my phone', {
        senderSessionId: phoneSender,
        senderSessionName: 'ThinkPhone',
      });

      const all = allDeliveredText(ptyManager);
      expect(all).toContain('chat_send');
      expect(all).toContain('AskUserQuestion');
      // The directive must never hand the mobile address to session_send_text.
      expect(all).not.toContain(`sessionId="${phoneSender}"`);
      expect(all).not.toContain('session_send_text');
    });

    it('routes a phone sender to chat_send in the expectsResponse tag too', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const phoneSender = 'mobile:008a8ddd-1c4a-4f5e-9a2b-000000000000';

      await service.sendTextToSession(receiver.id, 'what branch?', {
        senderSessionId: phoneSender,
        senderSessionName: 'ThinkPhone',
        expectsResponse: true,
      });

      const all = allDeliveredText(ptyManager);
      expect(all).toContain('expectsResponse=true');
      expect(all).toContain('chat_send');
      expect(all).not.toContain('session_send_text');
    });

    /**
     * Provenance is not routing: the envelope still records which phone sent the
     * message, it just stops being advertised as a reply address.
     */
    /**
     * Observed 2026-09-17: phone-originated turns ended with interim updates
     * written to the terminal only — the phone user had to ask "reply to
     * mobile!". For a phone sender the directive's FIRST rule is the output
     * channel itself: terminal output is invisible there, and every message
     * gets a chat_send reply, not just questions.
     */
    it('leads the phone directive with a mandatory chat_send-for-every-reply rule', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const phoneSender = 'mobile:008a8ddd-1c4a-4f5e-9a2b-000000000000';

      await service.sendTextToSession(receiver.id, 'how is it going?', {
        senderSessionId: phoneSender,
        senderSessionName: 'ThinkPhone',
      });

      const all = allDeliveredText(ptyManager);
      const rulesStart = all.indexOf('[HELM_MSG_RULES]\n');
      expect(rulesStart).toBeGreaterThanOrEqual(0);
      const firstRule = all.slice(rulesStart).split('\n')[1];
      expect(firstRule).toContain('chat_send');
      expect(firstRule).toContain('invisible');
    });

    it('keeps the channel rule out of peer and local sender directives', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();

      await service.sendTextToSession(receiver.id, 'how is it going?', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      const all = allDeliveredText(ptyManager);
      expect(all).not.toContain('invisible');
      // Peer reply routing is unchanged: still session_send_text.
      expect(all).toContain('session_send_text');
      expect(all).toContain(`sessionId="${sender.id}"`);
    });

    it('keeps the phone address in the envelope as provenance', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const phoneSender = 'mobile:008a8ddd-1c4a-4f5e-9a2b-000000000000';

      await service.sendTextToSession(receiver.id, 'from my phone', {
        senderSessionId: phoneSender,
        senderSessionName: 'ThinkPhone',
      });

      const sent = ptyManager.deliverText.mock.calls.find((c: any[]) => String(c[1]).startsWith('[HELM_MSG'))?.[1] as string;
      const envelopeText = sent.slice(sent.indexOf('{'));
      const envelope = JSON.parse(envelopeText.slice(0, envelopeText.indexOf('}') + 1));
      expect(envelope.fromSessionId).toBe(phoneSender);
      expect(envelope.fromSessionName).toBe('ThinkPhone');
    });

    it('omits the directive for recipients that opted out of the preamble', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps({ helmPreambleForInterSession: false });

      await service.sendTextToSession(receiver.id, 'plain message', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      expect(allDeliveredText(ptyManager)).not.toContain('AskUserQuestion');
    });

    it('omits the prepended directive when the recipient injects rules via hooks (G4 dual-path)', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      service.setReminderDelivery(async (_session, reminder) => (
        reminder === 'helmMsgRules' ? { channel: 'hook', fellBack: false } : { channel: 'pty', fellBack: false }
      ));

      await service.sendTextToSession(receiver.id, 'do the thing', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      const sent = allDeliveredText(ptyManager);
      // The rules travel out-of-band instead — the hook injects them.
      expect(sent).toContain('[HELM_MSG]');
      expect(sent).toContain('do the thing');
      expect(sent).not.toContain('[HELM_MSG_RULES]');
    });

    it('keeps prepending the directive when the recipient has no hooks installed', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      service.setReminderDelivery(async () => ({ channel: 'pty', fellBack: true }));

      await service.sendTextToSession(receiver.id, 'do the thing', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      expect(allDeliveredText(ptyManager)).toContain('[HELM_MSG_RULES]');
    });

    /**
     * G9: mode pty is the user's choice — it prepends even when the recipient
     * COULD inject, because the visible setting must mean what it says.
     */
    it('mode pty prepends the directive even for a hook-capable recipient', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      service.setReminderDelivery(async () => ({ channel: 'pty', fellBack: false }));

      await service.sendTextToSession(receiver.id, 'do the thing', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      expect(allDeliveredText(ptyManager)).toContain('[HELM_MSG_RULES]');
    });

    /** G9: off suppresses the reminder on both paths — the message still lands. */
    it('mode off sends the envelope and text with no directive at all', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      service.setReminderDelivery(async () => ({ channel: 'off', fellBack: false }));

      await service.sendTextToSession(receiver.id, 'do the thing', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      const sent = allDeliveredText(ptyManager);
      expect(sent).toContain('[HELM_MSG]');
      expect(sent).toContain('do the thing');
      expect(sent).not.toContain('[HELM_MSG_RULES]');
      expect(sent).not.toContain('AskUserQuestion');
    });

    /**
     * The zero-change pin: with no resolver wired (and for every session whose
     * resolved channel is pty — which is every session without hooks), the
     * delivered bytes are EXACTLY today's framing, directive included.
     */
    it('a pty-channel recipient gets the directive byte-identical to the builder output', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      service.setReminderDelivery(async () => ({ channel: 'pty', fellBack: true }));

      await service.sendTextToSession(receiver.id, 'byte for byte', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
        expectsResponse: false,
      });

      const sent = allDeliveredText(ptyManager);
      const expectedDirective = buildHelmMsgDirective(sender.id);
      // The builder's exact bytes ride in the message, after the user text.
      expect(sent).toContain('byte for byte' + expectedDirective);
    });

    it('prepends as always when no capability check is wired at all', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      await service.sendTextToSession(receiver.id, 'do the thing', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });
      expect(allDeliveredText(ptyManager)).toContain('[HELM_MSG_RULES]');
    });
  });

  describe('plain delivery (preamble=false)', () => {
    it('sends user text without any [HELM_MSG] wrapper', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps({ helmPreambleForInterSession: false });

      await service.sendTextToSession(receiver.id, 'plain message', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });

      const sent = getSentText(ptyManager);
      expect(sent).toBe('plain message');
      expect(sent).not.toContain('[HELM_MSG]');
    });
  });

  describe('large text temp file handoff', () => {
    it('writes large session_send_text payloads to a temp file when enabled', async () => {
      const oldThreshold = process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
      const oldAppData = process.env.APPDATA;
      const oldHome = process.env.HOME;
      const tempHome = mkdtempSync(join(tmpdir(), 'helm-large-text-'));
      process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD = '10';
      process.env.APPDATA = tempHome;
      process.env.HOME = tempHome;

      try {
        const { service, ptyManager, receiver, sender } = makeDeps({ largeTextAsTempFile: true });
        const result = await service.sendTextToSession(receiver.id, 'this is a large payload', {
          senderSessionId: sender.id,
          senderSessionName: sender.name,
        });

        expect(result.ok).toBe(true);
        // payloadRef removed from envelope — path lives only in the preamble notice
        const envelopeCall = ptyManager.deliverText.mock.calls.find((c: any[]) => String(c[1]).startsWith('[HELM_MSG]'));
        // The envelope opens the single delivered chunk; the payload and the
        // directive follow it, so parse only up to the object's closing brace
        // (the envelope is a flat object — its first '}' is its last).
        const envelopeText = String(envelopeCall?.[1] ?? '').slice('[HELM_MSG]'.length);
        const envelope = JSON.parse(envelopeText.slice(0, envelopeText.indexOf('}') + 1));
        expect(envelope.payloadRef).toBeUndefined();
        const noticeCall = ptyManager.deliverText.mock.calls.find((c: any[]) => String(c[1]).includes('Read the full file at:'));
        const noticeText = String(noticeCall?.[1] ?? '');
        const pathLine = noticeText.split('\n').find((l) => l.startsWith('Read the full file at:'));
        const tempFilePath = pathLine?.slice('Read the full file at:'.length).trim() ?? '';
        expect(tempFilePath).toContain('helm-large-text-session-send-text');
        expect(readFileSync(tempFilePath, 'utf8')).toBe('this is a large payload');
        expect(noticeText).not.toContain('this is a large payload');
      } finally {
        if (oldThreshold === undefined) delete process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
        else process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD = oldThreshold;
        if (oldAppData === undefined) delete process.env.APPDATA;
        else process.env.APPDATA = oldAppData;
        if (oldHome === undefined) delete process.env.HOME;
        else process.env.HOME = oldHome;
        rmSync(tempHome, { recursive: true, force: true });
      }
    });
  });

  describe('clearSession', () => {
    const oldSettle = process.env.HELM_CLEAR_SETTLE_DELAY_MS;
    beforeEach(() => {
      process.env.HELM_CLEAR_SETTLE_DELAY_MS = '0';
    });
    afterEach(() => {
      if (oldSettle === undefined) delete process.env.HELM_CLEAR_SETTLE_DELAY_MS;
      else process.env.HELM_CLEAR_SETTLE_DELAY_MS = oldSettle;
    });

    function allDelivered(ptyManager: ReturnType<typeof makeDeps>['ptyManager']): string {
      return ptyManager.deliverText.mock.calls.map((c: any[]) => c[1] ?? '').join('|');
    }

    it('with a handover wired, the note waits for the CLI to go idle (floor = its initialPromptDelay) instead of a blind paste', async () => {
      const { service, ptyManager, receiver, configLoader } = makeDeps();
      configLoader.getCliTypeEntry.mockReturnValue({ submitSuffix: '\\r', initialPromptDelay: 2500 } as any);
      const armed: Array<[string, string, unknown]> = [];
      let clearSentBeforeArm = true;
      service.setHandoverDelivery({ arm: (id, text, opts) => {
        clearSentBeforeArm = ptyManager.deliverText.mock.calls.length > 0;
        armed.push([id, text, opts]);
      } });

      const result = await service.clearSession(receiver.id, { context: 'read the transcript' });

      expect(armed).toEqual([[receiver.id, 'read the transcript', { floorMs: 2500, escRetry: true }]]);
      expect(clearSentBeforeArm).toBe(false); // armed first, so the clear's own output is the edge it waits past
      expect(allDelivered(ptyManager)).toContain('/clear');
      expect(allDelivered(ptyManager)).not.toContain('read the transcript');
      expect(result.contextRelayed).toBe(true);
    });

    it('sends the default /clear command to the caller\'s own PTY', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      await service.clearSession(receiver.id, { senderSessionId: receiver.id, senderSessionName: receiver.name });
      expect(allDelivered(ptyManager)).toContain('/clear');
    });

    it('self-target is allowed (no self-send rejection)', async () => {
      const { service, receiver } = makeDeps();
      const result = await service.clearSession(receiver.id, { senderSessionId: receiver.id, senderSessionName: receiver.name });
      expect(result.ok).toBe(true);
    });

    it('uses the per-cliType clearCommand override when configured', async () => {
      const { service, ptyManager, receiver } = makeDeps({ clearCommand: '/new' });
      await service.clearSession(receiver.id, { senderSessionId: receiver.id, senderSessionName: receiver.name });
      const delivered = allDelivered(ptyManager);
      expect(delivered).toContain('/new');
      expect(delivered).not.toContain('/clear');
    });

    it('does not relay any follow-up text when no context is given', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const result = await service.clearSession(receiver.id, { senderSessionId: receiver.id, senderSessionName: receiver.name });
      expect(result.contextRelayed).toBe(false);
      // Only the clear command chunks should have been delivered
      const nonEmpty = ptyManager.deliverText.mock.calls.map((c: any[]) => c[1]).filter((t: string) => t && t.trim());
      expect(nonEmpty.every((t: string) => t.includes('/clear'))).toBe(true);
    });

    it('relays context to the PTY after the clear', async () => {
      const { service, ptyManager, receiver } = makeDeps();
      const result = await service.clearSession(receiver.id, {
        senderSessionId: receiver.id,
        senderSessionName: receiver.name,
        context: 'remember: feature X is half done',
      });
      expect(result.contextRelayed).toBe(true);
      expect(allDelivered(ptyManager)).toContain('remember: feature X is half done');
    });

    it('writes a temp file and pastes a notice for large context', async () => {
      const oldThreshold = process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
      const oldAppData = process.env.APPDATA;
      const oldHome = process.env.HOME;
      const tempHome = mkdtempSync(join(tmpdir(), 'helm-clear-ctx-'));
      process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD = '10';
      process.env.APPDATA = tempHome;
      process.env.HOME = tempHome;
      try {
        const { service, ptyManager, receiver } = makeDeps({ largeTextAsTempFile: true });
        const result = await service.clearSession(receiver.id, {
          senderSessionId: receiver.id,
          senderSessionName: receiver.name,
          context: 'this is a large note to my future self',
        });
        expect(result.usedTempFile).toBe(true);
        const noticeCall = ptyManager.deliverText.mock.calls.find((c: any[]) => String(c[1]).includes('Read the full file at:'));
        const noticeText = String(noticeCall?.[1] ?? '');
        const pathLine = noticeText.split('\n').find((l) => l.startsWith('Read the full file at:'));
        const tempFilePath = pathLine?.slice('Read the full file at:'.length).trim() ?? '';
        expect(tempFilePath).toContain('helm-large-text-session-clear-context');
        expect(readFileSync(tempFilePath, 'utf8')).toBe('this is a large note to my future self');
        expect(noticeText).not.toContain('this is a large note to my future self');
      } finally {
        if (oldThreshold === undefined) delete process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
        else process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD = oldThreshold;
        if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData;
        if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
        rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('gives an API tool its note inline — it has no tool to fetch or delete a temp file', async () => {
      const oldThreshold = process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
      process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD = '10';
      try {
        const { service, ptyManager, receiver } = makeDeps({ api: true, largeTextAsTempFile: true });
        const result = await service.clearSession(receiver.id, {
          senderSessionId: receiver.id,
          senderSessionName: receiver.name,
          context: 'this is a large note to my future self',
        });
        expect(result.usedTempFile).toBe(false);
        const texts = ptyManager.deliverText.mock.calls.map((c: any[]) => String(c[1])).join(' ');
        expect(texts).toContain('this is a large note to my future self');
        expect(texts).not.toContain('Read the full file at:');
      } finally {
        if (oldThreshold === undefined) delete process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
        else process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD = oldThreshold;
      }
    });

    it('throws when the session PTY is not running', async () => {
      const { service, receiver } = makeDeps({ ptyRunning: false });
      await expect(
        service.clearSession(receiver.id, { senderSessionId: receiver.id, senderSessionName: receiver.name }),
      ).rejects.toThrow('PTY is not running');
    });
  });

  describe('sendInputToSession', () => {
    it('rejects anonymous input (no sender)', async () => {
      const { service, receiver } = makeDeps();
      await expect(service.sendInputToSession(receiver.id, '{Esc}')).rejects.toThrow('anonymous input is not allowed');
    });

    it('rejects self-send', async () => {
      const { service, receiver } = makeDeps();
      await expect(
        service.sendInputToSession(receiver.id, '{Esc}', { senderSessionId: receiver.id, senderSessionName: receiver.name }),
      ).rejects.toThrow('Cannot send input from a session to itself');
    });

    it('sends sequence to PTY without HELM_MSG preamble', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      await service.sendInputToSession(receiver.id, '{Esc}{Tab}{Enter}', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });
      // Verify no HELM_MSG was written — check all deliverText calls
      const calls = ptyManager.deliverText.mock.calls;
      const allText = calls.map((c: any[]) => c[1] ?? '').join('');
      expect(allText).not.toContain('[HELM_MSG]');
    });

    it('defaults impliedSubmit to false', async () => {
      const { service, ptyManager, receiver, sender } = makeDeps();
      await service.sendInputToSession(receiver.id, 'hello', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });
      const calls = ptyManager.deliverText.mock.calls;
      // With impliedSubmit=false, only the text itself is sent — no submit suffix appended after it
      const textCalls = calls.filter((c: any[]) => c[1] === 'hello' && c[2] === undefined);
      expect(textCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('returns success with sessionId and name', async () => {
      const { service, receiver, sender } = makeDeps();
      const result = await service.sendInputToSession(receiver.id, '{Esc}', {
        senderSessionId: sender.id,
        senderSessionName: sender.name,
      });
      expect(result.ok).toBe(true);
      expect(result.verified).toBeDefined();
    });
  });

  describe('ComfyUI requester', () => {
    // The endpoint is unreachable, so each job ends with a failure line: enough
    // to see who the host answers. Not local, or the GPU lease touches LM Studio.
    const config = { ...cloneDefaultComfyUiConfigForKind('image'), endpoint: 'http://comfy.test:8188' };
    const JOB_TIMEOUT_MS = 30_000;
    let chatLines: string[];
    let notified: string[];

    function makeComfyDeps() {
      const deps = makeDeps();
      (deps.receiver as { comfyUiTool?: boolean }).comfyUiTool = true;
      const chatFiles = { id: 'comfy-chat-files', sessionId: deps.receiver.id, title: 'Chat files' } as never;
      const importedImage = {
        id: 'ref-image', artifactId: 'comfy-chat-files', filename: 'source.png',
        contentType: 'image/png', sizeBytes: 8, sha256: 'a'.repeat(64), createdAt: Date.now(),
      };
      const host = new ComfyUiSessionHost({
        tempDir: tmpdir(),
        storesForProfile: () => ({
          artifacts: {
            getForSession: () => [chatFiles],
            create: () => chatFiles,
          },
          attachments: {
            add: () => importedImage,
            addGeneratedMediaFromFile: async () => ({}) as never,
            get: () => importedImage as never,
            getPath: () => join(tmpdir(), 'stored-source.png'),
          },
        }),
        postChat: async (_sessionId, text) => { chatLines.push(text); },
        recordPrompt: () => undefined,
        notifyRequester: async requesterSessionId => { notified.push(requesterSessionId); },
      });
      host.create(deps.receiver.id, config);
      registerComfyUiSessionHost(host);
      return deps;
    }

    const waitForJobEnd = () => vi.waitFor(
      () => expect(chatLines.some(line => line.startsWith('Generation failed'))).toBe(true),
      { timeout: JOB_TIMEOUT_MS, interval: 100 },
    );

    beforeEach(() => {
      chatLines = [];
      notified = [];
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ComfyUI is offline'); }));
    });

    afterEach(() => {
      registerComfyUiSessionHost(null);
      vi.unstubAllGlobals();
    });

    it('answers the session that sent the prompt', async () => {
      const { service, receiver, sender } = makeComfyDeps();

      await service.sendTextToSession(receiver.id, 'a quiet lake', { senderSessionId: sender.id, senderSessionName: sender.name });

      await waitForJobEnd();
      expect(notified).toEqual([sender.id]);
    }, JOB_TIMEOUT_MS);

    it('does not answer a paired phone, which already sees the chat', async () => {
      const { service, receiver } = makeComfyDeps();

      await service.sendTextToSession(receiver.id, 'a quiet lake', { senderSessionId: 'mobile:device-1', senderSessionName: 'Phone' });

      await waitForJobEnd();
      expect(notified).toEqual([]);
    }, JOB_TIMEOUT_MS);

    it('accepts an image-only request from the paired phone when the image is in the share inbox', async () => {
      const { service, receiver } = makeComfyDeps();
      const inbox = join(getTempDir(''), 'inbox');
      mkdirSync(inbox, { recursive: true });
      const shareDir = mkdtempSync(join(inbox, 'comfy-input-test-'));
      const imagePath = join(shareDir, 'source.png');
      writeFileSync(imagePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

      try {
        await service.sendTextToSession(receiver.id, '', {
          senderSessionId: 'mobile:device-1', senderSessionName: 'Phone', comfyInputImagePath: imagePath,
        });
        await waitForJobEnd();
        expect(chatLines).toContain('Queued for SDXL Turbo · 1 reference image.');
      } finally {
        rmSync(shareDir, { recursive: true, force: true });
      }
    }, JOB_TIMEOUT_MS);

    it('rejects a ComfyUI image path supplied by a desktop session', async () => {
      const { service, receiver, sender } = makeComfyDeps();

      await expect(service.sendTextToSession(receiver.id, 'edit this image', {
        senderSessionId: sender.id, senderSessionName: sender.name, comfyInputImagePath: join(tmpdir(), 'source.png'),
      })).rejects.toThrow('accepted only from a paired phone');
      expect(chatLines).toEqual([]);
    });
  });
});

describe('message flight gate (envelope animation before the paste)', () => {
  const ORIGINAL_TIMEOUT = process.env.HELM_MESSAGE_FLIGHT_TIMEOUT_MS;

  beforeEach(() => {
    process.env.HELM_MESSAGE_FLIGHT_TIMEOUT_MS = '25';
  });

  afterEach(() => {
    if (ORIGINAL_TIMEOUT === undefined) delete process.env.HELM_MESSAGE_FLIGHT_TIMEOUT_MS;
    else process.env.HELM_MESSAGE_FLIGHT_TIMEOUT_MS = ORIGINAL_TIMEOUT;
    // A timed-out async body never reaches its own finally — restore here so
    // fake timers cannot leak into the next test and stall its real awaits.
    vi.useRealTimers();
  });

  /** A sink that lets each test decide when the renderer-side flight "lands". */
  function makeFlightSink() {
    const flights: import('../src/session/message-flight.js').SessionMessageFlight[] = [];
    const landings = new Map<string, () => void>();
    const sink = (flight: import('../src/session/message-flight.js').SessionMessageFlight) => {
      flights.push(flight);
      return new Promise<void>(resolve => landings.set(flight.flightId, resolve));
    };
    const land = (flightId: string) => landings.get(flightId)?.();
    return { flights, sink, land };
  }

  it('holds the PTY paste until the flight lands, then delivers', async () => {
    const { service, ptyManager, receiver, sender } = makeDeps();
    const gate = makeFlightSink();
    service.setMessageFlightSink(gate.sink);

    const pending = service.sendTextToSession(receiver.id, 'hello world', {
      senderSessionId: sender.id, senderSessionName: sender.name, expectsResponse: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(gate.flights).toHaveLength(1);
    expect(gate.flights[0]).toMatchObject({
      senderSessionId: sender.id,
      recipientSessionId: receiver.id,
      recipientName: receiver.name,
      isReply: false,
    });
    expect(ptyManager.deliverText).not.toHaveBeenCalled();

    gate.land(gate.flights[0].flightId);
    await pending;
    expect(getSentText(ptyManager)).toContain('hello world');
  });

  it('stops waiting and delivers anyway when nothing acks the flight', async () => {
    vi.useFakeTimers();
    try {
      const { service, ptyManager, receiver, sender } = makeDeps();
      const gate = makeFlightSink();
      service.setMessageFlightSink(gate.sink);

      const pending = service.sendTextToSession(receiver.id, 'unacked', {
        senderSessionId: sender.id, senderSessionName: sender.name,
      });
      // Nothing acks; the flight timeout (25ms here) must release the paste.
      // runAllTimersAsync also flushes the settle-waits the delivery itself
      // schedules after the hold is released.
      await vi.runAllTimersAsync();
      await pending;
      expect(getSentText(ptyManager)).toContain('unacked');
    } finally {
      vi.useRealTimers();
    }
  });

  it('flags a reverse-direction send within the reply window as a reply', async () => {
    const { service, ptyManager, receiver, sender } = makeDeps();
    const gate = makeFlightSink();
    service.setMessageFlightSink(gate.sink);

    const first = service.sendTextToSession(receiver.id, 'initial', {
      senderSessionId: sender.id, senderSessionName: sender.name,
    });
    await Promise.resolve(); await Promise.resolve();
    gate.land(gate.flights[0].flightId);
    await first;

    // The recipient answers back: reverse direction → reply.
    const reply = service.sendTextToSession(sender.id, 'answering', {
      senderSessionId: receiver.id, senderSessionName: receiver.name,
    });
    await Promise.resolve(); await Promise.resolve();
    expect(gate.flights[1].isReply).toBe(true);
    gate.land(gate.flights[1].flightId);
    await reply;
    void ptyManager;
  });
});
