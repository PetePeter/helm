/**
 * MobileChatBridge — the phone as a chat surface, and the inbound call path.
 *
 * The load-bearing assertion in this file is that EVERY inbound record reaches a
 * tool only through MobileGate. That was the one unproven half of "no path skips
 * the gate" until this bridge existed.
 *
 * Real bridge, real envelope codec, real MobileGate over a fake dispatcher and a
 * real MobileDeviceStore. Only the radio is faked.
 */

import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../src/utils/logger';
import { WalkthroughManager } from '../src/session/walkthrough-manager';
import { createWalkthroughStore } from '../src/session/walkthrough-persistence';
import { encodeWalkthrough, MAX_ENVELOPE_BYTES } from '../src/mobile/mobile-envelope';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionChangeFeed } from '../src/session/session-change-feed';
import { EventEmitter } from 'node:events';
import { MobileChatBridge } from '../src/mobile/mobile-chat-bridge';
import { ChatBroker } from '../src/session/chat/chat-broker';
import { MobileChatJournal } from '../src/mobile/mobile-chat-journal';
import { MobileDeviceStore } from '../src/mobile/mobile-device-store';
import { MobileGate, MOBILE_DENY_MESSAGE, createDefaultMobileRateLimiter } from '../src/mobile/mobile-gate';
import { decodeBlobResult, decodeRecord, encodeCall, GZIP_MARKER, isBlobPayload } from '../src/mobile/mobile-envelope';
import { gunzipSync } from 'node:zlib';
import type { MobileDevice } from '../src/types/mobile-device';

/** The slice of MobileLinkManager the bridge drives, with a recorder attached. */
class FakeLinks extends EventEmitter {
  readonly sent: Array<{ machineId: string; payload: Buffer }> = [];
  readonly online = new Set<string>();
  failSendTo: string | null = null;
  /**
   * When set, sends to [failSendTo] fail only from this index in [sent] onward —
   * how a real link dies mid-conversation: the ack fits, the next frame does not.
   */
  failSendFromIndex: number | null = null;

  isOnline(machineId: string): boolean {
    return this.online.has(machineId);
  }

  send(machineId: string, payload: Buffer): boolean {
    if (this.failSendTo === machineId
      && (this.failSendFromIndex === null || this.sent.length >= this.failSendFromIndex)) {
      return false;
    }
    this.sent.push({ machineId, payload });
    return true;
  }

  /** Simulate the phone sending Helm a decrypted application record. */
  receive(machineId: string, payload: Buffer): void {
    this.emit('message', machineId, payload);
  }

  /** Every record the bridge sent back to a phone, decoded. */
  records() {
    return this.sent.map((entry) => decodeRecord(entry.payload));
  }
}

let links: FakeLinks;
let deviceStore: MobileDeviceStore;
let dispatched: Array<{ method: string; params: unknown; deviceId: string }>;
let gate: MobileGate;
let bridge: MobileChatBridge;
let journal: MobileChatJournal;
let phone: MobileDevice;

const SESSIONS = new Map<string, { id: string; name: string; interactionChannel: 'remote' | 'desktop' }>([
  ['s1', { id: 's1', name: 'work', interactionChannel: 'desktop' }],
  ['s2', { id: 's2', name: 'profile two', interactionChannel: 'desktop' }],
  ['operator', { id: 'operator', name: 'Helm', interactionChannel: 'desktop' }],
]);
const sessionUpdates: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
const NOW = 1_700_000_000_000;

beforeEach(() => {
  links = new FakeLinks();
  deviceStore = new MobileDeviceStore(() => {});
  phone = deviceStore.add({
    name: 'Pixel',
    machineId: 'phone-machine',
    deviceId: 'aa:bb:cc',
    pskRef: 'secret-1',
    allow: ['session_list', 'session_send_text'],
  });
  dispatched = [];
  sessionUpdates.length = 0;
  SESSIONS.get('s1')!.interactionChannel = 'desktop';
  SESSIONS.get('operator')!.interactionChannel = 'desktop';
  gate = new MobileGate({
    adminGuard: {
      isAdmin: profileId => profileId === '1',
      requireAdmin(profileId = '1') { if (profileId !== '1') throw new Error('Admin profile required'); },
    },
    deviceStore,
    dispatch: async (method, params, ctx) => {
      dispatched.push({ method, params, deviceId: ctx.sessionId ?? '' });
      return { ok: method };
    },
    rateLimiter: createDefaultMobileRateLimiter(),
  });
  // Same clock as the bridge: a journal entry stamped with the bridge's `at`
  // must not be born already older than the ttl.
  journal = new MobileChatJournal({ now: () => NOW });
  bridge = new MobileChatBridge({
    links,
    deviceStore,
    gate: () => gate,
    sessions: {
      getSession: (id: string) => SESSIONS.get(id) ?? null,
      updateSession: (sessionId: string, patch: { interactionChannel: 'remote' | 'desktop' }) => {
        sessionUpdates.push({ sessionId, patch: { ...patch } });
        const session = SESSIONS.get(sessionId);
        if (session) session.interactionChannel = patch.interactionChannel;
      },
    },
    profileForSession: id => id === 's2' ? '2' : '1',
    journal,
    now: () => NOW,
  });
  bridge.start();
});

