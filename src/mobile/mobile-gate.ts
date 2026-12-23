/**
 * MobileGate — the security boundary for a paired phone's MCP calls.
 *
 * An authenticated phone is a remote-code-execution surface reachable from a
 * pocket, so it gets the same treatment the fleet gives a peer: deny by default,
 * no impersonation, rate limited. For every inbound call it, IN ORDER:
 *   1. rejects explicitly disabled devices,
 *   2. answers (never dispatches) the reserved meta-methods — permitted tools,
 *      chat cursor, and the user's own restart,
 *   3. rejects hard-denied (but for PHONE_USER_TOOLS) and structurally unreachable tools — even under a
 *      wildcard `*` allow-list,
 *   4. rejects ownership-gated tools on sessions the device did not create,
 *   5. rejects tools outside the device's allow-list,
 *   6. rejects calls exceeding the per-device rate limit,
 *   7. otherwise dispatches through the EXISTING MCP dispatcher UNCHANGED, under
 *      a synthetic `mobile:<deviceId>` identity (never a real local session).
 *
 * The boundary lives in FRONT of `callMcpTool`, never inside it: the dispatcher
 * signature is untouched, and dispatch is injected so this class is testable
 * without the MCP stack.
 *
 * Deny messages are UNIFORM and non-leaky — a hard-deny, an allow-list deny, an
 * unknown device and an unknown tool are indistinguishable, so a phone (or
 * whoever holds a stolen one) cannot probe which tools exist.
 *
 * DELIBERATE REUSE, not a second model: the hard-deny set and the token-bucket
 * limiter are the fleet's own (see docs/fleet.md). One gate pattern for the
 * project; only the identity prefix and the registry differ.
 */

import { logger } from '../utils/logger.js';
import type { AuthContext } from '../mcp/tools/types.js';
import type { AdminGuard } from '../electron/ipc/admin-guard.js';
import { getMainProcessAdminGuard } from '../electron/ipc/admin-guard.js';
import { MCP_TOOLS } from '../mcp/tools/definitions.js';
import { HARD_DENY_TOOLS } from '../mcp/peer/inbound-call-gate.js';
import { PeerRateLimiter } from '../mcp/peer/rate-limiter.js';
import { mobileAuthContext } from './mobile-identity.js';
import type { PlanChat } from '../session/plan-chat/plan-chat.js';
import type { MobileDeviceStore } from './mobile-device-store.js';
import type { PcStats } from '../types/pc-stats.js';

export { HARD_DENY_TOOLS };

/**
 * A reserved, non-dispatchable meta-method the phone uses to learn which tools
 * this hub will actually let it invoke — the mechanism behind the ratified
 * "grey out forbidden actions" rule in the app. Answered IN-GATE by intersecting
 * the tool catalogue with the device's allow-list minus the hard-deny set, so a
 * phone learns exactly what it may call and nothing about what it may not.
 * Sentinel underscores keep it from ever colliding with a real tool name.
 */
export const RESERVED_MOBILE_TOOLS_METHOD = '__mobile_tools__';

/**
 * A second reserved, non-dispatchable meta-method: the phone reporting the seq
 * of the last chat message it has, so the hub can replay the journal gap. It
 * carries no tool name and dispatches nothing, but it is answered IN-GATE all
 * the same — a disabled device must not be able to pull the journal by simply
 * asking, and this is what keeps that rule true by construction. Sentinel
 * underscores keep it clear of every real tool name.
 */
export const RESERVED_CHAT_CURSOR_METHOD = '__chat_cursor__';

/**
 * A third reserved meta-method: the user restarting Helm from their phone.
 *
 * WHY NOT `helm_restart`: that tool stays hard-denied. It is gated on a handover
 * artifact owned by the CALLING AI session — a phone proxy owns none and cannot
 * satisfy it honestly — and the same set keeps fleet peers out. A paired phone
 * is the user's own hand, like the local `/restart` command, so it gets the user's
 * restart (`restartHelm(resume)`), not the AI's. Still gated by the device's
 * allow-list under the `helm_restart` name, so a narrowed phone loses it.
 */
