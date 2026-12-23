/**
 * MobileGate — the security boundary in front of every inbound phone call.
 *
 * Real gate wired to a REAL MobileDeviceStore and a REAL PeerRateLimiter; only
 * the dispatcher is an injected fake, so we can assert
 * exactly which identity and which arguments reach it without standing up the
 * whole MCP stack. Mirrors the fakes>mocks discipline of inbound-call-gate.test.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  MobileGate,
  RESERVED_MOBILE_TOOLS_METHOD,
  RESERVED_RESTART_HELM_METHOD,
  RESERVED_RING_ANSWERED_METHOD,
  RESERVED_TIMESHEET_METHOD,
  RESERVED_PC_STATS_METHOD,
  RESERVED_BROADCAST_PREVIEW_METHOD,
  RESERVED_BROADCAST_SEND_METHOD,
  RESERVED_DEVICE_INFO_METHOD,
  MOBILE_DENY_MESSAGE,
  isMobileUnreachableTool,
  PHONE_USER_TOOLS,
  isPhoneDeniedTool,
} from '../src/mobile/mobile-gate.js';
import { HARD_DENY_TOOLS } from '../src/mcp/peer/inbound-call-gate.js';
import { MobileDeviceStore } from '../src/mobile/mobile-device-store.js';
import { PeerRateLimiter } from '../src/mcp/peer/rate-limiter.js';
import { isMobileSessionId, deviceIdFromMobileSessionId } from '../src/mobile/mobile-identity.js';
import { MCP_TOOLS } from '../src/mcp/tools/definitions.js';
import { callMcpTool } from '../src/mcp/tools/dispatcher.js';
import type { AuthContext } from '../src/mcp/tools/types.js';
import type { PcStats } from '../src/types/pc-stats.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

interface Built {
  gate: MobileGate;
  store: MobileDeviceStore;
  calls: Array<{ method: string; params: unknown; ctx: AuthContext }>;
  restarts: boolean[];
  restartProfiles: string[];
  /** Local record id of the device registered from `allow`. */
  deviceId: string;
}

function build(
  allow: string[],
  opts: {
    now?: () => number;
    enabled?: boolean;
    capacity?: number;
    dispatchImpl?: (method: string, params: unknown, ctx: AuthContext) => Promise<unknown>;
    restartImpl?: (resume: boolean) => unknown;
    noRestart?: boolean;
    userProfileId?: string;
    name?: string;
    pcStats?: () => PcStats;
    profileExists?: (userProfileId: string) => boolean;
    unbound?: boolean;
    sessionLookup?: {
      getSession(id: string): { createdByMobileDeviceId?: string } | null;
      findByName(name: string): { createdByMobileDeviceId?: string } | undefined;
    };
    sessionLookupForProfile?: (profileId: string) => {
      getSession(id: string): { createdByMobileDeviceId?: string } | null;
      findByName(name: string): { createdByMobileDeviceId?: string } | undefined;
    } | undefined;
  } = {},
): Built {
  const now = opts.now ?? (() => 0);
  const calls: Built['calls'] = [];
  const restarts: boolean[] = [];
  const restartProfiles: string[] = [];
  const answeredRings: Array<string | undefined> = [];
  const store = new MobileDeviceStore(undefined, now);
  const device = store.add({
    machineId: 'phone-machine',
    name: opts.name ?? 'Pixel 8',
    pskRef: 'psk-ref',
    allow,
    ...(opts.userProfileId !== undefined ? { userProfileId: opts.userProfileId } : {}),
    ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
  });
  const gate = new MobileGate({
    adminGuard: {
      isAdmin: profileId => profileId === '1',
      requireAdmin(profileId = '1') { if (profileId !== '1') throw new Error('Admin profile required'); },
    },
    deviceStore: {
      get: id => {
        const found = store.get(id);
        return opts.unbound && found ? { ...found, userProfileId: undefined } : found;
      },
      isToolAllowed: store.isToolAllowed.bind(store),
      adoptReportedName: store.adoptReportedName.bind(store),
    },
    dispatch: async (method, params, ctx) => {
      calls.push({ method, params, ctx });
      if (opts.dispatchImpl) return opts.dispatchImpl(method, params, ctx);
      return { ok: true };
    },
    rateLimiter: new PeerRateLimiter({ capacity: opts.capacity ?? 100, refillPerMs: 100 / 60000, now }),
    ...(opts.profileExists ? { profileExists: opts.profileExists } : {}),
    ...(opts.sessionLookup ? { sessionLookup: opts.sessionLookup } : {}),
    ...(opts.sessionLookupForProfile ? { sessionLookupForProfile: opts.sessionLookupForProfile } : {}),
    ringAnswered: (sessionId?: string) => { answeredRings.push(sessionId); },
    timesheet: (params: unknown) => ({ asked: params }),
    ...(opts.pcStats ? { pcStats: opts.pcStats } : {}),
    broadcast: {
      preview: async (profileId: string) => ({ previewFor: profileId }),
      send: async (params: unknown, profileId: string) => ({ sentFor: profileId, params }),
    },
    ...(opts.noRestart ? {} : {
      restartHelm: (resume: boolean, profileId: string) => {
        restarts.push(resume);
        restartProfiles.push(profileId);
        if (profileId !== '1') throw new Error('only through profile 1');
        return opts.restartImpl ? opts.restartImpl(resume) : { sessionsClosed: 0, resume };
      },
    }),
  });
  return { gate, store, calls, restarts, restartProfiles, deviceId: device.id, answered: () => answeredRings };
}

