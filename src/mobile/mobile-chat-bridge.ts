/**
 * MobileChatBridge — the paired phone as a chat surface, and the ONE inbound
 * call path from a phone into Helm's tools.
 *
 * Two directions, deliberately asymmetric:
 *
 * OUTBOUND. An agent message for a session is encoded as a `chat` record and
 * pushed to EVERY linked, enabled phone. Fan-out across phones is unconditional,
 * exactly as fan-out across surfaces is (see ChatBroker): a second device is not
 * a reason to keep a message from the first. Every message is also appended to
 * the journal — once, delivered or not — and stamped with its `seq`, which is
 * what a phone that missed the live send catches up from.
 *
 * CATCH-UP. On link up a phone reports the last seq it holds with the reserved
 * `__chat_cursor__` call; the gate answers it (so a disabled device gets nothing)
 * and this bridge then replays the journal gap over the same link, oldest first.
 * See docs/chat-fan-out.md.
 *
 * INBOUND. Calls and protocol-6 walkthrough commands both go through
 * `MobileGate.handle` — there is no other route to a tool from here, and no
 * second gate. A phone's chat REPLY is therefore a `session_send_text` call,
 * gated like any other, rather than a privileged side channel that
 * would have to be trusted separately. Anything that is not a well-formed record
 * from a REGISTERED machine is dropped silently: answering would tell a stranger
 * their bytes were understood.
 *
 * CHANGE NOTICES. A phone that fetched the session list as a delta is owed ONE
 * `changes` record the next time the list moves — and then nothing until it
 * fetches again. That is what replaced the phone's two-second poll; see
 * `armSessionNotice` and docs/chat-fan-out.md.
 *
 * If no gate is wired the bridge denies rather than degrading — a missing
 * boundary must never become an open one.
 *
 * Per invariant 7's spirit, nothing here throws into the transport: every
 * failure is logged and answered (or dropped).
 */

import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { ContentPreview, control, mirror, targetsCurrentView, type MobileWalkthrough } from './mobile-walkthrough.js';
import type { Walkthrough } from '../types/walkthrough.js';
import { mobileAuthContext } from './mobile-identity.js';
import { RESERVED_WALKTHROUGH_METHOD, GateError, MOBILE_DENY_MESSAGE, RESERVED_CHAT_CURSOR_METHOD, RESERVED_CHAT_DELETE_METHOD } from './mobile-gate.js';
import type { ChatJournalEntry } from './mobile-chat-journal.js';
import {
  BLOB_UPLOAD_MIN_PROTOCOL, WALKTHROUGH_MIN_PROTOCOL,
} from './protocol-version.js';
import { MAX_ENVELOPE_BYTES, decodeBlobResult, decodeRecord, encodeBlobResult, encodeChanges, encodeChat, encodeCompressed, encodeError, encodeResult, isBlobPayload } from './mobile-envelope.js';
import type { ChatRecordInput, MobileCallRecord, MobileChatKind } from './mobile-envelope.js';
import { renderCallInterruption } from './mobile-call-interruption.js';
import type { MobileArtifactUploadService } from './mobile-artifact-upload.js';
import { isArtifactDownloadBinary } from '../session/artifact-download.js';
import type { ChatBridge, ChatOutboundMessage, ChatSendResult } from '../session/chat/chat-bridge.js';
import type { MobileDeviceStore } from './mobile-device-store.js';
import type { MobileChatJournal } from './mobile-chat-journal.js';
import type { SessionAlertKind } from '../session/session-alert.js';

/** The provider key the phone surface owns. */
export const MOBILE_CHAT_PROVIDER = 'mobile';

/**
 * The one tool whose accepted calls are conversation, not just effects — the
 * phone's chat reply. Spelled here because recognising it is what lets a
 * phone's own words survive into the journal.
 */
const SESSION_SEND_TEXT_METHOD = 'session_send_text';

/** The tool whose delta form arms a change notice. */
const SESSION_LIST_METHOD = 'session_list';

/** The `changes` record kind for the session list. Mirrored in the phone app. */
export const SESSIONS_CHANGE_KIND = 'sessions';
/** The `changes` kind telling a phone its User Tasks board moved; it refetches. */
export const USER_TASKS_CHANGE_KIND = 'userTasks';
/** The `changes` kind telling a phone a factory was paused or resumed; it refetches factory_summary. */
export const FACTORIES_CHANGE_KIND = 'factories';
/** The `changes` kind telling a phone that a plan's conversation or notebook moved; it refetches the plan it shows. */
export const PLAN_CHAT_CHANGE_KIND = 'planChat';

/**
 * The least time between two notices to one phone. A visible phone refetches
 * the moment it is told, which re-arms it — so without a floor a session whose
 * dot flickers would turn the feed into a stream. One second is still faster
 * than the two-second poll it replaced, and each refetch is a delta.
 */
export const SESSION_NOTICE_MIN_GAP_MS = 1_000;

const JSONRPC_SERVER_ERROR = -32000;

/** The slice of SessionChangeFeed this bridge announces. */
export interface MobileSessionFeed {
  readonly seq: number;
  on(event: 'moved', handler: () => void): unknown;
  off(event: 'moved', handler: () => void): unknown;
}

