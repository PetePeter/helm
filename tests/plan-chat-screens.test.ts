/**
 * The two doors to a plan's conversation, the desktop's IPC and the phone gate,
 * over the real runtimes of two profiles. Only the link to the phone is fake.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

import { ipcMain } from 'electron';
import { makeTempRoot } from './helpers/temp-root.js';
import { ConfigLoader } from '../src/config/loader.js';
import { setupPlanChatHandlers } from '../src/electron/ipc/plan-chat-handlers.js';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { InboundCallGate } from '../src/mcp/peer/inbound-call-gate.js';
import { PeerAuditLog } from '../src/mcp/peer/peer-audit-log.js';
import { PeerRateLimiter } from '../src/mcp/peer/rate-limiter.js';
import { callMcpTool } from '../src/mcp/tools/dispatcher.js';
import { MobileChatBridge } from '../src/mobile/mobile-chat-bridge.js';
import { MobileChatJournal } from '../src/mobile/mobile-chat-journal.js';
import { MobileDeviceStore } from '../src/mobile/mobile-device-store.js';
import { decodeRecord } from '../src/mobile/mobile-envelope.js';
import {
  createDefaultMobileRateLimiter,
  MOBILE_DENY_MESSAGE,
  MobileGate,
  RESERVED_MOBILE_TOOLS_METHOD,
  RESERVED_PLAN_CHAT_READ_METHOD as READ,
  RESERVED_PLAN_CHAT_SEND_METHOD as SEND,
  RESERVED_PLAN_NOTEBOOK_METHOD as NOTEBOOK,
} from '../src/mobile/mobile-gate.js';
import { ChatBroker } from '../src/session/chat/chat-broker.js';
import { PlanChatNotifier } from '../src/session/plan-chat/plan-chat-notifier.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { PtyManager } from '../src/session/pty-manager.js';
import type { PlanChatView } from '../src/types/plan-chat.js';

class FakeLinks extends EventEmitter {
  readonly sent: Array<{ machineId: string; payload: Buffer }> = [];
  isOnline() { return true; }
  send(machineId: string, payload: Buffer) { this.sent.push({ machineId, payload }); return true; }
}

describe('the screens of a plan conversation', () => {
  let root: string;
  let runtimes: Record<'1' | '2', ProfileRuntime>;
  let plans: Record<'1' | '2', string>;
  let devices: MobileDeviceStore;
  let gate: MobileGate;
  let links: FakeLinks;
  let journal: MobileChatJournal;
  let notifier: PlanChatNotifier;
  let desktop: Array<[string, string]>;

  const phone = (id: string, profile: string, allow = ['plan_get', 'session_send_text'], extra = {}) =>
    devices.add({ machineId: id, name: id, pskRef: `psk-${id}`, allow, userProfileId: profile, ...extra }).id;
  const message = (planId: string, n = 1, text = 'How far are you?') =>
    ({ requestId: `request-${n}`, planId, target: { kind: 'everyone' }, text });
  const records = (machineId: string) => links.sent.filter((item) => item.machineId === machineId).map((item) => decodeRecord(item.payload));
  const invoke = (channel: string, input: unknown) => {
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)?.[1];
    return (handler as unknown as (event: unknown, input: unknown) => Record<string, unknown>)({}, input);
  };

  beforeEach(() => {
    vi.mocked(ipcMain.handle).mockClear();
    root = makeTempRoot('helm-plan-screens-');
    mkdirSync(join(root, 'global'));
    writeFileSync(join(root, 'global', 'settings.yaml'), '{}\n');
    const make = (profile: '1' | '2') => {
      const dir = join(root, profile);
      mkdirSync(join(dir, 'work'), { recursive: true });
      writeFileSync(join(dir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
      const runtime = createProfileRuntime({
        userProfileId: profile,
        configDir: dir,
        configLoader: new ConfigLoader({ userProfileId: profile, profileConfigDir: dir, globalConfigDir: join(root, 'global') }),
        ptyManager: new PtyManager(),
      });
      runtime.projectStore.createProject(join(dir, 'work'));
      runtime.sessionManager.addSession({ id: `s${profile}`, name: `name-${profile}`, cliType: 'test', processId: 1, workingDir: join(dir, 'work') });
      const planId = runtime.planManager.create(join(dir, 'work'), `Plan of ${profile}`, '').id;
      runtime.planManager.setState(planId, 'coding');
      runtime.planManager.claimPlan(planId, `s${profile}`);
      return { runtime, planId };
    };
    const [one, two] = [make('1'), make('2')];
    runtimes = { 1: one.runtime, 2: two.runtime };
    plans = { 1: one.planId, 2: two.planId };

    devices = new MobileDeviceStore(() => {});
    links = new FakeLinks();
    journal = new MobileChatJournal();
    gate = new MobileGate({
      deviceStore: devices,
      dispatch: async (method) => { throw new Error(`${method} was dispatched`); },
      rateLimiter: createDefaultMobileRateLimiter(),
      planChat: (id) => runtimes[id as '1' | '2'].planChat,
    });
    const sessionOf = (id: string) => runtimes[1].sessionManager.getSession(id) ?? runtimes[2].sessionManager.getSession(id);
    const bridge = new MobileChatBridge({
      links,
      deviceStore: devices,
      gate: () => gate,
      sessions: { getSession: sessionOf, updateSession: () => undefined },
      profileForSession: (id) => id.slice(1),
      journal,
    });
    const broker = new ChatBroker();
    broker.register(bridge);
    desktop = [];
    notifier = new PlanChatNotifier({
      desktop: (profile, planId) => { desktop.push([profile, planId]); },
      phones: (profile) => { bridge.sendPlanChatChanged(profile); },
      chat: (reply) => broker.send(reply),
    });
    for (const runtime of Object.values(runtimes)) notifier.add(runtime);
  });
  afterEach(() => {
    vi.useRealTimers();
    notifier.dispose();
    for (const runtime of Object.values(runtimes)) runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('lets a phone read and write the plans of its own profile only', async () => {
    const device = phone('phone', '1');
    expect(await gate.handle(device, SEND, message(plans[1]))).toEqual({ entryId: 'request-1' });
    const view = await gate.handle(device, READ, { planId: plans[1] }) as PlanChatView;
    expect(view).toMatchObject({
      plan: { title: 'Plan of 1', open: true },
      members: [{ sessionId: 's1', name: 'name-1', colour: 1, lead: true }],
      entries: [{ from: 'user', text: 'How far are you?', target: { kind: 'everyone' }, seen: { count: 0, of: 1 } }],
    });
    expect(await gate.handle(device, NOTEBOOK, { planId: plans[1] })).toMatchObject({ open: [], facts: [] });

    // Another profile's plan looks exactly like one that does not exist, whatever the call claims.
    for (const planId of [plans[2], 'no-such-plan', undefined]) {
      for (const method of [READ, NOTEBOOK, SEND]) {
        await expect(gate.handle(device, method, { ...message(planId as string), userProfileId: '2' })).rejects.toThrow(/^Plan not found$/);
      }
    }
    expect(runtimes[2].planChat.knownPlans()).toEqual([]);
  });

  it('refuses a phone without the grant, and one that is off or unknown', async () => {
    const reader = phone('reader', '1', ['plan_get']);
    await expect(gate.handle(reader, READ, { planId: plans[1] })).resolves.toMatchObject({ entries: [] });
    await expect(gate.handle(reader, SEND, message(plans[1]))).rejects.toThrow(MOBILE_DENY_MESSAGE);
    const writer = phone('writer', '1', ['session_send_text']);
    for (const method of [READ, NOTEBOOK]) await expect(gate.handle(writer, method, { planId: plans[1] })).rejects.toThrow(MOBILE_DENY_MESSAGE);
    for (const device of [phone('off', '1', ['*'], { enabled: false }), 's1']) {
      for (const method of [READ, NOTEBOOK, SEND]) await expect(gate.handle(device, method, message(plans[1]))).rejects.toThrow(MOBILE_DENY_MESSAGE);
    }
    expect(runtimes[1].planChat.userEntries(plans[1])).toEqual([]);
  });

  it('gives sessions and peers no way to write as the user, and phones and peers none to answer', async () => {
    const untouched = new Proxy({}, { get: (_t, key) => { throw new Error(`service.${String(key)} was reached`); } });
    const dispatch = (method: string, params: unknown, ctx: object) =>
      callMcpTool({ service: untouched } as never, method, params as Record<string, unknown>, ctx);
    const audit = new PeerAuditLog(() => {}, () => 0);
    audit.importAll([]);
    const peers = new InboundCallGate({
      peerConfig: { isInboundAllowed: () => true, get: () => ({ enabled: true }) } as never,
      dispatch,
      rateLimiter: new PeerRateLimiter({ capacity: 100, refillPerMs: 1, now: () => 0 }),
      audit,
      now: () => 0,
    });
    for (const name of [READ, NOTEBOOK, SEND, 'planChat:send']) {
      await expect(dispatch(name, message(plans[1]), { sessionId: 's1' })).rejects.toThrow(`Unknown tool: ${name}`);
      await expect(peers.handle('peer', name, message(plans[1]))).rejects.toThrow(`Unknown tool: ${name}`);
    }
    await expect(peers.handle('peer', 'plan_reply', { message: 'Done' })).rejects.toThrow('not permitted');
    const device = phone('phone', '1', ['*']);
    await expect(gate.handle(device, 'plan_reply', { message: 'Done' })).rejects.toThrow(MOBILE_DENY_MESSAGE);
    const { tools } = await gate.handle(device, RESERVED_MOBILE_TOOLS_METHOD, {}) as { tools: Array<{ name: string }> };
    expect(tools.map((tool) => tool.name)).not.toContain('plan_reply');
  });

  it('serves the desktop for the profile that is active at the time of the call', () => {
    let active: '1' | '2' = '1';
    setupPlanChatHandlers(() => runtimes[active].planChat);
    expect(invoke('planChat:send', message(plans[1]))).toEqual({ ok: true, entryId: 'request-1' });
    expect(invoke('planChat:read', { planId: plans[1] })).toMatchObject({ ok: true, entries: [{ id: 'request-1' }], more: false });
    active = '2';
    expect(invoke('planChat:notebook', { planId: plans[1] })).toEqual({ ok: false, error: 'Plan not found' });
    expect(invoke('planChat:read', { planId: plans[2] })).toMatchObject({ ok: true, plan: { title: 'Plan of 2' } });
  });

  it('puts an answer in the chat of its session once, marked with the plan', async () => {
    phone('phone', '1');
    phone('other', '2');
    runtimes[1].planChat.sendFromUser(message(plans[1]));
    runtimes[1].planChat.reply('s1', 'Half way');
    await vi.waitFor(() => expect(journal.sessionEntries('s1')).toHaveLength(1));
    expect(journal.sessionEntries('s1')[0].record).toMatchObject({ text: 'Half way', planId: plans[1] });
    expect(records('phone').filter((record) => record?.t === 'chat')).toEqual([
      expect.objectContaining({ sessionId: 's1', text: 'Half way', planId: plans[1], seq: expect.any(Number) }),
    ]);
    expect(records('other')).toEqual([]);
  });

  it('joins changes into one nudge, and spares the phone when they keep coming', () => {
    vi.useFakeTimers();
    phone('phone', '1');
    phone('other', '2');
    const nudges = () => records('phone').filter((record) => record?.t === 'changes');
    for (const n of [1, 2, 3]) runtimes[1].planChat.sendFromUser(message(plans[1], n, `message ${n}`));
    vi.advanceTimersByTime(300);
    expect(desktop).toEqual([['1', plans[1]]]);
    expect(nudges()).toEqual([expect.objectContaining({ kind: 'planChat', seq: 1 })]);

    for (let i = 0; i < 20; i++) {
      runtimes[1].planChat.touch(plans[1]);
      vi.advanceTimersByTime(300);
    }
    expect(desktop.length).toBeGreaterThan(8);
    expect(nudges().length).toBeLessThanOrEqual(4);
    // The last change is never lost.
    vi.advanceTimersByTime(2_000);
    const settled = nudges().length;
    vi.advanceTimersByTime(10_000);
    expect(nudges()).toHaveLength(settled);
    expect(records('other')).toEqual([]);

    notifier.remove('1');
    desktop.length = 0;
    runtimes[1].planChat.touch(plans[1]);
    vi.advanceTimersByTime(3_000);
    expect(desktop).toEqual([]);
  });
});