describe('MobileChatBridge as a chat surface', () => {
  it('fans a desktop turn out once to the phone and LAN and journals one echo', async () => {
    links.online.add(phone.machineId);
    const lan = {
      provider: 'lan',
      isAvailable: () => true,
      sendToSession: vi.fn(async () => ({ sent: true })),
    };
    const broker = new ChatBroker();
    broker.register(bridge);
    broker.register(lan);

    const results = await broker.send({
      sessionId: 's1',
      text: 'from desktop',
      source: 'desktop',
      originId: 'desktop:turn-1',
    });

    expect(results.filter(result => result.sent)).toHaveLength(2);
    expect(links.records().filter(record => record.t === 'chat')).toHaveLength(1);
    expect(links.records().find(record => record.t === 'chat')).toMatchObject({ text: 'from desktop', originId: 'desktop:turn-1' });
    expect(journal.sessionEntries('s1')).toHaveLength(1);
    expect(lan.sendToSession).toHaveBeenCalledTimes(1);
    expect(lan.sendToSession).toHaveBeenCalledWith(expect.objectContaining({ source: 'desktop', originId: 'desktop:turn-1' }));
  });

  it('journals a broadcast as the user\'s marked message and pushes the marker to phones', async () => {
    links.online.add(phone.machineId);
    const broker = new ChatBroker();
    broker.register(bridge);
    await broker.send({ sessionId: 's1', text: 'notice', source: 'desktop', originId: 'broadcast:request-0001', broadcast: true });

    expect(journal.sessionEntries('s1')[0].record).toMatchObject({ text: 'notice', originId: 'broadcast:request-0001', broadcast: true });
    expect(links.records().find(record => record.t === 'chat')).toMatchObject({ broadcast: true });
    // A notice is not a phone conversation: it must not switch the session to away mode.
    expect(sessionUpdates).toEqual([]);
  });

  it('journals an inbound external user turn once and pushes it to linked phones', () => {
    links.online.add(phone.machineId);
    const incoming = {
      sessionId: 's1',
      sessionName: 'work',
      text: 'From LAN',
      at: NOW,
      originId: 'lan:peer-1:77',
    };

    bridge.recordExternalTurn(incoming);
    bridge.recordExternalTurn(incoming);

    expect(journal.sessionEntries('s1')).toHaveLength(1);
    expect(journal.sessionEntries('s1')[0].record.originId).toBe('lan:peer-1:77');
    expect(links.records().filter(record => record.t === 'chat')).toHaveLength(1);
  });

  it('gzips pushed chat to a phone whose latest call asked for compression, and stops when one does not', async () => {
    links.online.add('phone-machine');
    const text = 'the build is green '.repeat(100);

    links.receive('phone-machine', encodeCall('z1', 'session_list', undefined, undefined, true));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));
    await bridge.sendToSession({ sessionId: 's1', text });
    const pushed = links.sent[1].payload;
    expect(pushed[0]).toBe(GZIP_MARKER);
    expect(JSON.parse(gunzipSync(pushed.subarray(1)).toString('utf8'))).toMatchObject({ t: 'chat', text });

    links.receive('phone-machine', encodeCall('z2', 'session_list'));
    await vi.waitFor(() => expect(links.sent).toHaveLength(3));
    await bridge.sendToSession({ sessionId: 's1', text });
    expect(links.sent[3].payload[0]).toBe(0x7b);
  });

  it('forgets compression when the link drops, so a reinstalled app starts plain', async () => {
    links.online.add('phone-machine');
    const text = 'the build is green '.repeat(100);
    links.receive('phone-machine', encodeCall('z1', 'session_list', undefined, undefined, true));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    links.emit('offline', 'phone-machine');
    await bridge.sendToSession({ sessionId: 's1', text });
    expect(links.sent[1].payload[0]).toBe(0x7b);
  });

  it('stays available with no phone linked, so the journal still takes the message (saved for desktop Chat)', async () => {
    expect(bridge.isAvailable()).toBe(true);
    await expect(bridge.sendToSession({ sessionId: 's1', text: 'hello' }))
      .resolves.toEqual({ sent: false, saved: true, reason: 'No phone is linked' });
    expect(journal.since(0).map(entry => entry.record.text)).toEqual(['hello']);
  });

  it('encodes an agent message as a chat record and sends it to every linked phone', async () => {
    const second = deviceStore.add({ name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [] });
    links.online.add('phone-machine');
    links.online.add(second.machineId);

    const result = await bridge.sendToSession({ sessionId: 's1', text: 'the build is green' });

    expect(result.sent).toBe(true);
    expect(links.sent.map(entry => entry.machineId).sort()).toEqual(['phone-machine', 'tablet-machine']);
    expect(links.records()[0]).toEqual({
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'the build is green',
      at: 1700000000000, seq: 1,
    });
  });

  it('fans live chat only to phones bound to the session profile', async () => {
    const profileTwoPhone = deviceStore.add({
      name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [], userProfileId: '2',
    });
    links.online.add(phone.machineId);
    links.online.add(profileTwoPhone.machineId);

    await bridge.sendToSession({ sessionId: 's1', text: 'profile one' });
    await bridge.sendToSession({ sessionId: 's2', text: 'profile two' });

    expect(links.sent.map(entry => [entry.machineId, decodeRecord(entry.payload)?.t, decodeRecord(entry.payload)?.t === 'chat' ? (decodeRecord(entry.payload) as { text: string }).text : '']))
      .toEqual([
        [phone.machineId, 'chat', 'profile one'],
        [profileTwoPhone.machineId, 'chat', 'profile two'],
      ]);
  });

  it('reports delivered chat messages to the alert notifier, but not alerts or offline messages', async () => {
    const observed: string[] = [];
    bridge.setChatMessageObserver(sessionId => observed.push(sessionId));

    await bridge.sendToSession({ sessionId: 's1', text: 'offline' });
    links.online.add('phone-machine');
    await bridge.sendToSession({ sessionId: 's1', text: 'hello' });
    bridge.recordDesktopTurn('s1', 'desktop voice turn', 'turn-1');
    bridge.sendAlert('s1', 'completion', 'Finished');

    expect(observed).toEqual(['s1', 's1']);
  });

  it('journals a message once with its seq, before and regardless of delivery', async () => {
    // No phone online: the fan-out row will say not-sent, the journal must not care.
    await bridge.sendToSession({ sessionId: 's1', text: 'nobody heard this' });
    links.online.add('phone-machine');
    await bridge.sendToSession({ sessionId: 's1', text: 'and this' });

    expect(journal.since(0).map(entry => [entry.seq, entry.record.text])).toEqual([
      [1, 'nobody heard this'],
      [2, 'and this'],
    ]);
    // And the wire record carries the seq a catching-up phone will key on.
    expect(links.records()[0]).toMatchObject({ text: 'and this', seq: 2 });
  });

  it('alerts and artifact notices are journaled by nothing and carry no seq', () => {
    links.online.add('phone-machine');

    bridge.sendAlert('s1', 'completion', 'Finished');
    bridge.sendArtifact('s1', 'art-1', 'Report');

    expect(journal.since(0)).toEqual([]);
    expect(links.records()[0]).not.toHaveProperty('seq');
  });

  it('nudges linked phones with a userTasks change notice, carrying no task data', () => {
    links.online.add('phone-machine');
    expect(bridge.sendUserTasksChanged('1')).toBe(true);
    expect(bridge.sendUserTasksChanged('1')).toBe(true);
    expect(links.records()).toEqual([
      { v: 1, t: 'changes', kind: 'userTasks', seq: 1 },
      { v: 1, t: 'changes', kind: 'userTasks', seq: 2 },
    ]);
    expect(bridge.sendUserTasksChanged('other-profile')).toBe(false);
  });

  it('nudges linked phones with a factories change notice when a factory is paused or resumed', () => {
    links.online.add('phone-machine');
    expect(bridge.sendFactoriesChanged('1')).toBe(true);
    expect(bridge.sendFactoriesChanged('1')).toBe(true);
    expect(links.records()).toEqual([
      { v: 1, t: 'changes', kind: 'factories', seq: 1 },
      { v: 1, t: 'changes', kind: 'factories', seq: 2 },
    ]);
    expect(bridge.sendFactoriesChanged('other-profile')).toBe(false);
  });

  it('marks an alert with its kind, which is what keeps it out of the phone thread', () => {
    links.online.add('phone-machine');

    expect(bridge.sendAlert('s1', 'completion', 'Finished')).toBe(true);
    expect(links.records()[0]).toEqual({
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'Finished',
      at: 1700000000000, kind: 'completion',
    });
  });

  it('rings as a ring-kind record carrying the reason', () => {
    links.online.add('phone-machine');

    expect(bridge.sendRing('s1', 'P-0850 finished')).toBe(true);
    expect(links.records()[0]).toEqual({
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'P-0850 finished',
      at: 1700000000000, kind: 'ring',
    });
  });

  it('moves a call as a transfer-kind record naming the new session and the one it leaves', () => {
    links.online.add('phone-machine');

    expect(bridge.sendTransfer('op', 's1', 'Putting you through to work')).toBe(true);
    expect(links.records()[0]).toEqual({
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'Putting you through to work',
      at: 1700000000000, kind: 'transfer', fromSessionId: 'op',
    });
  });

  it('reports a ring nobody could receive', () => {
    expect(bridge.sendRing('s1', 'x')).toBe(false);
    expect(links.sent).toHaveLength(0);
  });

  it('an ordinary message still carries no kind, so it stays a message', async () => {
    links.online.add('phone-machine');

    await bridge.sendToSession({ sessionId: 's1', text: 'the build is green' });

    expect(links.records()[0]).not.toHaveProperty('kind');
  });

  it('drops an alert for a session that no longer exists rather than naming it blank', () => {
    links.online.add('phone-machine');

    expect(bridge.sendAlert('gone', 'attention', 'Needs input')).toBe(false);
    expect(links.sent).toHaveLength(0);
  });

  it('reports an alert nobody could receive, and sends nothing', () => {
    expect(bridge.sendAlert('s1', 'attention', 'Needs input')).toBe(false);
    expect(links.sent).toHaveLength(0);
  });

  it('skips a disabled device even while its link is still up', async () => {
    links.online.add('phone-machine');
    deviceStore.update(phone.id, { enabled: false });

    await bridge.sendToSession({ sessionId: 's1', text: 'hello' });

    expect(links.sent).toEqual([]);
  });

  it('reports sent when at least one phone took the message', async () => {
    const second = deviceStore.add({ name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [] });
    links.online.add('phone-machine');
    links.online.add(second.machineId);
    links.failSendTo = 'phone-machine';

    await expect(bridge.sendToSession({ sessionId: 's1', text: 'hi' })).resolves.toEqual({ sent: true, saved: true });
  });

  it('carries an attachment path and the voice flag through to the record', async () => {
    links.online.add('phone-machine');

    await bridge.sendToSession({ sessionId: 's1', text: '', filePath: 'C:\\tmp\\note.ogg', asVoice: true });

    expect(links.records()[0]).toMatchObject({ filePath: 'C:\\tmp\\note.ogg', voice: true });
  });

  it('carries the ids a phone can fetch an attachment by', async () => {
    links.online.add('phone-machine');

    await bridge.sendToSession({
      sessionId: 's1',
      text: 'here it is',
      filePath: 'C:\\tmp\\holiday.jpg',
      attachment: {
        artifactId: 'art-1',
        attachmentId: 'att-1',
        filename: 'holiday.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 2_400_000,
      },
    });

    // The path rides along for an older phone build, but the ids are the only
    // part this end of the link can ever act on.
    expect(links.records()[0]).toMatchObject({
      artifactId: 'art-1',
      attachmentId: 'att-1',
      filename: 'holiday.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 2_400_000,
    });
  });

  it('refuses to send for a session that does not exist', async () => {
    links.online.add('phone-machine');

    await expect(bridge.sendToSession({ sessionId: 'gone', text: 'hi' }))
      .resolves.toEqual({ sent: false, reason: 'Session not found: gone' });
    expect(links.sent).toEqual([]);
  });
});