/** The slice of MobileLinkManager this bridge drives. Narrow by design: no BLE. */
export interface MobileMessageLinks {
  isOnline(machineId: string): boolean;
  send(machineId: string, message: Buffer): boolean;
  on(event: 'message', handler: (machineId: string, payload: Buffer) => void): unknown;
  on(event: 'offline', handler: (machineId: string) => void): unknown;
  off?(event: 'message', handler: (machineId: string, payload: Buffer) => void): unknown;
  off?(event: 'offline', handler: (machineId: string) => void): unknown;
}

/** The gate's one method, resolved lazily so wiring order does not matter. */
export interface MobileCallGate {
  handle(deviceId: string, method: string, params: unknown): Promise<unknown>;
}

/** Minimal session view: a chat record names the session it belongs to. */
export interface MobileChatSessions {
  getSession(sessionId: string): { id: string; name: string; interactionChannel?: 'remote' | 'desktop' } | null;
  /** The single mutation this bridge needs: mark where the conversation moved. */
  updateSession(sessionId: string, patch: { interactionChannel: 'remote' | 'desktop' }): unknown;
}

export interface MobileChatBridgeDeps {
  links: MobileMessageLinks;
  deviceStore: Pick<MobileDeviceStore, 'list' | 'getByMachineId'>;
  /** MUST resolve to the ONE MobileGate. Returning undefined denies everything. */
  gate: () => MobileCallGate | undefined;
  sessions: MobileChatSessions;
  walkthrough?: MobileWalkthrough;
  /** Profile that owns a session. Missing ownership is treated as unroutable. */
  profileForSession?: (sessionId: string) => string | undefined;
  /** Every journaled message is appended here once, delivered or not. */
  journal: MobileChatJournal;
  /**
   * The protocol-4 upload reassembler. ABSENT means uploads do not exist on
   * this link set, and an inbound blob is dropped like any other malformed
   * record — a missing feature must never become an open door.
   */
  uploads?: MobileArtifactUploadService;
  /** Resolve the profile-owned upload reassembler for a paired device. */
  uploadsForDevice?: (deviceId: string) => MobileArtifactUploadService | undefined;
  /**
   * The protocol version the link to a machineId negotiated. Absent means 0:
   * nothing was negotiated, so no upload may be accepted. The slot itself was
   * opened through the gate — this check is what keeps a phone on an OLD
   * protocol from pushing bytes at a reassembler its handshake never agreed to.
   */
  negotiatedProtocol?: (machineId: string) => number;
  /**
   * The session list's change feed. ABSENT means no phone is ever told the
   * list moved — the delta fetch still works, it is just never prompted.
   */
  sessionFeed?: MobileSessionFeed;
  /** All profile feeds, used to notify each phone about only its own session list. */
  sessionFeeds?: () => Iterable<MobileSessionFeed>;
  sessionFeedForProfile?: (profileId: string) => MobileSessionFeed | undefined;
  isAdminProfile?: (profileId: string) => boolean;
  /** Told which journaled messages a user deleted — an API tool drops them from its history. */
  onMessagesDeleted?: (sessionId: string, removed: ChatJournalEntry[]) => void;
  now?: () => number;
}

/** One bubble the user deleted: a journaled message by seq, or a phone's own send by originId. */
export type ChatDeleteItem = { seq: number } | { originId: string };

export class MobileChatBridge implements ChatBridge {
  readonly provider = MOBILE_CHAT_PROVIDER;

  private readonly deps: MobileChatBridgeDeps;
  private readonly now: () => number;
  private readonly onMessage = (machineId: string, payload: Buffer) => {
    void this.handleInbound(machineId, payload).catch((error) => {
      logger.error(`[MobileChat] Unhandled inbound processing failure for ${machineId}: ${describe(error)}`);
    });
  };
  private listening = false;
  private chatMessageObserver?: (sessionId: string) => void;
  /**
   * Phones owed a session-list notice, with the seq each one already holds.
   * A phone is here from its delta fetch until its one notice goes out.
   */
  private userTaskSeq = 0;
  private factorySeq = 0;
  private planChatSeq = 0;
  private readonly sessionNoticeOwed = new Map<string, { profileId: string; seq: number }>();
  /** Notices waiting out the gap, so a burst of moves schedules one send. */
  private readonly sessionNoticeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sessionNoticeSentAt = new Map<string, number>();
  /** The session feeds listened to. Profiles come and go while the bridge runs. */
  private readonly followedFeeds = new Set<MobileSessionFeed>();
  private readonly onSessionsMoved = () => {
    for (const machineId of this.sessionNoticeOwed.keys()) this.scheduleSessionNotice(machineId);
  };

  constructor(deps: MobileChatBridgeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Observe session replies accepted by at least one phone. The user's own words are silent there, so they do not count. */
  setChatMessageObserver(observer: (sessionId: string) => void): void {
    this.chatMessageObserver = observer;
  }

  /** Begin accepting inbound records. Idempotent. */
  start(): void {
    if (this.listening) return;
    this.listening = true;
    this.deps.walkthrough?.manager.on('walkthrough:changed', this.onWalkthrough);
    this.deps.links.on('message', this.onMessage);
    this.deps.links.on('offline', this.onOffline);
    for (const feed of this.sessionFeeds()) this.followSessionFeed(feed);
  }

  /** Listen to a profile's session feed. Before start() this does nothing: start() takes every feed there is. */
  followSessionFeed(feed: MobileSessionFeed): void {
    if (!this.listening || this.followedFeeds.has(feed)) return;
    feed.on('moved', this.onSessionsMoved);
    this.followedFeeds.add(feed);
  }

  /** The profile is going: let go of its feed, and of the notices its phones were still owed. */
  unfollowSessionFeed(profileId: string, feed: MobileSessionFeed): void {
    feed.off('moved', this.onSessionsMoved);
    this.followedFeeds.delete(feed);
    for (const [machineId, owed] of this.sessionNoticeOwed) {
      if (owed.profileId === profileId) this.sessionNoticeOwed.delete(machineId);
    }
  }

  /** Stop accepting inbound records. Idempotent. */
  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    this.deps.walkthrough?.manager.off('walkthrough:changed', this.onWalkthrough);
    for (const timer of this.walkthroughTimers.values()) clearTimeout(timer);
    this.walkthroughTimers.clear();
    this.contentPreview.clear();
    this.deps.links.off?.('message', this.onMessage);
    this.deps.links.off?.('offline', this.onOffline);
    for (const feed of this.followedFeeds) feed.off('moved', this.onSessionsMoved);
    this.followedFeeds.clear();
    for (const timer of this.sessionNoticeTimers.values()) clearTimeout(timer);
    this.sessionNoticeTimers.clear();
    this.sessionNoticeOwed.clear();
  }

