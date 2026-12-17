/** The messaging gate's weak points: target resolution, renaming, forged Fleet senders, and forwards to a peer. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function setup() {
  const h = makeFactoryHarness();
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
  const add = (id: string, extra: Record<string, unknown> = {}) => { h.sessions.set(id, { id, name: id, cliType: 'claude-code', ...extra }); };
  add('fm', { factoryId: factory.id, factoryRoleId: 'factory-manager' });
  add('worker', { factoryId: factory.id, factoryRoleId: 'worker' });
  add('attached', { factoryId: factory.id });
  add('outsider');
  add('operator-1', { role: 'operator' });
  const sent: Array<{ ref: string; senderSessionId?: string }> = [];
  const peerCalls: Array<{ peerId: string; method: string }> = [];
  const service = h.service as any;
  // The delivery itself is not under test; what it was handed is.
  service.sessionDelivery.sendTextToSession = vi.fn(async (ref: string, _text: string, options?: { senderSessionId?: string }) => { sent.push({ ref, senderSessionId: options?.senderSessionId }); return { ok: true }; });
  service.peerCall = vi.fn(async (peerId: string, method: string) => { peerCalls.push({ peerId, method }); return { ok: true }; });
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
  return { h, factory, add, call, sent, peerCalls };
}

describe('the target is resolved once, and that session is the one reached', () => {
  it('hands delivery the id the gate checked, not the name or ref the caller typed', async () => {
    const { call, sent } = setup();
    await call('session_send_text', { sessionId: 'fm', text: 'hi' }, 'worker');
    expect(sent.at(-1)?.ref).toBe('fm');
    // A name resolves to its session's id before delivery.
    const { h, call: call2, sent: sent2, add } = setup();
    add('Alice', {});
    h.sessions.set('uuid-a', { id: 'uuid-a', name: 'Alice-the-manager', cliType: 'claude-code', factoryId: [...h.sessions.values()].find(s => s.id === 'fm')!.factoryId, factoryRoleId: 'sequence-manager' });
    await call2('session_send_text', { sessionId: 'Alice-the-manager', text: 'hi' }, 'worker');
    expect(sent2.at(-1)?.ref).toBe('uuid-a');
  });

  it('lets a name never shadow an id: a member renamed to an outsider\'s id cannot intercept it', async () => {
    const { h, call, sent, add } = setup();
    add('outsider-uuid');
    h.sessions.set('worker2', { id: 'worker2', name: 'outsider-uuid', cliType: 'claude-code', factoryId: h.sessions.get('worker')!.factoryId, factoryRoleId: 'worker' });
    // The id wins over the name, so the sender is checked against, and reaches, the outsider.
    await expect(call('session_send_text', { sessionId: 'outsider-uuid', text: 'hi' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
    await call('session_send_text', { sessionId: 'outsider-uuid', text: 'hi' }, 'outsider');
    expect(sent.at(-1)?.ref).toBe('outsider-uuid');
  });

  it('refuses an ambiguous name outright instead of guessing which session was meant', () => {
    const { h, add } = setup();
    add('dup1', { name: 'twin' });
    add('dup2', { name: 'twin' });
    expect(() => h.service.assertMayDeliver('outsider', 'twin')).toThrow(/Multiple sessions found with name: twin/);
  });
});

describe('renaming a factory member', () => {
  it('is refused unless the caller is the user or the member itself', async () => {
    const { h, call } = setup();
    // The seal stops an outsider, and a member naming an outsider, first; inside a factory the rename rule itself answers.
    await expect(call('session_rename', { sessionId: 'fm', newName: 'boss' }, 'worker')).rejects.toThrow(/factory member/);
    await expect(call('session_rename', { sessionId: 'worker', newName: 'x' }, 'outsider')).rejects.toThrow(/only its factory manager is reachable/);
    await expect(call('session_rename', { sessionId: 'attached', newName: 'x' }, 'fm')).rejects.toThrow(/factory member/);
    expect(h.sessions.get('fm')?.name).toBe('fm');
  });

  it('lets the user and the member itself rename, and anyone rename an outsider', () => {
    const { h } = setup();
    const renamed: string[] = [];
    (h.service as any).sessionService.renameSession = (ref: string, name: string) => { renamed.push(`${ref}:${name}`); return { ok: true }; };
    h.service.renameSession('fm', 'boss');
    h.service.renameSession('worker', 'w1', 'worker');
    h.service.renameSession('outsider', 'o1', 'worker');
    expect(renamed).toEqual(['fm:boss', 'worker:w1', 'outsider:o1']);
  });
});

describe('the Fleet sender override', () => {
  it('is honoured only for a call that came in through a peer', async () => {
    const { call, sent } = setup();
    // A local member forging a fleet sender id still sends as itself, so the boundary still applies.
    await expect(call('session_send_text', { sessionId: 'outsider', text: 'hi', senderSessionId: 'fleet:laptop:abc' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
    // A peer's own call carries its proxy identity, and its fleet address is the reply address.
    await call('session_send_text', { sessionId: 'outsider', text: 'hi', senderSessionId: 'fleet:laptop:abc' }, 'peer:laptop');
    expect(sent.at(-1)?.senderSessionId).toBe('fleet:laptop:abc');
  });

  it('keeps a peer out of a factory whatever sender id it claims', async () => {
    const { call } = setup();
    await expect(call('session_send_text', { sessionId: 'worker', text: 'hi', senderSessionId: 'fleet:laptop:abc' }, 'peer:laptop')).rejects.toThrow(/only its factory manager is reachable/);
  });
});

describe('sends forwarded to a peer', () => {
  it('pass the boundary first: a member cannot talk out to a Fleet session', async () => {
    const { call, peerCalls } = setup();
    await expect(call('session_send_text', { sessionId: 'fleet:laptop:abc', text: 'hi' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
    await expect(call('session_send_text', { sessionId: 'fleet:laptop:abc', text: 'hi' }, 'attached')).rejects.toThrow(/only message sessions inside it/);
    expect(peerCalls).toHaveLength(0);
    await call('session_send_text', { sessionId: 'fleet:laptop:abc', text: 'hi' }, 'outsider');
    expect(peerCalls).toHaveLength(1);
  });

  it('forwards raw input only after checking the same outbound boundary', async () => {
    const { call, h } = setup();
    const args = { sessionId: 'fleet:laptop:abc', sequence: '{Tab}', impliedSubmit: false, verify: true };
    await expect(call('session_send_input', args, 'worker')).rejects.toThrow(/only message sessions inside it/);
    expect(h.service.peerCall).not.toHaveBeenCalled();
    await call('session_send_input', args, 'outsider');
    expect(h.service.peerCall).toHaveBeenCalledWith('laptop', 'session_send_input', {
      ...args, sessionId: 'abc', senderSessionId: 'outsider',
    });
  });

  it('also refuses a member writing to a Remote row, which is a pipe to a peer', async () => {
    const { call, add } = setup();
    add('remote-row', { remote: { peerId: 'laptop', sessionId: 'abc' } });
    await expect(call('session_send_text', { sessionId: 'remote-row', text: 'hi' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
  });
});

describe('who counts as the user', () => {
  it('the voice operator reaches into a factory like the user does; a plain outsider does not', () => {
    const { h } = setup();
    expect(() => h.service.assertMayDeliver('operator-1', 'worker')).not.toThrow();
    expect(() => h.service.assertMayDeliver('outsider', 'worker')).toThrow(/only its factory manager is reachable/);
  });
});

describe('the profile wall, through the real service', () => {
  it('refuses a send to a session of another profile, whoever sends: an ad hoc session, a member, a phone or the user', () => {
    const { h, add } = setup();
    add('foreign', { userProfileId: '2' });
    add('foreign-fm', { userProfileId: '2', factoryId: [...h.sessions.values()].find(s => s.id === 'fm')!.factoryId, factoryRoleId: 'factory-manager' });
    for (const sender of ['outsider', 'worker', 'attached', 'operator-1', undefined, 'mobile:phone-1']) {
      expect(() => h.service.assertMayDeliver(sender, 'foreign'), String(sender)).toThrow(/another user profile/);
      expect(() => h.service.assertMayDeliver(sender, 'foreign-fm'), String(sender)).toThrow(/another user profile/);
    }
  });

  it('still lets the user and sessions of this profile through, rows without a profile included', () => {
    const { h, add } = setup();
    add('same', { userProfileId: '1' });
    expect(() => h.service.assertMayDeliver(undefined, 'same')).not.toThrow();
    expect(() => h.service.assertMayDeliver('outsider', 'same')).not.toThrow();
    expect(() => h.service.assertMayDeliver(undefined, 'worker')).not.toThrow();
  });

  it('applies to the other inter-session sends too: scheduled and MQTT deliveries a session creates', async () => {
    const { h, add, call } = setup();
    add('foreign', { userProfileId: '2' });
    (h.service as any).schedulerService = { createTask: () => ({ id: 't1' }), updateTask: () => ({ ok: true }), getTask: () => null };
    await expect(call('scheduler_create', { title: 't', initialPrompt: 'go', dirPath: '.', scheduledTime: '2030-01-01T00:00:00Z', mode: 'direct', targetSessionId: 'foreign' }, 'outsider')).rejects.toThrow(/another user profile/);
  });
});

describe('a value that lands in a sequence is text, never keys (export path, compact instruction)', () => {
  function liveSession() {
    const { h, add } = setup();
    add('target', {});
    return h;
  }
  /** A submit (the template's own {Enter}) reaches the PTY as an empty delivery; typed text is a non-empty one. */
  const submits = (h: ReturnType<typeof setup>['h']) => h.delivered.filter(entry => entry.text === '').length;
  const typed = (h: ReturnType<typeof setup>['h']) => h.delivered.map(entry => entry.text).filter(Boolean).join('');

  it('types a {Enter} inside an export path as text, and presses Enter only once, for the template\'s own', async () => {
    const h = liveSession();
    await h.service.exportSession('target', { path: 'C:\\out{Enter}{Enter}{Enter}.md' });
    expect(typed(h)).toBe('/export C:\\out{Enter}{Enter}{Enter}.md');
    expect(submits(h)).toBe(1);
  });

  it('does the same for a compact instruction, keys of every kind included', async () => {
    const h = liveSession();
    await h.service.compactSession('target', { instruction: 'focus on {Enter}{Enter}{Ctrl+C}{Wait 30000}' });
    expect(typed(h)).toBe('/compact focus on {Enter}{Enter}{Ctrl+C}{Wait 30000}');
    expect(submits(h)).toBe(1);
  });

  it('leaves an ordinary value alone', async () => {
    const h = liveSession();
    await h.service.exportSession('target', { path: 'C:\\out\\notes.md' });
    expect(typed(h)).toBe('/export C:\\out\\notes.md');
  });

  it('relays a clear context as the note it is: braces in it type text and press nothing more than a plain note would', async () => {
    const relay = async (context: string) => {
      const h = liveSession();
      vi.useFakeTimers();
      try {
        const done = h.service.clearSession('target', { context });
        await vi.advanceTimersByTimeAsync(20_000);
        await done;
      } finally {
        vi.useRealTimers();
      }
      return { text: typed(h), presses: submits(h) };
    };
    const hostile = await relay('remember {Enter}{Enter}{Ctrl+C}');
    const plain = await relay('remember x');
    expect(hostile.text).toContain('remember {Enter}{Enter}{Ctrl+C}');
    expect(hostile.presses).toBe(plain.presses);
  });
});

describe('a factory manager answers only an outsider that messaged it', () => {
  it('cannot open a conversation, may answer once messaged, recorded on its row (which persists)', async () => {
    const { h, add, call, sent } = setup();
    add('bystander');
    await expect(call('session_send_text', { sessionId: 'outsider', text: 'hi' }, 'fm')).rejects.toThrow(/only message sessions inside it/);
    await call('session_send_text', { sessionId: 'fm', text: 'status?' }, 'outsider');
    expect(h.sessions.get('fm')?.factoryRepliesTo).toEqual(['outsider']);
    await call('session_send_text', { sessionId: 'outsider', text: 'all good' }, 'fm');
    expect(sent.at(-1)?.ref).toBe('outsider');
    await expect(call('session_send_text', { sessionId: 'bystander', text: 'hi' }, 'fm')).rejects.toThrow(/only message sessions inside it/);
    // Messages only: control over the outsider stays sealed.
    expect(() => h.service.assertMayDeliver('fm', 'outsider')).toThrow(/only message sessions inside it/);
  });
});