/**
 * The phone saying what it is called (`{ name }`), sent on every link up. Fills
 * the machineId fallback a LAN pairing leaves as the device name; see
 * MobileDeviceStore.adoptReportedName. Answered in-gate, never dispatched.
 */
export const RESERVED_DEVICE_INFO_METHOD = '__device_info__';

export const RESERVED_RESTART_HELM_METHOD = '__restart_helm__';

/**
 * The phone answered a session's ring (`{ sessionId }`). Only ends that
 * session's retry chain (src/session/ring-retry.ts), so any device the registry
 * trusts may say it — the ring itself went to every linked phone.
 */
export const RESERVED_RING_ANSWERED_METHOD = '__ring_answered__';

/**
 * The user deleted chat bubbles on their phone. Like the cursor, the gate only
 * decides WHETHER a trusted device may; the bridge does the deleting (journal,
 * tombstones to every surface, and an API tool's history) once this says yes.
 */
export const RESERVED_CHAT_DELETE_METHOD = '__chat_delete__';

/**
 * The phone's Time tab reads the user's own timesheet. Phone-only on purpose:
 * no AI tool exposes time tracking (docs/time-tracking.md). Read-only, so any
 * device the registry trusts may ask; answered in-gate, never dispatched.
 */
export const RESERVED_TIMESHEET_METHOD = '__timesheet__';

/**
 * The user's notice to every root session (docs/broadcast.md): who would get it, and the send
 * (`{ requestId, text }`). Phone-only for the same reason as the timesheet: no AI tool may
 * broadcast. Granted with session_send_text, and always for the device's own profile.
 */
export const RESERVED_BROADCAST_PREVIEW_METHOD = '__broadcast_preview__';
export const RESERVED_BROADCAST_SEND_METHOD = '__broadcast_send__';

/**
 * The user's conversation with a plan (docs/plan-chat.md). Reserved for the same reason as the
 * broadcast: no AI tool may write as the user. Each takes the grant of the tool it resembles, and
 * always answers for the device's own profile.
 */
export const RESERVED_PLAN_CHAT_READ_METHOD = '__plan_chat_read__';
export const RESERVED_PLAN_NOTEBOOK_METHOD = '__plan_notebook__';
export const RESERVED_PLAN_CHAT_SEND_METHOD = '__plan_chat_send__';

const PLAN_CHAT_METHODS: ReadonlyMap<string, { grant: string; call: keyof MobilePlanChat }> = new Map([
  [RESERVED_PLAN_CHAT_READ_METHOD, { grant: 'plan_get', call: 'read' }],
  [RESERVED_PLAN_NOTEBOOK_METHOD, { grant: 'plan_get', call: 'notebook' }],
  [RESERVED_PLAN_CHAT_SEND_METHOD, { grant: 'session_send_text', call: 'sendFromUser' }],
]);

/** The slice of PlanChat a phone reaches. */
export type MobilePlanChat = Pick<PlanChat, 'read' | 'notebook' | 'sendFromUser'>;

/**
 * How busy the PC is (docs/pc-stats.md). Read-only, so any device the registry trusts may ask.
 * Listed in the `__mobile_tools__` answer, which is how the app tells an older desktop.
 */
export const RESERVED_PC_STATS_METHOD = '__pc_stats__';

/** The allow-list name a phone's restart is granted under. */
const RESTART_GRANT = 'helm_restart';

/**
 * Tool-name prefixes that are STRUCTURALLY UNREACHABLE from a phone.
 *
 * These families resolve their subject from `authContext.sessionId` alone — they
 * take no session argument at all (see every `requireCallerSession` call site in
 * `mcp/tools/dispatcher.ts`). A phone's identity is the synthetic
 * `mobile:<deviceId>` proxy, which deliberately owns no artifacts or memories,
 * so these can only ever address the proxy's OWN empty data.
 *
 * That makes them worse than denied. `artifact_list` from a phone does not fail —
 * it SUCCEEDS with an empty array, and a user who can see three artifacts on the
 * desktop concludes the phone lost them. A denial is legible; a silent empty
 * success is not.
 *
 * So the permitted surface means "this will do something", not merely "this will
 * not be refused": they are filtered out of the discovery answer AND denied on
 * dispatch, exactly like a hard-deny. This is NOT a change to the ownership
 * boundary — `requireCallerSession` is untouched. Cross-session artifact access
 * belongs to the explicit `session_artifact_*` family, which is allow-list gated.
 */