  /**
   * Always: the journal is this surface's first job and it takes every message
   * whether or not a phone is linked right now — gating on a live link let the
   * broker skip the append, so an offline phone had nothing to catch up from and
   * the desktop operator chat lost every reply sent while no phone was around.
   * The live push still reports not-sent honestly when no phone took it, and
   * `saved: true` says the desktop Chat pane has the message regardless.
   */
  isAvailable(): boolean {
    return true;
  }

  async sendToSession(message: ChatOutboundMessage): Promise<ChatSendResult> {
    const session = this.deps.sessions.getSession(message.sessionId);
    if (!session) return { sent: false, reason: `Session not found: ${message.sessionId}` };

    const input: ChatRecordInput = {
      sessionId: session.id,
      sessionName: session.name,
      text: message.text,
      at: this.now(),
      ...(message.originId ? { originId: message.originId } : {}),
      ...(message.broadcast ? { broadcast: true as const } : {}),
      ...(message.planId ? { planId: message.planId } : {}),
      ...(message.filePath ? { filePath: message.filePath } : {}),
      ...(message.asVoice ? { voice: true } : {}),
      // The ids are what the phone can actually act on; the path beside them is
      // another machine's filesystem and has never been fetchable from here.
      ...(message.attachment
        ? {
            artifactId: message.attachment.artifactId,
            attachmentId: message.attachment.attachmentId,
            filename: message.attachment.filename,
            mimeType: message.attachment.mimeType,
            sizeBytes: message.attachment.sizeBytes,
            ...(message.attachment.sha256 ? { sha256: message.attachment.sha256 } : {}),
            ...(message.attachment.generatedMedia ? { generatedMedia: true } : {}),
            ...(message.attachment.filePath ? { filePath: message.attachment.filePath } : {}),
          }
        : {}),
      ...message.usage,
    };

    // Journaled BEFORE anyone is told, with its seq: the seq is what a phone
    // that missed this live send will ask to catch up from. Appending once,
    // here, regardless of how many phones take it — and regardless of whether
    // ANY do — is the whole reason the journal and the fan-out row can stay
    // honest independently.
    return this.journalAndPush(input);
  }

  /**
   * Echo what the user SAID at the desktop (voice hold-to-talk) into the
   * conversation, so the phone shows the same exchange. Unlike a phone reply —
   * which its sender already shows — no phone has these words yet, so they are
   * pushed live as well as journaled. `originId` is desktop-namespaced so it can
   * never match a phone's own call id.
   */
  recordDesktopTurn(sessionId: string, text: string, turnId: string): void {
    const session = this.deps.sessions.getSession(sessionId);
    if (!session) return;
    this.journalAndPush({
      sessionId: session.id,
      sessionName: session.name,
      text,
      at: this.now(),
      originId: `desktop:${turnId}`,
    });
  }

  /** Journal and push an inbound message from a non-phone surface without
   * sending it back to its source provider. */
  recordExternalTurn(input: ChatRecordInput): void {
    if (input.originId && this.deps.journal.findByOriginId(input.sessionId, input.originId)) return;
    this.journalAndPush(input);
  }

  /**
   * Delete journaled messages of one session: each is removed from the journal
   * and replaced by a `kind: 'deleted'` tombstone pushed to every surface (and
   * journaled, so offline phones catch up). Unknown items are skipped — the
   * phone already removed its bubble, and a lost message is not an error.
   */
  deleteMessages(sessionId: string, items: readonly ChatDeleteItem[], allowedProfileId?: string): number {
    if (allowedProfileId !== undefined && this.profileForSession(sessionId) !== allowedProfileId) return 0;
    const session = this.deps.sessions.getSession(sessionId);
    const removed: ChatJournalEntry[] = [];
    for (const item of items) {
      const target = 'seq' in item
        ? this.deps.journal.since(item.seq - 1).find(entry => entry.seq === item.seq && entry.record.sessionId === sessionId) ?? null
        : this.deps.journal.findByOriginId(sessionId, item.originId);
      if (!target || !this.deps.journal.remove(target.seq)) continue;
      removed.push(target);
      this.journalAndPush({
        sessionId,
        sessionName: session?.name ?? target.record.sessionName,
        text: '',
        at: this.now(),
        kind: 'deleted',
        deletes: target.seq,
      });
    }
    if (removed.length) this.deps.onMessagesDeleted?.(sessionId, removed);
    return removed.length;
  }