describe('MobileGate — broadcast', () => {
  const notice = { requestId: 'request-0001', text: 'hello' };

  it('answers in-gate for the profile of the authenticated device, whatever the params claim', async () => {
    const { gate, deviceId, calls } = build(['session_send_text'], { userProfileId: '2' });
    const claimed = { ...notice, userProfileId: '1', senderSessionId: 'desktop' };
    expect(await gate.handle(deviceId, RESERVED_BROADCAST_PREVIEW_METHOD, {})).toEqual({ previewFor: '2' });
    expect(await gate.handle(deviceId, RESERVED_BROADCAST_SEND_METHOD, claimed)).toEqual({ sentFor: '2', params: claimed });
    expect(calls).toHaveLength(0);
  });

  it('refuses a disabled, unbound or unknown device and one that may not send text', async () => {
    const all = [
      build(['*'], { enabled: false }), build(['*'], { unbound: true }), build(['session_list']),
      { ...build(['*']), deviceId: 'desktop' },
    ];
    for (const { gate, deviceId } of all) {
      for (const method of [RESERVED_BROADCAST_PREVIEW_METHOD, RESERVED_BROADCAST_SEND_METHOD]) {
        await expect(gate.handle(deviceId, method, notice)).rejects.toThrow(MOBILE_DENY_MESSAGE);
      }
    }
  });
});