export const MOBILE_UNREACHABLE_TOOL_PREFIXES: readonly string[] = [
  'artifact_',
  'memory_',
];

/** Whether `tool` is structurally unreachable for a phone. */
export function isMobileUnreachableTool(tool: string): boolean {
  return MOBILE_UNREACHABLE_TOOL_PREFIXES.some(prefix => tool.startsWith(prefix));
}

/**
 * Hard-denied tools a phone may still call, because they are the USER's own switch and a
 * paired phone is the user's hand. Fleet peers stay refused (the shared set is untouched), and so
 * does every session inside a factory (HelmControlService.requireNoFactoryRole). The device's
 * allow-list has to hold the exact name or `*`: a glob such as `factory_*` was written when the
 * tool was out of reach, so it is not read as consent to it.
 */
export const PHONE_USER_TOOLS: ReadonlySet<string> = new Set<string>(['factory_set_paused']);

/** Whether no allow-list, not even `*`, can give a phone this tool. */
export function isPhoneDeniedTool(tool: string): boolean {
  return (HARD_DENY_TOOLS.has(tool) && !PHONE_USER_TOOLS.has(tool)) || isMobileUnreachableTool(tool);
}

/** Uniform, non-leaky deny message shared by EVERY deny reason. */
export const MOBILE_DENY_MESSAGE = 'Tool not permitted';
const RATE_LIMIT_MESSAGE = 'Rate limit exceeded';
const JSONRPC_SERVER_ERROR = -32000;

/**
 * Per-device bucket: ~120 calls/min with a burst of 120. Sized for the worst
 * phone still in the field: one that predates the session change feed polls
 * session_list every 2s while visible (30/min), and a current one refetches a
 * delta at most once a second while the list is moving (60/min). Either way
 * 120 leaves room for the user acting on top. Still roomier than the fleet's
 * 30 because a phone UI is interactive.
 */
export const DEFAULT_MOBILE_RATE_CAPACITY = 120;
export const DEFAULT_MOBILE_RATE_REFILL_PER_MS = 120 / 60000;

export function createDefaultMobileRateLimiter(now: () => number = Date.now): PeerRateLimiter {
  return new PeerRateLimiter({
    capacity: DEFAULT_MOBILE_RATE_CAPACITY,
    refillPerMs: DEFAULT_MOBILE_RATE_REFILL_PER_MS,
    now,
  });
}

/**
 * Argument keys a phone must NEVER be able to set RAW — they would override the
 * caller's identity and let it act as a real local session, bypassing the
 * synthetic proxy identity entirely. Unlike the fleet, which WRAPS
 * `senderSessionId` as a routable `fleet:<peerId>:<id>` address, a phone has no
 * sessions of its own to route a reply to, so these are simply STRIPPED.
 */
const CALLER_IDENTITY_OVERRIDE_KEYS: readonly string[] = ['senderSessionId'];

/**
 * Shallow copy of `params` with every caller-identity-override key removed, so a
 * phone cannot smuggle a real local session id past the proxy identity.
 * Non-object params pass through unchanged.
 */
export function stripCallerIdentityOverrides(params: unknown): unknown {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
  const copy = { ...(params as Record<string, unknown>) };
  for (const key of CALLER_IDENTITY_OVERRIDE_KEYS) delete copy[key];
  return copy;
}

/** JSON-RPC error shape the mobile transport can serialize as {error:{code,message}}. */
export class GateError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = 'GateError';
  }
}