  /** Delete the journaled result bubbles that point at one stored attachment. */
  deleteAttachmentMessages(sessionId: string, artifactId: string, attachmentId: string): number {
    const items = this.deps.journal.sessionEntries(sessionId)
      .filter(({ record }) => record.artifactId === artifactId && record.attachmentId === attachmentId)
      .map(({ seq }) => ({ seq }));
    return this.deleteMessages(sessionId, items);
  }

  private journalAndPush(input: ChatRecordInput): ChatSendResult {
    const { seq } = this.deps.journal.append(input);
    const payload = encodeLiveChat(input, seq);

    // Checked AFTER the append, not before: a message no phone was online to
    // take is precisely the one the journal exists to keep. The row below stays
    // as honest as it ever was — not-sent with today's reason.
    const profileId = this.profileForSession(input.sessionId);
    const machines = profileId ? this.linkedMachines(profileId) : [];
    if (machines.length === 0) return { sent: false, saved: true, reason: 'No phone is linked' };

    // Every linked phone gets it; one refusing does not cancel the others.
    const sent = machines.map(machineId => this.send(machineId, payload));
    const carried = sent.some(Boolean);
    if (carried && input.kind === undefined && input.originId === undefined) this.chatMessageObserver?.(input.sessionId);
    return carried
      ? { sent: true, saved: true }
      : { sent: false, saved: true, reason: 'No linked phone accepted the message' };
  }

  /**
   * Push an ALERT — something happened to a session — to every linked phone.
   *
   * The same record shape as a message, with `kind` set, which is what tells the
   * phone to raise a notification instead of appending to the thread. It goes out
   * UNCONDITIONALLY, alongside other chat surfaces — see docs/chat-fan-out.md.
   *
   * Returns false when nothing carried it; the caller logs, nobody retries. An
   * alert is only true at the moment it happens.
   */
  sendAlert(sessionId: string, kind: SessionAlertKind, text: string): boolean {
    return this.pushKind(sessionId, kind, text);
  }

  /**
   * RING the user — an incoming voice call from `sessionId` (any session),
   * with `reason` as what the phone shows. Same alert shape, `kind: 'ring'`;
   * the phone raises a full-screen call and Accept starts an ordinary Call Helm
   * to that session. Fire-and-forget: a ring nobody took is reported, not queued.
   */
  sendRing(sessionId: string, reason: string): boolean {
    return this.pushKind(sessionId, 'ring', reason);
  }

  /**
   * Move the phone's live call from `fromSessionId` to `toSessionId`, with
   * `line` spoken as it happens. The phone moves only a call it holds with
   * `fromSessionId`, so a session can hand over its own call and nobody else's.
   */
  sendTransfer(fromSessionId: string, toSessionId: string, line: string): boolean {
    return this.pushKind(toSessionId, 'transfer', line, { fromSessionId });
  }

  private pushKind(sessionId: string, kind: MobileChatKind, text: string, extra: Partial<ChatRecordInput> = {}): boolean {
    const session = this.deps.sessions.getSession(sessionId);
    if (!session) return false;

    const profileId = this.profileForSession(sessionId);
    const machines = profileId ? this.linkedMachines(profileId) : [];
    if (machines.length === 0) return false;

    const payload = encodeChat({
      sessionId: session.id,
      sessionName: session.name,
      text,
      at: this.now(),
      kind,
      ...extra,
    });

    return machines.map(machineId => this.send(machineId, payload)).some(Boolean);
  }

  /**
   * Push an ARTIFACT notice — one of the session's artifacts was created or
   * revised. The same alert shape as `sendAlert`, carrying `kind: 'artifact'`
   * plus the artifact id and title so the phone can key its row on the artifact
   * rather than the session. Fire-and-forget like every other push: a notice is
   * only true while it happens.
   */
  sendArtifact(sessionId: string, artifactId: string, title: string): boolean {
    const session = this.deps.sessions.getSession(sessionId);
    if (!session) return false;

    const profileId = this.profileForSession(sessionId);
    const machines = profileId ? this.linkedMachines(profileId) : [];
    if (machines.length === 0) return false;

    const payload = encodeChat({
      sessionId: session.id,
      sessionName: session.name,
      text: title,
      at: this.now(),
      artifactId,
      title,
      kind: 'artifact',
    });

    return machines.map(machineId => this.send(machineId, payload)).some(Boolean);
  }

  /**
   * The profile's User Tasks board changed. Every linked phone of that profile
   * gets one small `changes` notice and refetches; no task data rides the push.
   */
  sendUserTasksChanged(profileId: string): boolean {
    const payload = encodeChanges(USER_TASKS_CHANGE_KIND, ++this.userTaskSeq);
    return this.linkedMachines(profileId).map(machineId => this.send(machineId, payload)).some(Boolean);
  }

  /**
   * A factory of the profile was paused or resumed. No session row moves on that, so the session
   * notice would never tell the phone. Same shape as the User Tasks one: a nudge, no data.
   */
  sendFactoriesChanged(profileId: string): boolean {
    const payload = encodeChanges(FACTORIES_CHANGE_KIND, ++this.factorySeq);
    return this.linkedMachines(profileId).map(machineId => this.send(machineId, payload)).some(Boolean);
  }

  /** Something a plan's conversation or notebook shows has changed. Same shape as the two above. */
  sendPlanChatChanged(profileId: string): boolean {
    const payload = encodeChanges(PLAN_CHAT_CHANGE_KIND, ++this.planChatSeq);
    return this.linkedMachines(profileId).map(machineId => this.send(machineId, payload)).some(Boolean);
  }