describe('MobileGate — default-deny', () => {
  it('denies every tool when the device has an empty allow-list', async () => {
    const { gate, deviceId, calls } = build([]);
    await expect(gate.handle(deviceId, 'session_list', {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(calls).toHaveLength(0);
  });

  it('denies an unknown device outright', async () => {
    const { gate, calls } = build(['*']);
    await expect(gate.handle('not-a-registered-device', 'session_list', {})).rejects.toThrow(
      MOBILE_DENY_MESSAGE,
    );
    expect(calls).toHaveLength(0);
  });

  it('denies a device that was revoked mid-session', async () => {
    const { gate, store, deviceId } = build(['session_list']);
    await expect(gate.handle(deviceId, 'session_list', {})).resolves.toEqual({ ok: true });
    store.remove(deviceId);
    await expect(gate.handle(deviceId, 'session_list', {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
  });

  it('denies an explicitly disabled device', async () => {
    const { gate, deviceId } = build(['*'], { enabled: false });
    await expect(gate.handle(deviceId, 'session_list', {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
  });

  it('denies an unbound or unknown-profile device before discovery or dispatch', async () => {
    const unbound = build(['*'], { unbound: true, profileExists: () => true });
    const unknown = build(['*'], { userProfileId: 'missing', profileExists: id => id === '1' || id === '2' });

    await expect(unbound.gate.handle(unbound.deviceId, RESERVED_MOBILE_TOOLS_METHOD, {}))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
    await expect(unknown.gate.handle(unknown.deviceId, 'session_list', {}))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
    await expect(unbound.gate.handle(unbound.deviceId, RESERVED_TIMESHEET_METHOD, {}))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
    await expect(unbound.gate.handle(unbound.deviceId, RESERVED_RESTART_HELM_METHOD, {}))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(unbound.calls).toHaveLength(0);
    expect(unknown.calls).toHaveLength(0);
    expect(unbound.restarts).toEqual([]);
  });
});

describe('MobileGate — allow-list matching', () => {
  it('allows only tools matching a glob and denies the rest', async () => {
    const { gate, deviceId, calls } = build(['session_*']);
    await expect(gate.handle(deviceId, 'session_list', {})).resolves.toEqual({ ok: true });
    await expect(gate.handle(deviceId, 'plan_list', { dirPath: 'x' })).rejects.toThrow(
      MOBILE_DENY_MESSAGE,
    );
    expect(calls.map(c => c.method)).toEqual(['session_list']);
  });

  it('uses the newly bound profile for each mobile request', async () => {
    const lookedUpProfiles: string[] = [];
    const { gate, store, deviceId } = build(['session_list'], {
      sessionLookupForProfile: profileId => {
        lookedUpProfiles.push(profileId);
        return { getSession: () => null, findByName: () => undefined };
      },
    });

    await gate.handle(deviceId, 'session_list', {});
    store.update(deviceId, { userProfileId: '2' });
    await gate.handle(deviceId, 'session_list', {});

    expect(lookedUpProfiles).toEqual(['1', '2']);
  });
});

describe('MobileGate — hard deny', () => {
  it('refuses hard-denied tools even under a wildcard allow-list', async () => {
    const { gate, deviceId, calls } = build(['*']);
    for (const tool of [...HARD_DENY_TOOLS].filter(isPhoneDeniedTool)) {
      await expect(gate.handle(deviceId, tool, {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
    }
    expect(calls).toHaveLength(0);
  });

  it('lets a phone make exactly one hard-denied call, the pause switch, under its own identity', async () => {
    expect([...PHONE_USER_TOOLS]).toEqual(['factory_set_paused']);
    const { gate, deviceId, calls } = build(['*']);
    await gate.handle(deviceId, 'factory_set_paused', { factoryId: 'f1', paused: true });
    expect(calls).toEqual([{
      method: 'factory_set_paused', params: { factoryId: 'f1', paused: true }, ctx: expect.objectContaining({ sessionId: `mobile:${deviceId}` }),
    }]);
  });

  it('keeps the pause switch from a phone whose list does not name it, in the call and in discovery', async () => {
    const { gate, deviceId, calls } = build(['session_*', 'factory_summary']);
    await expect(gate.handle(deviceId, 'factory_set_paused', { factoryId: 'f1', paused: true })).rejects.toThrow(MOBILE_DENY_MESSAGE);
    const { tools } = (await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as { tools: Array<{ name: string }> };
    expect(tools.map(t => t.name)).not.toContain('factory_set_paused');
    expect(calls).toHaveLength(0);
  });

  it('grants the pause switch by its own name or by "*", never through a narrower glob', async () => {
    const outcome = async (allow: string[]) => {
      const { gate, deviceId } = build(allow);
      const { tools } = (await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as { tools: Array<{ name: string }> };
      const called = await gate.handle(deviceId, 'factory_set_paused', { factoryId: 'f1', paused: true }).then(() => true, () => false);
      return { listed: tools.some(t => t.name === 'factory_set_paused'), called };
    };
    for (const narrow of ['factory_*', '*_paused']) expect(await outcome([narrow]), narrow).toEqual({ listed: false, called: false });
    for (const named of ['factory_set_paused', '*']) expect(await outcome(['factory_*', named]), named).toEqual({ listed: true, called: true });
  });

  it('refuses the structurally unreachable families rather than answering emptily', async () => {
    const { gate, deviceId, calls } = build(['*']);

    // Every one of these resolves its subject from authContext.sessionId and
    // takes no session argument, so from the mobile: proxy they address nothing
    // the user meant. Refusing is the honest answer; dispatching would return an
    // empty artifact list that reads as "your artifacts are gone".
    for (const tool of ['artifact_list', 'artifact_show', 'memory_search']) {
      expect(isMobileUnreachableTool(tool)).toBe(true);
      await expect(gate.handle(deviceId, tool, { id: 'a1' })).rejects.toThrow(MOBILE_DENY_MESSAGE);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('MobileGate — impersonation defence', () => {
  it('dispatches under a mobile: proxy identity, never a real session id', async () => {
    const { gate, deviceId, calls } = build(['session_list']);
    await gate.handle(deviceId, 'session_list', {});
    const ctx = calls[0].ctx;
    expect(isMobileSessionId(ctx.sessionId)).toBe(true);
    expect(deviceIdFromMobileSessionId(ctx.sessionId)).toBe(deviceId);
  });

  it('strips senderSessionId before dispatch so a phone cannot act as a local session', async () => {
    const { gate, deviceId, calls } = build(['session_send_text']);
    const victim = '11111111-2222-4333-8444-555555555555';
    await gate.handle(deviceId, 'session_send_text', {
      sessionId: 'target',
      senderSessionId: victim,
      text: 'hi',
    });
    const params = calls[0].params as Record<string, unknown>;
    expect(params).not.toHaveProperty('senderSessionId');
    expect(params).toMatchObject({ sessionId: 'target', text: 'hi' });
  });
});

describe('MobileGate — session ownership', () => {
  const lookup = (sessions: Record<string, { createdByMobileDeviceId?: string }>) => ({
    getSession: (id: string) => sessions[id] ?? null,
    findByName: (name: string) => sessions[name],
  });

  it('still closes under the allow-list, not around it', async () => {
    // Permissive about WHICH session, unchanged about WHETHER: a device without
    // session_close on its allow-list is refused exactly as before.
    const { gate, deviceId, calls } = build(['session_list'], {
      sessionLookup: lookup({ s1: {} }),
    });
    await expect(gate.handle(deviceId, 'session_close', { sessionId: 's1' })).rejects.toThrow(
      MOBILE_DENY_MESSAGE,
    );
    expect(calls).toHaveLength(0);
  });

  it('checks phone-created session ownership in the device profile runtime', async () => {
    const profileLookups: string[] = [];
    let targetDeviceId = '';
    const ownSession = { getSession: () => ({ createdByMobileDeviceId: targetDeviceId }), findByName: () => undefined };
    const otherSession = { getSession: () => ({ createdByMobileDeviceId: 'device-one' }), findByName: () => undefined };
    const { gate, deviceId, calls } = build(['session_close'], {
      userProfileId: '2',
      profileExists: id => id === '1' || id === '2',
      sessionLookupForProfile: id => {
        profileLookups.push(id);
        return id === '2' ? ownSession : otherSession;
      },
    });
    targetDeviceId = deviceId;

    await expect(gate.handle(deviceId, 'session_close', { sessionId: 'session-two' })).resolves.toEqual({ ok: true });
    expect(profileLookups).toContain('2');
    expect(calls).toHaveLength(1);
  });

});

describe('MobileGate — rate limiting', () => {
  it('blocks past the bucket and lets calls through again after a refill', async () => {
    let clock = 0;
    const { gate, deviceId } = build(['session_list'], { capacity: 2, now: () => clock });
    await expect(gate.handle(deviceId, 'session_list', {})).resolves.toBeTruthy();
    await expect(gate.handle(deviceId, 'session_list', {})).resolves.toBeTruthy();
    await expect(gate.handle(deviceId, 'session_list', {})).rejects.toThrow('Rate limit exceeded');
    clock += 60_000; // a full minute refills the bucket
    await expect(gate.handle(deviceId, 'session_list', {})).resolves.toBeTruthy();
  });
});

describe('MobileGate — in-gate methods and the rate limit', () => {
  it.each([
    ['broadcast send', RESERVED_BROADCAST_SEND_METHOD, { requestId: 'request-0001', text: 'hello' }],
    ['tool discovery', RESERVED_MOBILE_TOOLS_METHOD, {}],
  ])('%s spends the device rate limit', async (_name, method, params) => {
    const { gate, deviceId } = build(['*'], { capacity: 1 });
    await gate.handle(deviceId, method, params);
    await expect(gate.handle(deviceId, method, params)).rejects.toThrow('Rate limit exceeded');
  });
});

describe('MobileGate — uniform denials', () => {
  it('uses a byte-identical message for every deny reason, so tools cannot be probed', async () => {
    const messages = new Set<string>();
    const push = async (fn: Promise<unknown>) => {
      messages.add(await fn.catch((e: Error) => e.message));
    };
    const disabled = build(['*'], { enabled: false });
    await push(disabled.gate.handle(disabled.deviceId, 'session_list', {}));

    const wildcard = build(['*']);
    await push(wildcard.gate.handle(wildcard.deviceId, 'helm_restart', {}));
    await push(wildcard.gate.handle('unknown-device', 'session_list', {}));

    const narrow = build(['session_list']);
    await push(narrow.gate.handle(narrow.deviceId, 'plan_list', {}));
    await push(narrow.gate.handle(narrow.deviceId, 'no_such_tool_at_all', {}));

    expect([...messages]).toEqual([MOBILE_DENY_MESSAGE]);
  });
});

describe('MobileGate — permitted-tool discovery', () => {
  it('returns an ordinary error when an older phone calls a removed, saved tool', async () => {
    const { gate, deviceId } = build(['context_get', 'session_list'], {
      dispatchImpl: (method, params, ctx) => callMcpTool(
        {} as Parameters<typeof callMcpTool>[0],
        method,
        params as Record<string, unknown>,
        ctx,
      ),
    });
    const result = (await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as {
      tools: Array<{ name: string }>;
    };

    expect(result.tools.map(tool => tool.name)).toEqual(['session_list']);
    await expect(gate.handle(deviceId, 'context_get', { id: 'legacy' })).rejects.toMatchObject({
      code: -32000,
      message: 'Unknown tool: context_get',
    });
  });

  it('discovers and dispatches recycle-bin tools only when their device grants are present', async () => {
    const { gate, deviceId, calls } = build(['recycle_bin_search', 'recycle_bin_restore']);
    const result = (await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as {
      tools: Array<{ name: string }>;
    };

    expect(result.tools.map(tool => tool.name).sort()).toEqual(['recycle_bin_restore', 'recycle_bin_search']);
    await gate.handle(deviceId, 'recycle_bin_search', { query: 'alpha' });
    await gate.handle(deviceId, 'recycle_bin_restore', { id: 'entry-1' });
    expect(calls.map(call => call.method)).toEqual(['recycle_bin_search', 'recycle_bin_restore']);

    const ungranted = build(['recycle_bin_search']);
    await expect(ungranted.gate.handle(ungranted.deviceId, 'recycle_bin_restore', { id: 'entry-1' }))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
  });

  it('never lists a hard-denied tool, even under a wildcard', async () => {
    const { gate, deviceId } = build(['*']);
    const result = (await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as {
      tools: Array<{ name: string }>;
    };
    const names = result.tools.map(t => t.name);
    const unreachable = MCP_TOOLS.filter(t => isMobileUnreachableTool(t.name)).length;
    expect(names.length).toBe(MCP_TOOLS.length - (HARD_DENY_TOOLS.size - PHONE_USER_TOOLS.size) - unreachable);
    for (const denied of [...HARD_DENY_TOOLS].filter(isPhoneDeniedTool)) expect(names).not.toContain(denied);
    expect(names).toContain('factory_set_paused');
  });

  it('never lists a tool that could only return the proxy\'s own empty data', async () => {
    const { gate, deviceId } = build(['*']);
    const result = (await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as {
      tools: Array<{ name: string }>;
    };

    // The permitted surface must mean "this will do something". artifact_list is
    // the case that proved it: scoped to the CALLER'S session, it answers a phone
    // with an empty array rather than a denial, so a UI built from this list would
    // offer a working-looking row that silently shows nothing.
    expect(result.tools.map(t => t.name)).not.toContain('artifact_list');
    expect(result.tools.some(t => isMobileUnreachableTool(t.name))).toBe(false);
  });

  it('denies discovery to a disabled device with the uniform message', async () => {
    const { gate, deviceId } = build(['*'], { enabled: false });
    await expect(gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})).rejects.toThrow(
      MOBILE_DENY_MESSAGE,
    );
  });
});

describe('MobileGate — timesheet', () => {

  it('denies a disabled device', async () => {
    const { gate, deviceId } = build(['*'], { enabled: false });
    await expect(gate.handle(deviceId, RESERVED_TIMESHEET_METHOD, {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
  });
});

describe('MobileGate — PC stats', () => {
  const stats: PcStats = { cpu: null, ram: null, disks: [{ name: 'C:', percent: 91, alert: true }] };
  const listed = async ({ gate, deviceId }: Built) =>
    ((await gate.handle(deviceId, RESERVED_MOBILE_TOOLS_METHOD, {})) as { tools: Array<{ name: string }> })
      .tools.some(tool => tool.name === RESERVED_PC_STATS_METHOD);

  it('lists and answers it for a trusted device with a narrow allow-list, without dispatching', async () => {
    const phone = build(['session_list'], { pcStats: () => stats });
    expect(await listed(phone)).toBe(true);
    expect(await phone.gate.handle(phone.deviceId, RESERVED_PC_STATS_METHOD, {})).toEqual(stats);
    expect(phone.calls).toHaveLength(0);
  });

  it('refuses a disabled device, and is neither listed nor answered without a source', async () => {
    const disabled = build(['*'], { enabled: false, pcStats: () => stats });
    await expect(disabled.gate.handle(disabled.deviceId, RESERVED_PC_STATS_METHOD, {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
    const without = build(['*']);
    expect(await listed(without)).toBe(false);
    await expect(without.gate.handle(without.deviceId, RESERVED_PC_STATS_METHOD, {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
  });
});

describe('MobileGate — device info', () => {

  it('denies a disabled device', async () => {
    const { gate, store, deviceId } = build(['*'], { enabled: false, name: 'phone-machine' });
    await expect(gate.handle(deviceId, RESERVED_DEVICE_INFO_METHOD, { name: 'Pixel 9' })).rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(store.get(deviceId)?.name).toBe('phone-machine');
  });
});

describe('MobileGate — ring answered', () => {

  it('denies a disabled device', async () => {
    const { gate, deviceId, answered } = build(['*'], { enabled: false });
    await expect(gate.handle(deviceId, RESERVED_RING_ANSWERED_METHOD, {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(answered()).toEqual([]);
  });
});

describe('MobileGate — restart Helm', () => {

  it('defaults to keeping sessions when resume is not an explicit false', async () => {
    // The destructive choice must be asked for, never inferred from junk.
    const { gate, deviceId, restarts } = build(['*']);
    await gate.handle(deviceId, RESERVED_RESTART_HELM_METHOD, {});
    await gate.handle(deviceId, RESERVED_RESTART_HELM_METHOD, { resume: 'no' });
    expect(restarts).toEqual([true, true]);
  });

  it('denies a disabled device', async () => {
    const { gate, deviceId, restarts } = build(['*'], { enabled: false });
    await expect(gate.handle(deviceId, RESERVED_RESTART_HELM_METHOD, { resume: true }))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(restarts).toHaveLength(0);
  });

  it('denies a device whose allow-list does not grant helm_restart', async () => {
    const { gate, deviceId, restarts } = build(['session_list']);
    await expect(gate.handle(deviceId, RESERVED_RESTART_HELM_METHOD, { resume: true }))
      .rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(restarts).toHaveLength(0);
  });

  it('routes restart through the device profile and denies profile two', async () => {
    const profileTwo = build(['*'], { userProfileId: '2' });
    await expect(profileTwo.gate.handle(profileTwo.deviceId, RESERVED_RESTART_HELM_METHOD, {}))
      .rejects.toThrow(/admin profile required/i);
    expect(profileTwo.restarts).toEqual([]);
    expect(profileTwo.restartProfiles).toEqual([]);
  });

  it('keeps the raw helm_restart tool hard-denied', async () => {
    const { gate, deviceId, restarts } = build(['*']);
    await expect(gate.handle(deviceId, 'helm_restart', {})).rejects.toThrow(MOBILE_DENY_MESSAGE);
    expect(restarts).toHaveLength(0);
  });
});