/**
 * Tools a device may invoke only on sessions IT created.
 *
 * DELIBERATELY EMPTY. `session_close` was here, mirroring the peer rule, and the
 * user removed it: a SAS-paired phone is their own device, and closing a session
 * from the kitchen is the point of the app, not an attack on it. The alternative
 * was worse than permissive — ownership is invisible to `__mobile_tools__`, so
 * the control sheet would have offered a Close row that looked permitted and was
 * refused every single time, which is the "fails looking like success" trap this
 * surface was audited to remove.
 *
 * The MECHANISM is kept, not deleted: the next tool that needs "only what you
 * created" (a phone-initiated destructive batch, say) adds a name here and gets
 * the check and the uniform denial for free. An empty set is one line;
 * re-deriving the check later is not.
 */
const OWNERSHIP_GATED_TOOLS: ReadonlySet<string> = new Set<string>();

/** Minimal session view the ownership check needs. */
export interface MobileSessionLookup {
  getSession(sessionId: string): { createdByMobileDeviceId?: string } | null;
  findByName(name: string): { createdByMobileDeviceId?: string } | undefined;
}

/**
 * Whether `deviceId` created the session targeted by a call. Every negative
 * outcome — no lookup wired, no reference, session missing, session owned by
 * someone else — collapses to `false` so the gate denies uniformly and reveals
 * nothing about which sessions exist.
 */
function ownsTargetSession(
  params: unknown,
  deviceId: string,
  lookup: MobileSessionLookup | undefined,
): boolean {
  if (!lookup) return false;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;

  const args = params as Record<string, unknown>;
  const ref = typeof args.sessionId === 'string' ? args.sessionId
    : typeof args.name === 'string' ? args.name
    : undefined;
  if (!ref) return false;

  // By id first, then by name — mirrors HelmSessionService.findSession.
  const session = lookup.getSession(ref) ?? lookup.findByName(ref);
  return session?.createdByMobileDeviceId === deviceId;
}

export interface MobileGateDeps {
  /** The paired-phone registry. Owns the allow-list and the enabled flag. */
  deviceStore: Pick<MobileDeviceStore, 'isToolAllowed' | 'get' | 'adoptReportedName'>;
  adminGuard?: AdminGuard;
  /** Confirms the paired device still points at a configured runtime. */
  profileExists?: (userProfileId: string) => boolean;
  /**
   * The dispatch closure. Real wiring passes a closure over the existing
   * callMcpTool seam; injecting it keeps the dispatcher signature untouched and
   * the gate unit-testable with a fake.
   */
  dispatch: (method: string, params: unknown, ctx: AuthContext) => Promise<unknown>;
  rateLimiter: PeerRateLimiter;
  /**
   * Optional session lookup for ownership-gated tools. Absent means those tools
   * are denied outright — the safe default.
   */
  sessionLookup?: MobileSessionLookup;
  /** Profile-aware lookup for ownership-gated session operations. */
  sessionLookupForProfile?: (userProfileId: string) => MobileSessionLookup | undefined;
  /**
   * The user's restart (HelmControlService.restartHelm). Absent means the
   * restart meta-method is denied — the safe default.
   */
  restartHelm?: (resume: boolean, userProfileId: string) => unknown;
  /** A linked phone picked up a session's ring; undefined = an older phone that names none. */
  ringAnswered?: (sessionId?: string, deviceId?: string) => void;
  /** The phone's Time tab. Absent means the method is denied — the safe default. */
  timesheet?: (params: unknown, userProfileId?: string) => unknown;
  /** The PC's stats. Absent means the method is neither listed nor answered. */
  pcStats?: () => PcStats;
  /** The user's broadcast. Absent means both methods are denied, the safe default. */
  broadcast?: {
    preview: (userProfileId: string) => Promise<unknown>;
    send: (params: unknown, userProfileId: string) => Promise<unknown>;
  };
  /** The plan conversations of one profile. Absent means all three methods are denied, the safe default. */
  planChat?: (userProfileId: string) => MobilePlanChat;
}

export const RESERVED_WALKTHROUGH_METHOD = '__walkthrough_command__';