  // Only one walkthrough is active. Keep one render, including while it is in flight.
  private readonly contentPreview = new ContentPreview();
  private readonly walkthroughTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private supportsWalkthrough(machineId: string): boolean {
    return (this.deps.negotiatedProtocol?.(machineId) ?? 0) >= WALKTHROUGH_MIN_PROTOCOL;
  }

  private readonly onWalkthrough = ({ id }: Walkthrough): void => {
    if (this.walkthroughTimers.has(id)) return;
    this.walkthroughTimers.set(id, setTimeout(async () => {
      this.walkthroughTimers.delete(id);
      try {
        const deps = this.deps.walkthrough;
        let record = deps?.manager.get(id);
        if (!deps || !record || !this.deps.sessions.getSession(record.sessionId)) return;
        const profile = this.profileForSession(record.sessionId);
        if (!profile) return;
        let machines = this.linkedMachines(profile).filter(machine => this.supportsWalkthrough(machine));
        if (!machines.length) return;
        const step = record.steps.find(item => item.id === record?.userViewedStepId);
        let snapshot: Electron.NativeImage | undefined;
        if (step?.content && !step.frameAttachmentId && deps.snapshot && record.status !== 'ended') {
          try {
            snapshot = await this.contentPreview.render(step, deps.snapshot);
          } catch (error) {
            logger.warn(`[MobileChat] Snapshot failed: ${describe(error)}`);
          }
          // A seek, disconnect or re-pair may have raced the capture.
          record = deps.manager.get(id);
          if (!this.listening || record?.userViewedStepId !== step.id || record.status === 'ended' ||
              !this.deps.sessions.getSession(record.sessionId) || this.profileForSession(record.sessionId) !== profile) return;
          const current = record.steps.find(item => item.id === step.id);
          if (current?.frameAttachmentId || current?.content?.body !== step.content.body ||
              current.content.format !== step.content.format) return;
          const peers = this.linkedMachines(profile);
          machines = machines.filter(machine => peers.includes(machine) && this.supportsWalkthrough(machine));
        }
        if (record.status === 'ended') this.contentPreview.clear();
        const payload = mirror(record, deps, snapshot);
        if (payload.length >= MAX_ENVELOPE_BYTES) return;
        for (const machine of machines) this.send(machine, payload);
      } catch (error) {
        logger.warn(`[MobileChat] Walkthrough mirror failed: ${describe(error)}`);
      }
    }, 150));
  };

  /** Enabled, registered devices this hub currently holds a link to. */
  private linkedMachines(profileId = '1', excludingMachineId?: string): string[] {
    return this.deps.deviceStore
      .list()
      .filter(device => device.enabled !== false && device.userProfileId === profileId
        && device.machineId !== excludingMachineId
        && this.deps.links.isOnline(device.machineId))
      .map(device => device.machineId);
  }

  private profileForSession(sessionId: string): string | undefined {
    return this.deps.profileForSession ? this.deps.profileForSession(sessionId) : '1';
  }

  private sessionFeeds(): MobileSessionFeed[] {
    const feeds = [...(this.deps.sessionFeeds?.() ?? [])];
    if (this.deps.sessionFeed) feeds.push(this.deps.sessionFeed);
    return [...new Set(feeds)];
  }