/**
 * Catch-up. A phone reports the seq of the last chat message it holds; the
 * bridge replays the journal gap over the same link, oldest first. The gate is
 * real in every test here — the cursor call is a gated call like any other,
 * which is what keeps a disabled device from pulling the journal.
 */
describe('MobileChatBridge catch-up from a phone cursor', () => {
  /** Journal three messages; only `online` (default none) were linked at send time. */
  async function seedJournal(online: string[] = []) {
    online.forEach(machineId => links.online.add(machineId));
    await bridge.sendToSession({ sessionId: 's1', text: 'one' });
    await bridge.sendToSession({ sessionId: 's1', text: 'two' });
    await bridge.sendToSession({ sessionId: 's1', text: 'three' });
    links.sent.length = 0;
  }

  it('replays the gap after the reported cursor, oldest first, after answering the call', async () => {
    await seedJournal();
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('k1', '__chat_cursor__', { seq: 1 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(3));

    const records = links.records();
    // The ack first — the replay is not the answer to the call, it follows it.
    expect(records[0]).toMatchObject({ t: 'result', id: 'k1' });
    expect(records.slice(1).map(record => (record as { text?: string; seq?: number }).text))
      .toEqual(['two', 'three']);
    expect(records[1]).toMatchObject({ t: 'chat', seq: 2 });
    expect(records[2]).toMatchObject({ t: 'chat', seq: 3 });
  });

  it('answers the cursor with the journal epoch and latest seq, so a phone can spot a recreated journal', async () => {
    await seedJournal();
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('k-epoch', '__chat_cursor__', { seq: 19610 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(1));

    expect(links.records()[0]).toMatchObject({
      t: 'result',
      id: 'k-epoch',
      result: { ok: true, epoch: `${journal.epoch}:1`, latestSeq: 3 },
    });
  });

  it('a cursor at zero — or absent, or unreadable — replays the whole journal', async () => {
    await seedJournal();
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('k2', '__chat_cursor__'));
    await vi.waitFor(() => expect(links.sent.length).toBeGreaterThanOrEqual(4));

    expect(links.records().slice(1).map(record => (record as { text?: string }).text))
      .toEqual(['one', 'two', 'three']);
  });

  it('a current cursor replays nothing but still gets its ack', async () => {
    await seedJournal();
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('k3', '__chat_cursor__', { seq: 3 }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(links.records()).toEqual([{ v: 1, t: 'result', id: 'k3', result: { ok: true, epoch: `${journal.epoch}:1`, latestSeq: 3 } }]);
  });

  it('each phone catches up against its own cursor over the one shared journal', async () => {
    const second = deviceStore.add({ name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [] });
    await seedJournal(['phone-machine', second.machineId]);
    links.online.add('phone-machine');
    links.online.add(second.machineId);

    links.receive('phone-machine', encodeCall('k4', '__chat_cursor__', { seq: 3 }));
    links.receive(second.machineId, encodeCall('k5', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent.length).toBeGreaterThanOrEqual(5));

    const forPhone = links.sent.filter(entry => entry.machineId === 'phone-machine');
    const forTablet = links.sent.filter(entry => entry.machineId === second.machineId);
    expect(decodeRecord(forPhone[0].payload)).toMatchObject({ t: 'result', id: 'k4' });
    expect(forPhone).toHaveLength(1); // already caught up
    // The tablet resets to zero and takes everything, whatever the phone took.
    expect(forTablet[0].payload).toBeDefined();
    expect(decodeRecord(forTablet[0].payload)).toMatchObject({ t: 'result', id: 'k5' });
    expect(forTablet.slice(1).map(entry => (decodeRecord(entry.payload) as { text?: string }).text))
      .toEqual(['one', 'two', 'three']);
  });

  it('a device moved to another profile is answered with a new epoch, so it resets and replays that profile', async () => {
    const tablet = deviceStore.add({
      name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [], userProfileId: '1',
    });
    links.online.add(tablet.machineId);
    links.receive(tablet.machineId, encodeCall('k-before', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(1));

    deviceStore.update(tablet.id, { userProfileId: '2' });
    links.receive(tablet.machineId, encodeCall('k-after', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(2));

    const [before, after] = links.records() as Array<{ result: { epoch: string } }>;
    expect(before.result.epoch).toBe(`${journal.epoch}:1`);
    expect(after.result.epoch).toBe(`${journal.epoch}:2`);
  });

  it('replays only entries owned by the requesting phone profile', async () => {
    const profileTwoPhone = deviceStore.add({
      name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [], userProfileId: '2',
    });
    journal.append({ sessionId: 's1', sessionName: 'work', text: 'profile one secret', at: NOW });
    journal.append({ sessionId: 's2', sessionName: 'profile two', text: 'profile two only', at: NOW });
    links.online.add(profileTwoPhone.machineId);

    links.receive(profileTwoPhone.machineId, encodeCall('k-two', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(2));

    expect(links.records().slice(1).map(record => (record as { text?: string }).text)).toEqual(['profile two only']);
  });

  it('a link that refuses a send mid-stream stops there, and the cursor story resumes it', async () => {
    await seedJournal();
    links.online.add('phone-machine');
    // The ack still fits; everything after it is refused, like a link dying
    // between two frames.
    links.failSendTo = 'phone-machine';
    links.failSendFromIndex = 1;

    links.receive('phone-machine', encodeCall('k6', '__chat_cursor__', { seq: 1 }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    // Only the ack got through; no replayed record followed it, so the phone's
    // cursor stays at 1 and the next link up re-requests exactly the remainder.
    expect(links.records()).toEqual([{ v: 1, t: 'result', id: 'k6', result: { ok: true, epoch: `${journal.epoch}:1`, latestSeq: 3 } }]);

    links.failSendTo = null;
    links.failSendFromIndex = null;
    links.receive('phone-machine', encodeCall('k7', '__chat_cursor__', { seq: 1 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(4));
    expect(links.records().slice(2).map(record => (record as { text?: string }).text))
      .toEqual(['two', 'three']);
  });

  it('the cursor call is gated: a disabled device gets the deny, never the replay', async () => {
    await seedJournal();
    links.online.add('phone-machine');
    deviceStore.update(phone.id, { enabled: false });

    links.receive('phone-machine', encodeCall('k8', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(dispatched).toEqual([]); // answered in-gate, like __mobile_tools__
    expect(links.records()[0]).toMatchObject({ t: 'error', error: { message: MOBILE_DENY_MESSAGE } });
    expect(links.sent).toHaveLength(1); // and nothing after it
  });

  it('accepts the seq as the string the phone param encoder also produces', async () => {
    await seedJournal();
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('k9', '__chat_cursor__', { seq: '2' }));
    await vi.waitFor(() => expect(links.sent.length).toBe(2));

    expect(links.records()[1]).toMatchObject({ t: 'chat', seq: 3, text: 'three' });
  });

  it('replayed records carry replay:true — the phone must not buzz for its own backlog', async () => {
    await seedJournal();
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('k10', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(4));

    for (const record of links.records().slice(1)) {
      expect(record).toMatchObject({ replay: true });
    }
  });
});

/**
 * Phone-origin echoes. A phone's ACCEPTED `session_send_text` call is part of
 * the conversation, so it is echoed into the journal and live-fanned to other
 * phones in the same profile, named by the sender so it can drop its own echo.
 */
describe('MobileChatBridge journaling a phone reply', () => {
  it.each(['s1', 'operator'])('renders call interruption before the user text sent to %s', async (sessionId) => {
    const reply = 'First sentence. Second sentence has the active word and rest. Third sentence unspoken.';
    const interruption = {
      text: reply,
      characterOffset: reply.indexOf('active'),
      queuedReplies: ['Queued answer one.', 'Queued answer two.'],
    };
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall(
      'barge-1',
      'session_send_text',
      { sessionId, text: 'wait a moment' },
      interruption,
    ));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    await vi.waitFor(() => expect(journal.latestSeq()).toBe(1));

    const deliveredText = (dispatched[0].params as { text: string }).text;
    expect(deliveredText).toBe(
      'Call interruption report:\n' +
      'Heard (complete sentences only): First sentence.\n' +
      'Cut during: Second sentence has the active word and rest. (around “active”; hint: TTS progress can run ahead of audio.)\n' +
      'Not heard from current reply: active word and rest. Third sentence unspoken.\n' +
      'Not heard from queued replies:\n' +
      '- Queued answer one.\n' +
      '- Queued answer two.\n' +
      "User's words: wait a moment",
    );
    expect(journal.since(0)[0].record.text).toBe('wait a moment');
    expect(links.records()).toHaveLength(1);
  });

  it('reports an unknown position and keeps the entire interrupted reply in not heard', async () => {
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall(
      'barge-unknown',
      'session_send_text',
      { sessionId: 's1', text: 'repeat that' },
      { text: 'Entire reply, not measured.', queuedReplies: ['Queued reply.'] },
    ));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    const deliveredText = (dispatched[0].params as { text: string }).text;
    expect(deliveredText).toBe(
      'Call interruption report:\n' +
      'Heard (complete sentences only): none can be confirmed.\n' +
      'Cut during: position unknown; there is no usable TTS range.\n' +
      'Not heard from current reply: Entire reply, not measured.\n' +
      'Not heard from queued replies:\n' +
      '- Queued reply.\n' +
      "User's words: repeat that",
    );
  });

  it('does not label a partial first sentence as heard', async () => {
    const reply = 'The first sentence is cut. The next sentence was never spoken.';
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall(
      'barge-first',
      'session_send_text',
      { sessionId: 's1', text: 'hold on' },
      { text: reply, characterOffset: 5, queuedReplies: [] },
    ));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    const deliveredText = (dispatched[0].params as { text: string }).text;
    expect(deliveredText).toBe(
      'Call interruption report:\n' +
      'Heard (complete sentences only): none confirmed.\n' +
      'Cut during: The first sentence is cut. (around “first”; hint: TTS progress can run ahead of audio.)\n' +
      'Not heard from current reply: first sentence is cut. The next sentence was never spoken.\n' +
      'Not heard from queued replies:\n' +
      '- none\n' +
      "User's words: hold on",
    );
  });

  it('drops a malformed optional interruption but still dispatches and journals the user words', async () => {
    const call = {
      v: 1,
      t: 'call',
      id: 'bad-interruption',
      method: 'session_send_text',
      params: { sessionId: 's1', text: 'keep these words' },
      interruption: { text: 'reply', queuedReplies: 'not-an-array' },
    };

    links.receive('phone-machine', Buffer.from(JSON.stringify(call), 'utf8'));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    await vi.waitFor(() => expect(journal.latestSeq()).toBe(1));

    expect(dispatched[0].params).toEqual({ sessionId: 's1', text: 'keep these words' });
    expect(journal.since(0)[0].record.text).toBe('keep these words');
  });

  it('a phone reply the gate accepted is live-fanned to same-profile phones except its sender', async () => {
    const second = deviceStore.add({ name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [] });
    const otherProfile = deviceStore.add({
      name: 'Other profile', machineId: 'other-profile-machine', pskRef: 'secret-3', allow: [], userProfileId: '2',
    });
    links.online.add('phone-machine');
    links.online.add(second.machineId);
    links.online.add(otherProfile.machineId);

    links.receive('phone-machine', encodeCall('r1', 'session_send_text', { sessionId: 's1', text: 'on my way' }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(2));

    const senderRecords = links.sent
      .filter(entry => entry.machineId === 'phone-machine')
      .map(entry => decodeRecord(entry.payload));
    const tabletRecords = links.sent
      .filter(entry => entry.machineId === second.machineId)
      .map(entry => decodeRecord(entry.payload));
    const otherProfileRecords = links.sent
      .filter(entry => entry.machineId === otherProfile.machineId)
      .map(entry => decodeRecord(entry.payload));

    expect(senderRecords).toEqual([{ v: 1, t: 'result', id: 'r1', result: { ok: 'session_send_text' } }]);
    expect(tabletRecords).toEqual([{
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'on my way',
      at: NOW, originId: 'phone-machine:r1', seq: 1,
    }]);
    expect(otherProfileRecords).toEqual([]);
    expect(journal.since(0)).toEqual([
      {
        seq: 1,
        record: {
          sessionId: 's1', sessionName: 'work', text: 'on my way',
          at: 1700000000000, originId: 'phone-machine:r1',
        },
      },
    ]);
  });

  it('the echo id is namespaced per phone, so two phones numbering calls alike never collide', async () => {
    const second = deviceStore.add({
      name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: ['session_send_text'],
    });
    links.online.add('phone-machine');
    links.online.add(second.machineId);

    links.receive('phone-machine', encodeCall('p1', 'session_send_text', { sessionId: 's1', text: 'from pixel' }));
    links.receive(second.machineId, encodeCall('p1', 'session_send_text', { sessionId: 's1', text: 'from tablet' }));
    await vi.waitFor(() => expect(journal.latestSeq()).toBe(2));

    expect(journal.since(0).map(entry => entry.record.originId)).toEqual([
      'phone-machine:p1',
      'tablet-machine:p1',
    ]);
  });

  it('a reply for a session that does not exist is answered but journaled as nothing', async () => {
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('r2', 'session_send_text', { sessionId: 'gone', text: 'hi' }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(links.records()[0]).toMatchObject({ t: 'result' });
    expect(journal.since(0)).toEqual([]);
  });

  it('an inbound phone message sets the session channel to remote', async () => {
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('r3', 'session_send_text', { sessionId: 's1', text: 'from the phone' }));
    await vi.waitFor(() => expect(journal.latestSeq()).toBe(1));

    // The channel represents away from the desktop, independent of transport.
    expect(sessionUpdates).toEqual([{ sessionId: 's1', patch: { interactionChannel: 'remote' } }]);
    expect(SESSIONS.get('s1')!.interactionChannel).toBe('remote');
  });

  it('marks remote before the gate handles the first phone message', async () => {
    links.online.add('phone-machine');
    const channelsSeenByGate: Array<string | undefined> = [];
    gate = {
      handle: async (_deviceId, method) => {
        channelsSeenByGate.push(SESSIONS.get('s1')?.interactionChannel);
        return { ok: method };
      },
    } as unknown as MobileGate;

    links.receive('phone-machine', encodeCall('r5', 'session_send_text', { sessionId: 's1', text: 'first phone turn' }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(channelsSeenByGate).toEqual(['remote']);
  });

  it('does not rewrite the channel when the session is already remote', async () => {
    SESSIONS.get('s1')!.interactionChannel = 'remote';
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('r4', 'session_send_text', { sessionId: 's1', text: 'again' }));
    await vi.waitFor(() => expect(journal.latestSeq()).toBe(1));

    expect(sessionUpdates).toEqual([]);
  });

  it('a reply the gate denied is journaled as nothing — a refusal is not conversation', async () => {
    deviceStore.update(phone.id, { allow: [] });
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('r3', 'session_send_text', { sessionId: 's1', text: 'hi' }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(links.records()[0]).toMatchObject({ t: 'error' });
    expect(journal.since(0)).toEqual([]);
    expect(SESSIONS.get('s1')!.interactionChannel).toBe('remote');
  });

  it('the echo rides the replay back with its origin id, replay-marked', async () => {
    links.online.add('phone-machine');
    links.receive('phone-machine', encodeCall('r4', 'session_send_text', { sessionId: 's1', text: 'from pixel' }));
    await vi.waitFor(() => expect(journal.latestSeq()).toBe(1));
    links.sent.length = 0;

    links.receive('phone-machine', encodeCall('r5', '__chat_cursor__', { seq: 0 }));
    await vi.waitFor(() => expect(links.sent.length).toBe(2));

    expect(links.records()[1]).toMatchObject({
      t: 'chat', text: 'from pixel', seq: 1, originId: 'phone-machine:r4', replay: true,
    });
  });
});

describe('MobileChatBridge inbound calls go through MobileGate and nowhere else', () => {
  it('dispatches a permitted call under the mobile proxy identity and answers with a result', async () => {
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('c1', 'session_list', { limit: 5 }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(dispatched).toEqual([{ method: 'session_list', params: { limit: 5 }, deviceId: `mobile:${phone.id}` }]);
    expect(links.records()[0]).toEqual({ v: 1, t: 'result', id: 'c1', result: { ok: 'session_list' } });
  });

  it('answers a denied call with the uniform deny message and never dispatches it', async () => {
    links.online.add('phone-machine');

    links.receive('phone-machine', encodeCall('c2', 'session_close', { sessionId: 's1' }));
    await vi.waitFor(() => expect(links.sent).toHaveLength(1));

    expect(dispatched).toEqual([]);
    expect(links.records()[0]).toEqual({
      v: 1, t: 'error', id: 'c2', error: { code: -32000, message: MOBILE_DENY_MESSAGE },
    });
  });

  it('drops a record from a machine that is not a registered device', async () => {
    links.receive('stranger-machine', encodeCall('c3', 'session_list'));
    await Promise.resolve();

    expect(dispatched).toEqual([]);
    expect(links.sent).toEqual([]);
  });

  it('drops a malformed record without dispatching or answering', async () => {
    links.receive('phone-machine', Buffer.from('not json at all', 'utf8'));
    await Promise.resolve();

    expect(dispatched).toEqual([]);
    expect(links.sent).toEqual([]);
  });

  it('drops a non-call record — a phone may not push results or chat at Helm', async () => {
    links.receive('phone-machine', Buffer.from(JSON.stringify({
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'injected', at: 1,
    }), 'utf8'));
    await Promise.resolve();

    expect(dispatched).toEqual([]);
    expect(links.sent).toEqual([]);
  });

  it('denies every call when no gate is wired, rather than falling through to a dispatcher', async () => {
    const ungatedLinks = new FakeLinks();
    const ungated = new MobileChatBridge({
      links: ungatedLinks,
      deviceStore,
      gate: () => undefined,
      sessions: {
        getSession: (id: string) => SESSIONS.get(id) ?? null,
        updateSession: () => undefined,
      },
    });
    ungated.start();

    ungatedLinks.receive('phone-machine', encodeCall('c4', 'session_list'));
    await vi.waitFor(() => expect(ungatedLinks.sent).toHaveLength(1));

    expect(dispatched).toEqual([]);
    expect(ungatedLinks.records()[0]).toMatchObject({ t: 'error', error: { message: MOBILE_DENY_MESSAGE } });
  });

  it('stops answering once stopped', async () => {
    bridge.stop();

    links.receive('phone-machine', encodeCall('c5', 'session_list'));
    await Promise.resolve();

    expect(dispatched).toEqual([]);
    expect(links.sent).toEqual([]);
  });
});

/**
 * The binary download reply. The bridge is the ONE place a result is turned into
 * bytes, and the rule it must keep is narrow: downloads go out as a blob record,
 * everything else stays JSON, and NOTHING skips the gate to get there.
 */
describe('MobileChatBridge answering a download', () => {
  /** A bridge whose gate returns one fixed dispatch result. */
  function bridgeReturning(result: unknown, allow: string[] = ['session_artifact_download']) {
    const downloadLinks = new FakeLinks();
    const store = new MobileDeviceStore(() => {});
    store.add({
      name: 'Pixel',
      machineId: 'phone-machine',
      deviceId: 'aa:bb:cc',
      pskRef: 'secret-1',
      allow,
    });
    const downloadBridge = new MobileChatBridge({
      links: downloadLinks,
      deviceStore: store,
      gate: () => new MobileGate({
        adminGuard: {
          isAdmin: profileId => profileId === '1',
          requireAdmin(profileId = '1') { if (profileId !== '1') throw new Error('Admin profile required'); },
        },
        deviceStore: store,
        dispatch: async () => result,
        rateLimiter: createDefaultMobileRateLimiter(),
      }),
      sessions: {
        getSession: (id: string) => SESSIONS.get(id) ?? null,
        updateSession: () => undefined,
      },
    });
    downloadBridge.start();
    return downloadLinks;
  }

  const body = Buffer.from([0x00, 0x7b, 0xff, 0x10]);

  it('answers a download with raw bytes in a blob record, not base64 JSON', async () => {
    const downloadLinks = bridgeReturning({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      bytes: body,
      offset: 0,
      total: 9,
      eof: false,
    });

    downloadLinks.receive('phone-machine', encodeCall('d1', 'session_artifact_download'));
    await vi.waitFor(() => expect(downloadLinks.sent).toHaveLength(1));

    const payload = downloadLinks.sent[0].payload;
    const blob = decodeBlobResult(payload);
    expect(blob).not.toBeNull();
    expect(blob!.id).toBe('d1');
    expect(blob!.bytes.equals(body)).toBe(true);
    expect(blob!.total).toBe(9);
    // No base64 anywhere on the wire — the whole point of the record.
    expect(payload.toString('latin1')).not.toContain('base64');
  });

  it('leaves every other answer as a JSON result record', async () => {
    const otherLinks = bridgeReturning({ sessions: [] }, ['session_list']);

    otherLinks.receive('phone-machine', encodeCall('d2', 'session_list'));
    await vi.waitFor(() => expect(otherLinks.sent).toHaveLength(1));

    expect(otherLinks.records()[0]).toMatchObject({ t: 'result', id: 'd2' });
    expect(isBlobPayload(otherLinks.sent[0].payload)).toBe(false);
  });

  it('gzips the answer when the call asked for compression', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, title: 'same title', status: 'ready' }));
    const zipLinks = bridgeReturning(rows, ['session_list']);

    zipLinks.receive('phone-machine', encodeCall('z1', 'session_list', undefined, undefined, true));
    await vi.waitFor(() => expect(zipLinks.sent).toHaveLength(1));

    const payload = zipLinks.sent[0].payload;
    expect(payload[0]).toBe(GZIP_MARKER);
    expect(JSON.parse(gunzipSync(payload.subarray(1)).toString('utf8'))).toEqual({ v: 1, t: 'result', id: 'z1', result: rows });
  });

  it('still goes through the gate: a tool outside the allow-list gets an error, never bytes', async () => {
    const deniedLinks = bridgeReturning({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      bytes: body,
    }, ['session_list']);

    deniedLinks.receive('phone-machine', encodeCall('d3', 'session_artifact_download'));
    await vi.waitFor(() => expect(deniedLinks.sent).toHaveLength(1));

    expect(isBlobPayload(deniedLinks.sent[0].payload)).toBe(false);
    expect(deniedLinks.records()[0]).toMatchObject({ t: 'error', error: { message: MOBILE_DENY_MESSAGE } });
  });
});

describe('MobileChatBridge echoing a desktop voice turn', () => {
  it('journals the desktop words desktop-origin and pushes them live to linked phones', () => {
    links.online.add('phone-machine');

    bridge.recordDesktopTurn('s1', 'what is running?', 't1');

    expect(journal.since(0)).toEqual([
      {
        seq: 1,
        record: {
          sessionId: 's1', sessionName: 'work', text: 'what is running?',
          at: 1700000000000, originId: 'desktop:t1',
        },
      },
    ]);
    expect(links.records()).toEqual([{
      v: 1, t: 'chat', sessionId: 's1', sessionName: 'work', text: 'what is running?',
      at: 1700000000000, seq: 1, originId: 'desktop:t1',
    }]);
  });

  it('still journals when no phone is linked, so catch-up carries it later', () => {
    bridge.recordDesktopTurn('s1', 'hello', 't2');

    expect(journal.since(0)).toHaveLength(1);
    expect(links.sent).toEqual([]);
  });

  it('skips an unknown session', () => {
    bridge.recordDesktopTurn('nope', 'hello', 't3');
    expect(journal.since(0)).toEqual([]);
  });
});

describe('deleting chat messages', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('a phone __chat_delete__ removes the journaled messages and pushes a tombstone for each', async () => {
    links.online.add('phone-machine');
    await bridge.sendToSession({ sessionId: 's1', text: 'agent says hi' });
    journal.append({ sessionId: 's1', sessionName: 'work', text: 'my question', at: NOW, originId: 'phone-machine:c7' });
    const agentSeq = journal.since(0)[0].seq;
    links.sent.length = 0;

    links.receive('phone-machine', encodeCall('d1', '__chat_delete__', {
      sessionId: 's1',
      items: [{ seq: agentSeq }, { originId: 'phone-machine:c7' }, { seq: 999 }],
    }));
    await flush();

    // Only the two tombstones remain; the unknown seq is skipped, not an error.
    expect(journal.since(0).map((e) => e.record.kind)).toEqual(['deleted', 'deleted']);
    const tombstones = links.records().filter((r: any) => r.t === 'chat');
    expect(tombstones.map((r: any) => r.deletes)).toEqual([agentSeq, agentSeq + 1]);
    expect(links.records().find((r: any) => r.t === 'result')).toMatchObject({ id: 'd1' });
  });

  it('deleting a stored image also tombstones its generated chat message', () => {
    links.online.add('phone-machine');
    const { seq } = journal.append({
      sessionId: 's1', sessionName: 'work', text: 'Generated image.', at: NOW,
      artifactId: 'chat-files', attachmentId: 'image-1', filename: 'result.png',
    });

    expect(bridge.deleteAttachmentMessages('s1', 'chat-files', 'image-1')).toBe(1);
    expect(journal.sessionEntries('s1').some(entry => entry.record.attachmentId === 'image-1')).toBe(false);
    expect(journal.sessionEntries('s1').at(-1)?.record).toMatchObject({ kind: 'deleted', deletes: seq });
    expect(links.records().at(-1)).toMatchObject({ t: 'chat', kind: 'deleted', deletes: seq });
  });

  it('never deletes another session\'s message by seq', () => {
    SESSIONS.set('s2', { id: 's2', name: 'other', interactionChannel: 'desktop' });
    const { seq } = journal.append({ sessionId: 's2', sessionName: 'other', text: 'keep me', at: NOW });
    expect(bridge.deleteMessages('s1', [{ seq }])).toBe(0);
    expect(journal.since(0).map((e) => e.record.text)).toEqual(['keep me']);
    SESSIONS.set('s2', { id: 's2', name: 'profile two', interactionChannel: 'desktop' });
  });

  it('does not let a phone delete another profile\'s journal entry', () => {
    const profileTwoPhone = deviceStore.add({
      name: 'Tablet', machineId: 'tablet-machine', pskRef: 'secret-2', allow: [], userProfileId: '2',
    });
    const { seq } = journal.append({ sessionId: 's1', sessionName: 'work', text: 'private to one', at: NOW });

    expect(bridge.deleteMessages('s1', [{ seq }], profileTwoPhone.userProfileId)).toBe(0);
    expect(journal.sessionEntries('s1').map(entry => entry.record.text)).toEqual(['private to one']);
  });

  it('reports the removed entries so an API session can drop them from its history', () => {
    const removed: string[] = [];
    const quiet = new MobileChatBridge({
      links, deviceStore, gate: () => gate, journal, now: () => NOW,
      sessions: { getSession: (id: string) => SESSIONS.get(id) ?? null, updateSession: () => {} },
      onMessagesDeleted: (_sessionId, entries) => removed.push(...entries.map((e) => e.record.text)),
    });
    const { seq } = journal.append({ sessionId: 's1', sessionName: 'work', text: 'forget this', at: NOW });
    quiet.deleteMessages('s1', [{ seq }]);
    expect(removed).toEqual(['forget this']);
  });

  it('carries an API reply\'s usage onto the chat record for the bubble badge', async () => {
    links.online.add('phone-machine');
    await bridge.sendToSession({ sessionId: 's1', text: 'done', usage: { contextTokens: 12345, thoughtCount: 2, toolCalls: 3 } });
    expect(links.records()[0]).toMatchObject({ text: 'done', contextTokens: 12345, thoughtCount: 2, toolCalls: 3 });
  });

  it('carries a CLI reply\'s context window, and no tool count it never had', async () => {
    links.online.add('phone-machine');
    await bridge.sendToSession({ sessionId: 's1', text: 'done', usage: { contextTokens: 60000, contextWindow: 200000 } });
    expect(links.records()[0]).toMatchObject({ contextTokens: 60000, contextWindow: 200000 });
    expect(links.records()[0]).not.toHaveProperty('toolCalls');
  });
});

/**
 * The session list's change notices — what replaced the phone polling the
 * whole list every two seconds. Real bridge, real gate, real SessionChangeFeed.
 */
describe('MobileChatBridge session change notices', () => {
  let feed: SessionChangeFeed;
  let noticing: MobileChatBridge;
  let clock: number;

  const bridgeOver = (listing: MobileGate) => new MobileChatBridge({
    links, deviceStore, gate: () => listing, journal, now: () => clock, sessionFeed: feed,
    isAdminProfile: profileId => profileId === '1',
    sessions: { getSession: (id: string) => SESSIONS.get(id) ?? null, updateSession: () => {} },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    clock = NOW;
    feed = new SessionChangeFeed({ epoch: 'e1' });
    const listing = new MobileGate({
      adminGuard: {
        isAdmin: profileId => profileId === '1',
        requireAdmin(profileId = '1') { if (profileId !== '1') throw new Error('Admin profile required'); },
      },
      deviceStore,
      // The delta reply as the real service shapes it: the cursor is the feed's.
      dispatch: async (_method, params) => (params as { since?: unknown } | undefined)?.since === undefined
        ? []
        : { epoch: feed.epoch, seq: feed.seq, full: true, sessions: [], removed: [] },
      rateLimiter: createDefaultMobileRateLimiter(),
    });
    bridge.stop();
    noticing = bridgeOver(listing);
    noticing.start();
    links.online.add('phone-machine');
  });

  afterEach(() => {
    noticing.stop();
    vi.useRealTimers();
  });

  const advance = async (ms: number) => {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  const fetchDelta = async (id: string) => {
    links.receive('phone-machine', encodeCall(id, 'session_list', { since: '0' }));
    await advance(0);
  };
  const notices = () => links.records().filter((r: any) => r?.t === 'changes');

  it('says nothing to a phone that has never fetched the list as a delta', async () => {
    feed.touch('s1');
    await advance(5_000);
    expect(notices()).toEqual([]);
  });

  it('owes nothing to a phone that asked for the plain list — that phone polls', async () => {
    links.receive('phone-machine', encodeCall('p1', 'session_list'));
    await advance(0);
    feed.touch('s1');
    await advance(5_000);
    expect(notices()).toEqual([]);
  });

  it('tells a phone that fetched a delta when the list next moves, naming the new seq', async () => {
    await fetchDelta('d1');
    expect(notices()).toEqual([]);

    feed.touch('s1');
    await advance(0);

    expect(notices()).toEqual([{ v: 1, t: 'changes', kind: 'sessions', seq: 1 }]);
  });

  it('sends ONE notice and then stays silent until the phone fetches again', async () => {
    await fetchDelta('d1');
    feed.touch('s1');
    await advance(0);

    // The phone is in a pocket: the desktop keeps moving, nothing more is sent.
    for (let i = 0; i < 20; i += 1) feed.touch('s1');
    await advance(60_000);
    expect(notices()).toHaveLength(1);

    // It looks again; the next move is announced.
    await fetchDelta('d2');
    feed.touch('s1');
    await advance(0);
    expect(notices()).toHaveLength(2);
  });

  it('holds a second notice until a second has passed since the first', async () => {
    await fetchDelta('d1');
    feed.touch('s1');
    await advance(0);
    expect(notices()).toHaveLength(1);

    // A visible phone refetches at once, and the list moves again straight away.
    await fetchDelta('d2');
    feed.touch('s1');
    await advance(900);
    expect(notices()).toHaveLength(1);

    await advance(100);
    expect(notices()).toHaveLength(2);
  });

  it('tells a phone about a move that landed between its reply and the arming', async () => {
    // The reply carries seq 0, but by the time the phone is armed the feed is at 1.
    const racing = new MobileGate({
      adminGuard: {
        isAdmin: profileId => profileId === '1',
        requireAdmin(profileId = '1') { if (profileId !== '1') throw new Error('Admin profile required'); },
      },
      deviceStore,
      dispatch: async () => {
        const reply = { epoch: feed.epoch, seq: feed.seq, full: true, sessions: [], removed: [] };
        feed.touch('s1');
        return reply;
      },
      rateLimiter: createDefaultMobileRateLimiter(),
    });
    noticing.stop();
    noticing = bridgeOver(racing);
    noticing.start();

    await fetchDelta('d1');

    expect(notices()).toEqual([{ v: 1, t: 'changes', kind: 'sessions', seq: 1 }]);
  });

  it('never tells a device that may not list sessions that they changed', async () => {
    deviceStore.update(phone.id, { allow: ['session_send_text'] });
    await fetchDelta('d1');
    feed.touch('s1');
    await advance(5_000);
    expect(notices()).toEqual([]);
  });

  it('sends nothing to a phone that went offline, and owes it nothing afterwards', async () => {
    await fetchDelta('d1');
    links.online.delete('phone-machine');
    feed.touch('s1');
    await advance(5_000);

    // Back online without having fetched: it is not chased with the old debt.
    links.online.add('phone-machine');
    feed.touch('s1');
    await advance(5_000);

    expect(notices()).toEqual([]);
  });

  it('sends nothing to a device disabled after it was armed', async () => {
    await fetchDelta('d1');
    deviceStore.update(phone.id, { enabled: false });
    feed.touch('s1');
    await advance(5_000);
    expect(notices()).toEqual([]);
  });

  it('stops announcing once stopped', async () => {
    await fetchDelta('d1');
    noticing.stop();
    feed.touch('s1');
    await advance(5_000);
    expect(notices()).toEqual([]);
  });
});

describe('protocol 6 walkthrough remote', () => {
  let manager: WalkthroughManager;
  let dir: string;
  let id: string;
  let stepId: string;
  let version: number;
  const send = vi.fn(async () => ({ deliveryStatus: 'confirmed' }));
  const resize = vi.fn();
  const step = { label: 'Pay', path: 'Cart', intent: 'Checkout' };
  const snapshot = vi.fn<() => Promise<Electron.NativeImage>>();

  beforeEach(() => {
    bridge.stop();
    vi.useFakeTimers();
    version = 6;
    snapshot.mockReset();
    dir = mkdtempSync(join(tmpdir(), 'mobile-walkthrough-'));
    manager = new WalkthroughManager(createWalkthroughStore(dir));
    links.online.add(phone.machineId);
    send.mockClear();
    const image = {
      isEmpty: () => false, getSize: () => ({ width: 1200, height: 900 }),
      toJPEG: vi.fn().mockReturnValueOnce(Buffer.alloc(900000)).mockReturnValue(Buffer.from('small')),
      resize,
    };
    resize.mockReturnValue(image);
    bridge = new MobileChatBridge({
      links, deviceStore, gate: () => gate, journal,
      sessions: { getSession: key => SESSIONS.get(key) ?? null, updateSession: vi.fn() },
      negotiatedProtocol: () => version,
      profileForSession: key => key === 's1' ? '1' : '2',
      walkthrough: { manager, send, snapshot, image: () => image as unknown as Electron.NativeImage },
    });
    bridge.start();
    id = manager.start({ sessionId: 's1', title: 'Test', targetDir: dir, source: 'live' }).id;
    stepId = manager.addStep(id, step).id;
  });

  afterEach(() => {
    bridge.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  async function remote(action: string, extra = {}) {
    links.receive(phone.machineId, Buffer.from(JSON.stringify({
      v: 1, t: 'walkthrough_command', walkthroughId: id, stepId, action, ...extra,
    })));
    await vi.advanceTimersByTimeAsync(0);
  }

  it('coalesces changes, shrinks oversized base64 and mirrors original-pixel ink', async () => {
    const frameId = await manager.addFrame(id, 'build/icon.png', 'image/png');
    manager.updateStep(id, stepId, { frameAttachmentId: frameId });
    const stroke = { tool: 'pen', points: [{ x: 3, y: 4 }] };
    await remote('stroke', { stroke, frameId, color: '#ff0000' });
    await vi.advanceTimersByTimeAsync(200);
    expect(links.sent).toHaveLength(1);
    expect(links.sent[0].payload.length).toBeLessThan(MAX_ENVELOPE_BYTES);
    expect(resize).toHaveBeenCalledWith({ width: 800 });
    expect(links.records()[0]).toMatchObject({
      t: 'walkthrough_state', stepId, ink: { strokes: [stroke] },
      attachment: { frameId, width: 1200, base64: Buffer.from('small').toString('base64') },
    });
  });

  it('reuses the content snapshot on repeat publishes and invalidates it when the body changes', async () => {
    snapshot.mockResolvedValue({
      isEmpty: () => false, getSize: () => ({ width: 320, height: 240 }),
      toPNG: () => Buffer.from('preview'),
    } as unknown as Electron.NativeImage);
    manager.updateStep(id, stepId, { content: { format: 'md', body: '# Pay' } });
    await vi.advanceTimersByTimeAsync(200);
    manager.setLayout(id, 'sidebar');
    await vi.advanceTimersByTimeAsync(200);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(links.records().at(-1)).toMatchObject({ layout: 'sidebar', attachment: { mime: 'image/png' } });
    manager.updateStep(id, stepId, { content: { format: 'md', body: '# Paid' } });
    await vi.advanceTimersByTimeAsync(200);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('adopts the phone-viewed content snapshot as the frame on the first stroke', async () => {
    const png = readFileSync('build/icon.png');
    snapshot.mockResolvedValue({
      isEmpty: () => false, getSize: () => ({ width: 320, height: 240 }), toPNG: () => png,
    } as unknown as Electron.NativeImage);
    manager.updateStep(id, stepId, { content: { format: 'html', body: '<table></table>' } });
    await vi.advanceTimersByTimeAsync(200);
    const stroke = { tool: 'pen', points: [{ x: 10, y: 20 }] };
    await Promise.all([
      remote('stroke', { stroke, frameId: stepId, color: '#ff0000', strokeId: 'a', offset: 0 }),
      remote('stroke', { stroke, frameId: stepId, color: '#ff0000', strokeId: 'b', offset: 0 }),
    ]);
    // The capture writes the frame to disk: wait on real I/O, not fake timers.
    vi.useRealTimers();
    await vi.waitFor(() => expect(manager.get(id)!.annotations?.[0]?.strokes).toHaveLength(2));
    const record = manager.get(id)!;
    const frameId = record.steps[0].frameAttachmentId;
    expect(frameId).toBeTruthy();
    expect(frameId).not.toBe(stepId);
    expect(record.frozen).toBe(true);
    expect(record.annotations?.find(a => a.frameAttachmentId === frameId)?.strokes).toHaveLength(2);
  });

  it('drops stale content captures and sends PNGs only to protocol 6 peers', async () => {
    version = 5;
    manager.updateStep(id, stepId, { description: 'Check total', content: { format: 'md', body: '# Pay' } });
    await vi.advanceTimersByTimeAsync(200);
    expect(snapshot).not.toHaveBeenCalled();
    expect(links.records()).toEqual([]);
    version = 6;
    const image = {
      isEmpty: () => false, getSize: () => ({ width: 320, height: 240 }),
      toPNG: () => Buffer.from('pixels'),
    } as unknown as Electron.NativeImage;
    let finish!: (value: Electron.NativeImage) => void;
    snapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(image);
    manager.setLayout(id, 'slides');
    await vi.advanceTimersByTimeAsync(200);
    const latest = manager.addStep(id, step);
    finish(image);
    await vi.advanceTimersByTimeAsync(200);
    expect(links.records()).toEqual([expect.objectContaining({ stepId: latest.id })]);
    await remote('back', { stepId: latest.id });
    await vi.advanceTimersByTimeAsync(200);
    expect(links.records().at(-1)).toMatchObject({
      stepId, description: 'Check total', index: 1, liveIndex: 2, following: false, attachment: { mime: 'image/png', base64: 'cGl4ZWxz' },
    });
    await remote('jump');
    expect(manager.get(id)?.userViewedStepId).toBe(latest.id);
  });

  it('routes only current v6 comments through owner chat and stays paused', async () => {
    manager.setStatus(id, 'paused');
    version = 5;
    await remote('comment', { text: 'legacy' });
    version = 6;
    await remote('comment', { text: 'old', stepId: 'stale' });
    expect(dispatched).toEqual([]);
    await remote('comment', { text: 'look', sessionId: 's2' });
    expect(dispatched).toEqual([{
      method: 'session_send_text', params: { sessionId: 's1', text: 'look' }, deviceId: `mobile:${phone.id}`,
    }]);
    expect(send).not.toHaveBeenCalled();
    expect(manager.get(id)).toMatchObject({ status: 'paused', userViewedStepId: stepId });
  });

  it('routes controls to the manager with only the authenticated proxy as sender', async () => {
    const command = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId, action: 'pause' } as const;
    expect(decodeRecord(encodeWalkthrough(command))).toEqual(command);
    await remote('pause', { senderSessionId: 's1', sessionId: 's2' });
    expect(manager.get(id)?.status).toBe('paused');
    expect(send).toHaveBeenCalledWith('s1', expect.any(String), expect.objectContaining({
      senderSessionId: `mobile:${phone.id}`, walkthrough: expect.objectContaining({ kind: 'pause' }),
    }));
    await remote('resume');
    expect(manager.get(id)?.status).toBe('running');
    await remote('layout', { layout: 'slides' });
    expect(manager.get(id)?.layout).toBe('slides');
    await remote('case', { mode: 'wait', text: 'retry' });
    expect(manager.get(id)?.steps.at(-1)?.caseMode).toBe('wait');
  });

  it('returns a private undo refusal when the desktop has resumed the frame', async () => {
    const frameId = await manager.addFrame(id, 'build/icon.png', 'image/png');
    manager.updateStep(id, stepId, { frameAttachmentId: frameId });
    manager.freeze(id, stepId, frameId);
    manager.ink(id, stepId, frameId, { tool: 'pen', points: [{ x: 1, y: 2 }] }, '#112233');
    manager.setViewedStep(id, null, 'desktop');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await remote('undo', { frameId });
      expect(links.sent.map(entry => entry.machineId)).toEqual([phone.machineId]);
      expect(links.records()[0]).toMatchObject({ t: 'walkthrough_state', frozen: false, notice: 'undo_unfrozen' });
      expect(manager.get(id)?.annotations?.[0].strokes).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('contains a stale frame rejection and continues handling commands', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await remote('stroke', {
        frameId: 'stale', stroke: { tool: 'pen', points: [{ x: 1, y: 2 }] }, color: '#abcdef',
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Walkthrough stroke rejected'));
      expect(manager.get(id)?.frozen).toBeFalsy();
      await remote('pause');
      expect(manager.get(id)?.status).toBe('paused');
    } finally {
      warn.mockRestore();
    }
  });

  it('restores a mid-step view on reconnect and cancels queued pushes on stop', async () => {
    links.online.clear();
    await vi.advanceTimersByTimeAsync(200);
    links.online.add(phone.machineId);
    links.receive(phone.machineId, encodeCall('cursor', '__chat_cursor__'));
    await vi.advanceTimersByTimeAsync(200);
    expect(links.records().at(-1)).toMatchObject({ t: 'walkthrough_state', stepId });
    links.sent.length = 0;
    manager.setLayout(id, 'sidebar');
    bridge.stop();
    await vi.advanceTimersByTimeAsync(200);
    expect(links.sent).toHaveLength(0);
  });

  it('requires the prompt grant and rechecks device binding before a pending push', async () => {
    deviceStore.update(phone.id, { allow: [] });
    await remote('pause');
    expect(manager.get(id)?.status).toBe('running');
    deviceStore.update(phone.id, { enabled: false, allow: ['*'] });
    await remote('pause');
    await vi.advanceTimersByTimeAsync(200);
    expect(links.sent).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects unknown, stale, malformed, cross-profile, ended and legacy commands', async () => {
    version = 5;
    await remote('pause');
    await vi.advanceTimersByTimeAsync(200);
    expect(links.sent).toHaveLength(0);
    version = 6;
    await remote('pause', { walkthroughId: 'missing' });
    await remote('pause', { stepId: 'old' });
    await remote('layout', { layout: 'invalid' });
    expect(manager.get(id)?.layout).toBe('frame');
    expect(manager.get(id)?.status).toBe('running');
    const second = manager.addStep(id, step).id;
    await remote('back', { stepId: second });
    expect(manager.get(id)?.userViewedStepId).toBe(stepId);
    await remote('next');
    manager.end(id);
    await remote('back', { stepId: second });
    expect(manager.get(id)?.userViewedStepId).toBe(second);
    await vi.advanceTimersByTimeAsync(200);
    links.sent.length = 0;
    const other = manager.start({ sessionId: 's2', title: 'Other', targetDir: dir, source: 'live' });
    await remote('pause', { walkthroughId: other.id, stepId: null });
    await vi.advanceTimersByTimeAsync(200);
    expect(links.sent).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
});