export class MobileGate {
  private readonly deviceStore: MobileGateDeps['deviceStore'];
  private readonly dispatch: MobileGateDeps['dispatch'];
  private readonly rateLimiter: PeerRateLimiter;
  private readonly sessionLookup: MobileSessionLookup | undefined;
  private readonly sessionLookupForProfile: MobileGateDeps['sessionLookupForProfile'];
  private readonly restartHelm: MobileGateDeps['restartHelm'];
  private readonly ringAnswered: MobileGateDeps['ringAnswered'];
  private readonly timesheet: MobileGateDeps['timesheet'];
  private readonly broadcast: MobileGateDeps['broadcast'];
  private readonly planChat: MobileGateDeps['planChat'];
  private readonly pcStats: MobileGateDeps['pcStats'];
  private readonly profileExists: MobileGateDeps['profileExists'];
  private readonly adminGuard: MobileGateDeps['adminGuard'];

  constructor(deps: MobileGateDeps) {
    this.deviceStore = deps.deviceStore;
    this.dispatch = deps.dispatch;
    this.rateLimiter = deps.rateLimiter;
    this.sessionLookup = deps.sessionLookup;
    this.sessionLookupForProfile = deps.sessionLookupForProfile;
    this.restartHelm = deps.restartHelm;
    this.ringAnswered = deps.ringAnswered;
    this.timesheet = deps.timesheet;
    this.broadcast = deps.broadcast;
    this.planChat = deps.planChat;
    this.pcStats = deps.pcStats;
    this.profileExists = deps.profileExists;
    this.adminGuard = deps.adminGuard;
  }