  /**
   * One inbound record. Resolves the LOCAL device record id from the machineId —
   * the gate is keyed on the record id, the link manager on the machineId, and
   * `getByMachineId` is the only bridge between the two.
   */
  private async handleInbound(machineId: string, payload: Buffer): Promise<void> {
    logger.info(`[MobileChat] Inbound record received from ${machineId} bytes=${payload.length}`);
    const device = this.deps.deviceStore.getByMachineId(machineId);
    if (!device) {
      logger.warn(`[MobileChat] Dropped a record from an unregistered machine ${machineId}`);
      return;
    }

    // An upload slice (protocol 4). Not a call, so not gate material: it fills
    // a slot only a gated call could have opened, and it answers nothing — the
    // commit call does. Refused silently, like any other record this side does
    // not understand, when the link or this hub never agreed to uploads.
    if (isBlobPayload(payload)) {
      this.takeUploadSlice(machineId, device.id, payload, device.userProfileId);
      return;
    }

    const record = decodeRecord(payload);
    if (record?.t === 'walkthrough_command') {
      const { walkthrough } = this.deps;
      const gate = this.deps.gate();
      if (!walkthrough || !gate || !this.supportsWalkthrough(machineId)) return;
      const profile = device.userProfileId;
      try {
        await gate.handle(device.id, RESERVED_WALKTHROUGH_METHOD, {});
      } catch (error) {
        if (error instanceof GateError) return;
        throw error;
      }
      const bound = this.deps.deviceStore.getByMachineId(machineId);
      const target = walkthrough.manager.get(record.walkthroughId);
      if (!this.listening || !this.supportsWalkthrough(machineId) || !bound || bound.id !== device.id || bound.enabled === false ||
          !bound.userProfileId || bound.userProfileId !== profile || !target ||
          !this.deps.sessions.getSession(target.sessionId) ||
          this.profileForSession(target.sessionId) !== bound.userProfileId) return;
      try {
        if (record.action === 'comment') {
          if (!targetsCurrentView(target, record)) return;
          // The v6 command has no RPC id. Give its chat echo a unique origin, without sending an unsolicited RPC result.
          const call: MobileCallRecord = {
            v: record.v, t: 'call', id: randomUUID(), method: SESSION_SEND_TEXT_METHOD,
            params: { sessionId: target.sessionId, text: record.text },
          };
          this.markChannelAffinity(call, bound.userProfileId);
          await gate.handle(bound.id, call.method, call.params);
          this.journalPhoneReply(machineId, bound.userProfileId, call);
          return;
        }
        let command = record;
        if ('frameId' in command && command.action !== 'frame' && command.stepId && command.frameId === command.stepId) {
          if (!targetsCurrentView(target, command)) return;
          const frameId = await this.contentPreview.adopt(walkthrough.manager, target, command.stepId);
          if (!frameId) return;
          command = { ...command, frameId };
        }
        await control(walkthrough.manager.get(target.id) ?? target, command, mobileAuthContext(bound.id).sessionId!, walkthrough, notice => {
          const payload = mirror(target, walkthrough, undefined, notice);
          if (payload.length < MAX_ENVELOPE_BYTES) this.send(machineId, payload);
        });
      } catch (error) {
        logger.warn(`[MobileChat] Walkthrough ${record.action} rejected: ${describe(error)}`);
      }
      return;
    }
    if (!record || record.t !== 'call') {
      // A phone may only ASK. Results and chat records travel Helm → phone only.
      logger.warn(`[MobileChat] Dropped a malformed or non-call record from ${device.id}`);
      return;
    }
    // The phone's NEWEST call says whether it can inflate — so a reinstalled
    // older APK turns compression off with its first call, before its replay.
    if (record.compress === true) this.gzipLinks.add(machineId);
    else this.gzipLinks.delete(machineId);

    const gate = this.deps.gate();
    if (!gate) {
      logger.error('[MobileChat] No MobileGate is wired — denying the call rather than dispatching it');
      this.answer(machineId, encodeError(record.id, JSONRPC_SERVER_ERROR, MOBILE_DENY_MESSAGE));
      return;
    }

    try {
      logger.info(`[MobileChat] Dispatching ${record.method} id=${record.id} from ${machineId}`);
      // The first phone prompt's hooks must see away mode while the gate
      // delivers it. This record has already been decoded from a registered
      // device; a later gate refusal leaves the channel remote until desktop use.
      if (record.method === SESSION_SEND_TEXT_METHOD) this.markChannelAffinity(record, device.userProfileId);
      const result = await gate.handle(device.id, record.method, paramsForDispatch(record));
      logger.info(`[MobileChat] Dispatch completed ${record.method} id=${record.id} from ${machineId}`);
      // A download answers with FILE BYTES, which JSON can only carry as base64.
      // The gate has already run — this is purely how the ANSWER is written.
      // The cursor call's MEANING is the replay it licenses; its answer names
      // the journal's epoch and newest seq, so a phone whose cursor belongs to
      // a recreated journal resets and asks again from zero. The device's
      // profile rides in the epoch: a device moved to another profile resets
      // the same way and replays the history it is now allowed to see. It runs
      // only after the gate said yes, which is what keeps a disabled device
      // from pulling the journal; see RESERVED_CHAT_CURSOR_METHOD.
      const isCursor = record.method === RESERVED_CHAT_CURSOR_METHOD;
      const answer = isCursor
        ? { ...result as object, epoch: `${this.deps.journal.epoch}:${device.userProfileId}`, latestSeq: this.deps.journal.latestSeq() }
        : result;
      this.answer(
        machineId,
        isArtifactDownloadBinary(result)
          ? encodeBlobResult({ id: record.id, ...result })
          : encodeResult(record.id, answer),
      );
      if (isCursor) {
        this.replayAfter(machineId, cursorIn(record.params));
        // A phone joining mid-step should not have to wait for the next edit.
        if (this.supportsWalkthrough(machineId)) {
          const active = this.deps.walkthrough?.manager.getActive();
          if (active && this.profileForSession(active.sessionId) === device.userProfileId) this.onWalkthrough(active);
        }
      }
      if (record.method === RESERVED_CHAT_DELETE_METHOD) {
        const request = chatDeleteIn(record.params);
        if (request) this.deleteMessages(request.sessionId, request.items, device.userProfileId);
      }
      // A delta fetch the gate ALLOWED is the phone saying "tell me when this
      // moves". Armed only here, after the gate, so a device that may not list
      // sessions is never told that they changed either.
      if (record.method === SESSION_LIST_METHOD) this.armSessionNotice(machineId, result);
      // An ACCEPTED reply from a phone is part of the conversation the journal
      // exists to preserve — without this, a refetch after an app restart would
      // restore only the agent's half of every thread. Live-fan the journaled
      // echo to the sender's other online devices; the sender recognises and
      // drops its own echo by originId.
      if (record.method === SESSION_SEND_TEXT_METHOD) {
        this.journalPhoneReply(machineId, device.userProfileId, record);
      }
    } catch (err) {
      const code = err instanceof GateError ? err.code : JSONRPC_SERVER_ERROR;
      const message = err instanceof Error ? err.message : String(err);
      this.answer(machineId, encodeError(record.id, code, message));
    }
  }