  /** Gate + dispatch one inbound phone call. */
  async handle(deviceId: string, method: string, params: unknown): Promise<unknown> {
    // 1. Disabled device — off in BOTH directions: it cannot invoke tools NOR
    // enumerate the permitted surface. Same uniform message as any other deny so
    // "Off" cannot be told apart from "not permitted". An UNKNOWN device is not
    // handled here; it falls through to the allow-list, which denies by default.
    const device = this.deviceStore.get(deviceId);
    if (!device || device.enabled === false || !device.userProfileId
      || (this.profileExists && !this.profileExists(device.userProfileId))) {
      return this.denied(deviceId, method);
    }

    // 2. Permitted-tool discovery. Answered in-gate, never dispatched, but still
    // rate-limited so it cannot be probed for free.
    if (method === RESERVED_MOBILE_TOOLS_METHOD) {
      this.consumeOrThrow(deviceId, method);
      const tools: Array<Pick<(typeof MCP_TOOLS)[number], 'name' | 'title' | 'description' | 'inputSchema'>> = MCP_TOOLS
        .filter(t => !isPhoneDeniedTool(t.name)
          && this.isToolAllowed(deviceId, t.name))
        .map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema }));
      if (this.pcStats) {
        tools.push({
          name: RESERVED_PC_STATS_METHOD,
          title: 'PC Stats',
          description: 'CPU, RAM and local disks of the PC.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        });
      }
      this.logOutcome(deviceId, method, 'ok');
      return { tools };
    }

    // A control can deliver text. License the action before the bridge resolves its target.
    if (method === RESERVED_WALKTHROUGH_METHOD) {
      if (!this.isToolAllowed(deviceId, 'session_send_text')) return this.denied(deviceId, method);
      this.consumeOrThrow(deviceId, method);
      this.logOutcome(deviceId, method, 'ok');
      return { ok: true };
    }

    // 2b. The chat catch-up cursor. The body of the answer means nothing — the
    // replay itself is the bridge's job, over the link the call arrived on — but
    // the CHECK is everything: a disabled or unrecognised device gets the same
    // denial here as any tool would, so the journal is reachable only by a
    // device the registry currently trusts.
    if (method === RESERVED_CHAT_CURSOR_METHOD) {
      this.consumeOrThrow(deviceId, method);
      this.logOutcome(deviceId, method, 'ok');
      return { ok: true };
    }

    // 2b''''. The phone's own name. A malformed report is ignored, not refused.
    if (method === RESERVED_DEVICE_INFO_METHOD) {
      this.consumeOrThrow(deviceId, method);
      const name = (params as { name?: unknown } | null)?.name;
      if (typeof name === 'string') this.deviceStore.adoptReportedName(deviceId, name);
      this.logOutcome(deviceId, method, 'ok');
      return { ok: true };
    }

    // 2b''. Chat deletion: licensed here, performed by the bridge.
    if (method === RESERVED_CHAT_DELETE_METHOD) {
      this.consumeOrThrow(deviceId, method);
      this.logOutcome(deviceId, method, 'ok');
      return { ok: true };
    }

    // 2b'. The ring was answered: stop the retry chain.
    if (method === RESERVED_RING_ANSWERED_METHOD) {
      this.consumeOrThrow(deviceId, method);
      const sessionId = (params as { sessionId?: unknown } | null)?.sessionId;
      this.ringAnswered?.(typeof sessionId === 'string' ? sessionId : undefined, deviceId);
      this.logOutcome(deviceId, method, 'ok');
      return { ok: true };
    }

    // 2b'''. The Time tab: the user's own timesheet, read-only.
    if (method === RESERVED_TIMESHEET_METHOD) {
      if (!this.timesheet) return this.denied(deviceId, method);
      this.consumeOrThrow(deviceId, method);
      try {
        const result = this.timesheet(params, device.userProfileId);
        this.logOutcome(deviceId, method, 'ok');
        return result;
      } catch (err) {
        this.logOutcome(deviceId, method, 'error', (err as { constructor?: { name?: string } })?.constructor?.name ?? 'Error');
        throw new GateError(JSONRPC_SERVER_ERROR, err instanceof Error ? err.message : String(err));
      }
    }

    if (method === RESERVED_PC_STATS_METHOD) {
      if (!this.pcStats) return this.denied(deviceId, method);
      this.consumeOrThrow(deviceId, method);
      this.logOutcome(deviceId, method, 'ok');
      return this.pcStats();
    }

    // 2b'''''. The user's broadcast. It delivers text, so it needs that grant.
    if (method === RESERVED_BROADCAST_PREVIEW_METHOD || method === RESERVED_BROADCAST_SEND_METHOD) {
      if (!this.broadcast || !this.isToolAllowed(deviceId, 'session_send_text')) return this.denied(deviceId, method);
      this.consumeOrThrow(deviceId, method);
      try {
        const result = method === RESERVED_BROADCAST_PREVIEW_METHOD
          ? await this.broadcast.preview(device.userProfileId)
          : await this.broadcast.send(params, device.userProfileId);
        this.logOutcome(deviceId, method, 'ok');
        return result;
      } catch (err) {
        this.logOutcome(deviceId, method, 'error', (err as { constructor?: { name?: string } })?.constructor?.name ?? 'Error');
        throw new GateError(JSONRPC_SERVER_ERROR, err instanceof Error ? err.message : String(err));
      }
    }

    // 2b''''''. The user's conversation with a plan.
    const planCall = PLAN_CHAT_METHODS.get(method);
    if (planCall) {
      if (!this.planChat || !this.isToolAllowed(deviceId, planCall.grant)) return this.denied(deviceId, method);
      this.consumeOrThrow(deviceId, method);
      try {
        const result = this.planChat(device.userProfileId)[planCall.call](params);
        this.logOutcome(deviceId, method, 'ok');
        return result;
      } catch (err) {
        this.logOutcome(deviceId, method, 'error', (err as { constructor?: { name?: string } })?.constructor?.name ?? 'Error');
        throw new GateError(JSONRPC_SERVER_ERROR, err instanceof Error ? err.message : String(err));
      }
    }

    // 2c. The user's restart. Keeping sessions is the default: the destructive
    // choice must be an explicit `resume: false`, never inferred from junk.
    if (method === RESERVED_RESTART_HELM_METHOD) {
      try {
        (this.adminGuard ?? getMainProcessAdminGuard()).requireAdmin(device.userProfileId);
      } catch (err) {
        throw new GateError(JSONRPC_SERVER_ERROR, err instanceof Error ? err.message : String(err));
      }
      if (!this.restartHelm || !this.deviceStore.isToolAllowed(deviceId, RESTART_GRANT)) {
        return this.denied(deviceId, method);
      }
      this.consumeOrThrow(deviceId, method);
      const resume = (params as { resume?: unknown } | null)?.resume !== false;
      try {
        const result = this.restartHelm(resume, device.userProfileId);
        this.logOutcome(deviceId, method, 'ok');
        return result;
      } catch (err) {
        this.logOutcome(deviceId, method, 'error');
        throw new GateError(JSONRPC_SERVER_ERROR, err instanceof Error ? err.message : String(err));
      }
    }

    // 3. Hard-deny, and the structurally unreachable families with it: a tool
    // that can only return the proxy's own empty data must refuse legibly rather
    // than succeed emptily.
    if (isPhoneDeniedTool(method)) {
      return this.denied(deviceId, method);
    }

    // 4. Ownership gate — a phone may only act on sessions it created itself.
    const sessionLookup = this.sessionLookupForProfile
      ? this.sessionLookupForProfile(device.userProfileId)
      : this.sessionLookup;
    if (OWNERSHIP_GATED_TOOLS.has(method) && !ownsTargetSession(params, deviceId, sessionLookup)) {
      return this.denied(deviceId, method);
    }

    // 5. Per-device allow-list. Already deny-by-default for unknown, disabled and
    // empty-allow devices (MobileDeviceStore.isToolAllowed).
    if (!this.isToolAllowed(deviceId, method)) {
      return this.denied(deviceId, method);
    }

    // 6. Rate limit.
    this.consumeOrThrow(deviceId, method);

    // 7. Dispatch under the synthetic proxy identity, with caller-identity
    // overrides stripped FIRST so the phone can never act as a real session.
    const safeParams = stripCallerIdentityOverrides(params);
    try {
      const result = await this.dispatch(method, safeParams, mobileAuthContext(deviceId));
      this.logOutcome(deviceId, method, 'ok');
      return result;
    } catch (err) {
      // The wire response may carry the full message, but the log line must be
      // value-free: several dispatcher errors embed argument VALUES in their
      // message (e.g. `Session not found: <id>`). Log the TYPE only.
      const message = err instanceof Error ? err.message : String(err);
      const errorType = (err as { constructor?: { name?: string } })?.constructor?.name ?? 'Error';
      this.logOutcome(deviceId, method, 'error', errorType);
      throw new GateError(JSONRPC_SERVER_ERROR, message);
    }
  }

  /** Upload cancellation inherits the share-open grant: it can only reduce upload access. */
  private isToolAllowed(deviceId: string, method: string): boolean {
    if (PHONE_USER_TOOLS.has(method)) {
      return this.deviceStore.get(deviceId)?.allow.some(entry => entry === '*' || entry === method) === true;
    }
    return this.deviceStore.isToolAllowed(deviceId, method)
      || (method === 'session_share_file_cancel'
        && this.deviceStore.isToolAllowed(deviceId, 'session_share_file_add'));
  }

  /** Consume a rate-limit token or throw. */
  private consumeOrThrow(deviceId: string, method: string): void {
    if (this.rateLimiter.tryConsume(deviceId)) return;
    this.logOutcome(deviceId, method, 'rate-limited');
    throw new GateError(JSONRPC_SERVER_ERROR, RATE_LIMIT_MESSAGE);
  }

  /** Deny with the uniform message. Never returns. */
  private denied(deviceId: string, method: string): never {
    this.logOutcome(deviceId, method, 'denied');
    throw new GateError(JSONRPC_SERVER_ERROR, MOBILE_DENY_MESSAGE);
  }

  /** Log the gate outcome to winston — key names and error types only, never values. */
  private logOutcome(deviceId: string, method: string, outcome: string, error?: string): void {
    logger.info(`[mobile-gate] ${deviceId} ${method} → ${outcome}${error ? ` (${error})` : ''}`);
  }
}