  /**
   * One inbound blob, read as an upload slice. The order of the refusals is the
   * order they are cheapest to be wrong about: protocol first (a version-3 link
   * never agreed to carry uploads, whatever slots exist), then the reassembler,
   * then the record itself.
   */
  private takeUploadSlice(machineId: string, deviceId: string, payload: Buffer, profileId?: string): void {
    const negotiated = this.deps.negotiatedProtocol?.(machineId) ?? 0;
    if (negotiated < BLOB_UPLOAD_MIN_PROTOCOL) {
      logger.warn(`[MobileChat] Dropped an upload slice from ${deviceId}: the link negotiated ${negotiated}`);
      return;
    }
    const uploadService = this.deps.uploadsForDevice
      ? (profileId ? this.deps.uploadsForDevice(deviceId) : undefined)
      : this.deps.uploads;
    if (!uploadService) {
      logger.warn(`[MobileChat] Dropped an upload slice from ${deviceId}: no upload service is wired`);
      return;
    }
    const blob = decodeBlobResult(payload);
    if (!blob) {
      logger.warn(`[MobileChat] Dropped an unreadable upload slice from ${deviceId}`);
      return;
    }
    const outcome = uploadService.acceptSlice(deviceId, blob);
    if (!outcome.ok) {
      logger.warn(`[MobileChat] Refused an upload slice from ${deviceId}: ${outcome.reason}`);
      return;
    }
    logger.info(
      `[MobileChat] Upload ${blob.id.slice(0, 8)}… at ${outcome.received}/${outcome.total}` +
        `${outcome.complete ? ' (complete)' : ''}`,
    );
  }

  /**
   * A phone message moves the conversation off the desktop before gate
   * dispatch so the first prompt's hooks see away-mode rules. Only written on
   * the transition; a session already remote is left alone.
   */
  private markChannelAffinity(record: MobileCallRecord, profileId?: string): void {
    const params = record.params && typeof record.params === 'object' && !Array.isArray(record.params)
      ? record.params as Record<string, unknown>
      : {};
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    if (!sessionId || !profileId || this.profileForSession(sessionId) !== profileId) return;
    const session = this.deps.sessions.getSession(sessionId);
    if (!session || session.interactionChannel === 'remote') return;
    this.deps.sessions.updateSession(sessionId, { interactionChannel: 'remote' });
  }

  /**
   * Echo one accepted phone reply into the journal and push that sequenced
   * entry to every other enabled online device in the sender's profile. The id
   * is the phone's OWN call id prefixed with its machineId — stable enough for
   * the sender to drop a replayed echo, and namespaced so two phones that number
   * their calls alike can never drop each other's.
   * Anything malformed (no session, no text) is skipped rather than journaled
   * as a half-record; the reply itself has already been delivered or denied by
   * the gate either way.
   */
  private journalPhoneReply(machineId: string, profileId: string | undefined, record: MobileCallRecord): void {
    const params = record.params && typeof record.params === 'object' && !Array.isArray(record.params)
      ? record.params as Record<string, unknown>
      : {};
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    const text = typeof params.text === 'string' ? params.text : undefined;
    if (sessionId === undefined || text === undefined) return;
    const session = this.deps.sessions.getSession(sessionId);
    if (!session) return;

    const entry = this.deps.journal.append({
      sessionId: session.id,
      sessionName: session.name,
      text,
      at: this.now(),
      originId: `${machineId}:${record.id}`,
    });

    const payload = encodeLiveChat(entry.record, entry.seq);
    for (const targetMachineId of this.linkedMachines(profileId, machineId)) {
      this.send(targetMachineId, payload);
    }
  }

  /**
   * Owe `machineId` one notice for the next move past the seq it was just
   * given. A reply without a seq is the plain-array form an older phone asks
   * for; that phone polls, and is owed nothing.
   *
   * The seq matters: the list may have moved between the reply being built and
   * this line, and a phone armed without it would wait for a change that
   * already happened.
   */
  private armSessionNotice(machineId: string, result: unknown): void {
    const device = this.deps.deviceStore.getByMachineId(machineId);
    const profileId = device?.userProfileId;
    const feed = profileId ? this.feedForProfile(profileId) : undefined;
    const heldSeq = result && typeof result === 'object' ? (result as { seq?: unknown }).seq : undefined;
    if (!profileId || !feed || typeof heldSeq !== 'number') return;
    this.sessionNoticeOwed.set(machineId, { profileId, seq: heldSeq });
    if (feed.seq > heldSeq) this.scheduleSessionNotice(machineId);
  }

  /** Send the owed notice now, or once the gap since the last one has passed. */
  private scheduleSessionNotice(machineId: string): void {
    if (this.sessionNoticeTimers.has(machineId)) return;
    const wait = (this.sessionNoticeSentAt.get(machineId) ?? -Infinity) + SESSION_NOTICE_MIN_GAP_MS - this.now();
    this.sessionNoticeTimers.set(machineId, setTimeout(() => {
      this.sessionNoticeTimers.delete(machineId);
      this.sendSessionNotice(machineId);
    }, Math.max(0, wait)));
  }

  /**
   * ONE notice, then silence until the phone fetches again. A phone in a pocket
   * therefore costs one small record however busy the desktop gets.
   *
   * A phone that has since gone offline or been disabled is simply no longer
   * owed: it refetches when it next links up, which re-arms it. Nothing is
   * retried for the same reason.
   */
  private sendSessionNotice(machineId: string): void {
    const owed = this.sessionNoticeOwed.get(machineId);
    const feed = owed ? this.feedForProfile(owed.profileId) : undefined;
    if (!owed || !feed || feed.seq <= owed.seq) return;
    this.sessionNoticeOwed.delete(machineId);
    if (!this.linkedMachines(owed.profileId).includes(machineId)) return;
    this.sessionNoticeSentAt.set(machineId, this.now());
    if (!this.send(machineId, encodeChanges(SESSIONS_CHANGE_KIND, feed.seq))) {
      logger.warn(`[MobileChat] Could not tell ${machineId} the session list moved; the link is gone`);
    }
  }

  private feedForProfile(profileId: string): MobileSessionFeed | undefined {
    if (this.deps.sessionFeedForProfile) return this.deps.sessionFeedForProfile(profileId);
    return this.deps.isAdminProfile?.(profileId) ? this.deps.sessionFeed : undefined;
  }

  /**
   * Phones whose latest call carried `compress: true`. Every record Helm sends
   * such a phone — answers AND pushed chat/replay — goes through
   * `encodeCompressed`, which leaves small records alone. Blobs are exempt:
   * file bytes are usually compressed already.
   */
  private readonly gzipLinks = new Set<string>();

  /**
   * A dropped link forgets the flag: the app that reconnects may be a
   * different build (an update or a downgrade), so it gets plain JSON until
   * its own first request says otherwise.
   */
  private readonly onOffline = (machineId: string): void => {
    this.gzipLinks.delete(machineId);
  };

  /** The ONE way a record leaves this bridge. */
  private send(machineId: string, payload: Buffer): boolean {
    const wire = this.gzipLinks.has(machineId) && !isBlobPayload(payload) ? encodeCompressed(payload) : payload;
    return this.deps.links.send(machineId, wire);
  }

  private answer(machineId: string, payload: Buffer): void {
    logger.info(`[MobileChat] Sending reply to ${machineId} bytes=${payload.length}`);
    if (this.send(machineId, payload)) return;
    logger.warn(`[MobileChat] Could not deliver a reply to ${machineId}; the link is gone`);
  }

  /**
   * Stream everything the phone's cursor says it is missing, oldest first.
   *
   * Oldest first because the cursor is the ONLY progress marker: a phone that
   * gets 5..9 and dies at 7 reports 6 next time, which is correct only if the
   * order was never scrambled. A send that fails stops the stream — the phone
   * re-reports its cursor on the next link up and takes the remainder then;
   * that re-request IS the retry story, so none is attempted here. Repeats a
   * live send may already have delivered (messages fanned out between the
   * cursor's read and this stream) are the phone's to dedupe by seq.
   */
  private replayAfter(machineId: string, cursor: number): void {
    const device = this.deps.deviceStore.getByMachineId(machineId);
    const profileId = device?.userProfileId;
    if (!profileId) return;
    const entries = this.deps.journal.since(cursor)
      .filter(entry => this.profileForSession(entry.record.sessionId) === profileId);
    if (entries.length === 0) return;
    logger.info(`[MobileChat] Replaying ${entries.length} journaled message(s) after seq ${cursor} to ${machineId}`);
    for (const entry of entries) {
      // A stop on failure is the contract: the phone will ask again from where
      // it got to. Its cursor cannot have passed what it never received.
      // `replay` rides along: everything here is old news by construction, and
      // the phone must not buzz for a backlog it asked to be given.
      if (!this.send(machineId, encodeChat({ ...entry.record, seq: entry.seq, replay: true }))) {
        logger.warn(`[MobileChat] Replay to ${machineId} stopped at seq ${entry.seq}; the link refused a send`);
        return;
      }
    }
  }
}

/**
 * A journaled message as it goes out live. An `originId` marks the user's own
 * words, which must not notify on the user's phone. `replay` is the one flag
 * every phone build that knows it files silently, so phones already installed
 * stay quiet without an update.
 */
function encodeLiveChat(record: ChatRecordInput, seq: number): Buffer {
  return encodeChat({ ...record, seq, ...(record.originId !== undefined ? { replay: true } : {}) });
}

/** Attach report text to the same gated phone message; journalPhoneReply keeps its raw user words. */
function paramsForDispatch(record: MobileCallRecord): unknown {
  if (record.method !== SESSION_SEND_TEXT_METHOD || !record.interruption) return record.params;
  if (!record.params || typeof record.params !== 'object' || Array.isArray(record.params)) return record.params;
  const params = record.params as Record<string, unknown>;
  if (typeof params.text !== 'string') return record.params;
  return {
    ...params,
    text: renderCallInterruption(record.interruption, params.text),
  };
}

/**
 * The seq a cursor call reports. Params cross as JSON, but the phone's own
 * encoder types param values, so both a number and its string form are legal —
 * a cursor that cannot be read is ZERO (fetch everything), never an error:
 * missing history is the failure this exists to prevent.
 */
function cursorIn(params: unknown): number {
  const value = params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>).seq
    : undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.max(0, Math.floor(Number(value)));
  }
  return 0;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

/** The `__chat_delete__` params, validated; null when there is nothing usable. */
function chatDeleteIn(params: unknown): { sessionId: string; items: ChatDeleteItem[] } | null {
  if (!params || typeof params !== 'object') return null;
  const { sessionId, items } = params as { sessionId?: unknown; items?: unknown };
  if (typeof sessionId !== 'string' || !Array.isArray(items)) return null;
  const valid = items.flatMap((item): ChatDeleteItem[] => {
    if (!item || typeof item !== 'object') return [];
    const { seq, originId } = item as { seq?: unknown; originId?: unknown };
    if (typeof seq === 'number' && Number.isInteger(seq)) return [{ seq }];
    if (typeof originId === 'string' && originId) return [{ originId }];
    return [];
  });
  return valid.length ? { sessionId, items: valid } : null;
}
