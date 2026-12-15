/**
 * HookReceiver — the /hooks endpoint's dispatch: correlate, log, emit, decide.
 *
 * G2 routes PreToolUse through the policy and returns the CLI-specific deny
 * shape. Everything else stays G1: normalise, stamp, log, emit — and ALWAYS
 * fail open. These tests use real rule objects and a fake getSession lookup
 * (a plain function, not a mock framework).
 */

import { describe, expect, it, vi } from 'vitest';
import { HookReceiver } from '../../../src/session/hooks/hook-receiver';
import type { HookDenyRule } from '../../../src/session/hooks/hook-policy';
import type { SessionInfo } from '../../../src/types/session';
import { BUILTIN_ROLES } from '../../../src/session/role-manager';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const NOW = 1_789_000_000_000;

const AWAY_RULE: HookDenyRule = {
  tools: ['AskUserQuestion'],
  onlyWhenAway: true,
  reason: 'The user is away. Use the Helm MCP tool chat_send instead.',
};

function session(patch: Partial<SessionInfo> = {}): SessionInfo {
  return { id: 'helm-session-9', name: 'worker', cliType: 'claude-code', processId: 42, ...patch };
}

describe('HookReceiver', async () => {
  it('normalises, correlates to the session id and emits the event', async () => {
    const receiver = new HookReceiver({ now: () => NOW });
    const seen: unknown[] = [];
    receiver.on('hook', (event) => seen.push(event));

    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { session_id: 'c1', cwd: '/repo', tool_name: 'Bash' } },
      'helm-session-9',
    );

    expect(result).toEqual({ statusCode: 200, body: {} });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      cli: 'claude',
      event: 'PreToolUse',
      helmSessionId: 'helm-session-9',
      cliSessionId: 'c1',
      cwd: '/repo',
      toolName: 'Bash',
      receivedAt: NOW,
    });
  });

  it('denies a PreToolUse the policy rejects, in the CLI-specific shape, and still emits', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => session({ interactionChannel: 'remote' }),
      getDenyRules: () => [AWAY_RULE],
    });
    const seen: unknown[] = [];
    receiver.on('hook', (event) => seen.push(event));

    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'AskUserQuestion' } },
      'helm-session-9',
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: AWAY_RULE.reason,
      },
    });
    // The deny is visible to subscribers too — the event is not swallowed.
    expect(seen).toHaveLength(1);
  });

  it('answers a no-op when the policy allows (desktop session, same tool)', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => session({ interactionChannel: 'desktop' }),
      getDenyRules: () => [AWAY_RULE],
    });

    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'AskUserQuestion' } },
      'helm-session-9',
    );

    expect(result).toEqual({ statusCode: 200, body: {} });
  });

  it('fails OPEN when the policy machinery throws for a session already known as ad hoc', async () => {
    let broken = false;
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => {
        if (broken) throw new Error('session store exploded');
        return session();
      },
      getDenyRules: () => [AWAY_RULE],
    });
    const call = () => receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Read', tool_input: { file_path: 'a' } } },
      'helm-session-9',
    );
    expect(await call()).toEqual({ statusCode: 200, body: {} });
    broken = true;

    expect(await call()).toEqual({ statusCode: 200, body: {} });
  });

  it('fails CLOSED when the session itself cannot be looked up and was never seen as ad hoc', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => { throw new Error('session store exploded'); },
    });
    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Write', tool_input: { file_path: 'a' } } },
      'helm-session-9',
    );
    expect(JSON.stringify(result.body)).toContain('could not look up which session');
  });

  it('does not treat a session last seen holding a factory role as ad hoc when the lookup then fails', async () => {
    let broken = false;
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => {
        if (broken) throw new Error('session store exploded');
        return session({ factoryRoleId: 'worker', workingDir: '/wt/P-1-x' });
      },
      getRole: (_id, roleId) => BUILTIN_ROLES.find(r => r.id === roleId) ?? null,
    });
    const call = () => receiver.receive({ cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Read', tool_input: { file_path: '/wt/P-1-x/a' } } }, 'helm-session-9');
    expect(await call()).toEqual({ statusCode: 200, body: {} });
    broken = true;
    expect(JSON.stringify((await call()).body)).toContain('could not look up which session');
  });

  it('still allows an event that names no Helm session at all', async () => {
    const receiver = new HookReceiver({ now: () => NOW, getSession: () => { throw new Error('never asked'); } });
    expect(await receiver.receive({ cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Read' } }, null)).toEqual({ statusCode: 200, body: {} });
  });

  it('denies a factory worker git push over the wire, naming factory_merge', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => session({ factoryRoleId: 'worker', workingDir: '/wt/P-1-x' }),
      getRole: (_id, roleId) => BUILTIN_ROLES.find(r => r.id === roleId) ?? null,
    });
    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Bash', tool_input: { command: 'git push origin main' } } },
      'helm-session-9',
    );
    expect(JSON.stringify(result.body)).toContain('factory_merge');
  });

  it('fails CLOSED for a factory role when the policy machinery throws, but not for adhoc', async () => {
    const throwing = (factoryRoleId?: string) => new HookReceiver({
      now: () => NOW,
      getSession: () => session(factoryRoleId ? { factoryRoleId } : {}),
      getDenyRules: () => { throw new Error('rules exploded'); },
    });
    const call = (receiver: HookReceiver) => receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Read', tool_input: { file_path: 'a' } } },
      'helm-session-9',
    );
    expect(JSON.stringify((await call(throwing('worker'))).body)).toContain('refused');
    expect(await call(throwing())).toEqual({ statusCode: 200, body: {} });
  });

  it('treats a role it cannot resolve as read-only rather than unrestricted', async () => {
    const receiver = new HookReceiver({ now: () => NOW, getSession: () => session({ factoryRoleId: 'deleted-role' }) });
    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Write', tool_input: { file_path: 'a' } } },
      'helm-session-9',
    );
    expect(JSON.stringify(result.body)).toContain('deleted-role');
  });

  it('fails OPEN when no rule source or session source is wired at all', async () => {
    const receiver = new HookReceiver({ now: () => NOW });

    const result = await receiver.receive(
      { cli: 'copilot', event: 'preToolUse', payload: { toolName: 'AskUserQuestion' } },
      'helm-session-9',
    );

    expect(result).toEqual({ statusCode: 200, body: {} });
  });

  it('never consults the policy for events other than PreToolUse', async () => {
    let rulesAsked = 0;
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => session({ interactionChannel: 'remote' }),
      getDenyRules: () => {
        rulesAsked += 1;
        return [AWAY_RULE];
      },
    });

    receiver.receive({ cli: 'claude', event: 'PostToolUse', payload: { tool_name: 'AskUserQuestion' } }, 'helm-session-9');
    await receiver.receive({ cli: 'claude', event: 'UserPromptSubmit', payload: {} }, 'helm-session-9');
    await receiver.receive({ cli: 'claude', event: 'Stop', payload: {} }, 'helm-session-9');

    expect(rulesAsked).toBe(0);
  });

  it('ignores an unknown event name: 200, logged, nothing emitted', async () => {
    const receiver = new HookReceiver({ now: () => NOW });
    const seen: unknown[] = [];
    receiver.on('hook', (event) => seen.push(event));

    const result = await receiver.receive(
      { cli: 'claude', event: 'TeammateIdle', payload: {} },
      'helm-session-9',
    );

    expect(result.statusCode).toBe(200);
    expect(seen).toHaveLength(0);
  });

  it('swallows a malformed body: 200, no crash, nothing emitted', async () => {
    const receiver = new HookReceiver({ now: () => NOW });
    const seen: unknown[] = [];
    receiver.on('hook', (event) => seen.push(event));

    expect((await receiver.receive('not-an-object', 's')).statusCode).toBe(200);
    expect((await receiver.receive(null, 's')).statusCode).toBe(200);
    expect((await receiver.receive({ cli: 'claude' }, 's')).statusCode).toBe(200);
    expect((await receiver.receive({ cli: 'claude', event: 'Stop', payload: 'text' }, 's')).statusCode).toBe(200);
    expect((await receiver.receive({ cli: 'unknown-cli', event: 'Stop', payload: {} }, 's')).statusCode).toBe(200);
    expect(seen).toHaveLength(0);
  });

  it('carries a null helmSessionId rather than failing when uncorrelated', async () => {
    const receiver = new HookReceiver({ now: () => NOW });
    const seen: unknown[] = [];
    receiver.on('hook', (event) => seen.push(event));

    await receiver.receive({ cli: 'codex', event: 'Stop', payload: {} }, null);

    expect(seen[0]).toMatchObject({ helmSessionId: null });
  });

  it('answers a non-policy event through the G4 responder', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      respond: async (event) =>
        event.event === 'UserPromptSubmit'
          ? {
              statusCode: 200,
              body: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'rules' } },
            }
          : null,
    });
    const result = await receiver.receive(
      { cli: 'claude', event: 'UserPromptSubmit', payload: { prompt: '[HELM_MSG]hi' } },
      'helm-session-9',
    );
    expect(result.statusCode).toBe(200);
    const nested = (result.body as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput;
    expect(nested.additionalContext).toBe('rules');
  });

  it('treats a null responder reply as a no-op', async () => {
    const receiver = new HookReceiver({ now: () => NOW, respond: async () => null });
    expect(await receiver.receive({ cli: 'claude', event: 'Stop', payload: {} }, 's1')).toEqual({
      statusCode: 200,
      body: {},
    });
  });

  it('fails OPEN when the G4 responder throws — a Stop must still be allowed through', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      respond: async () => {
        throw new Error('injector exploded');
      },
    });
    expect(await receiver.receive({ cli: 'claude', event: 'Stop', payload: {} }, 's1')).toEqual({
      statusCode: 200,
      body: {},
    });
  });

  it('consults the responder on PreToolUse so a red alert can accompany policy output', async () => {
    let responderAsked = 0;
    const receiver = new HookReceiver({
      now: () => NOW,
      respond: async () => {
        responderAsked += 1;
        return null;
      },
    });
    await receiver.receive({ cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'Bash' } }, 's1');
    expect(responderAsked).toBe(1);
  });

  it('keeps a PreToolUse deny when merging the context alert', async () => {
    const receiver = new HookReceiver({
      now: () => NOW,
      getSession: () => session({ interactionChannel: 'remote' }),
      getDenyRules: () => [AWAY_RULE],
      respond: async () => ({
        statusCode: 200,
        body: { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'RED alert' } },
      }),
    });
    const result = await receiver.receive(
      { cli: 'claude', event: 'PreToolUse', payload: { tool_name: 'AskUserQuestion' } },
      'helm-session-9',
    );

    expect(result.body).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: AWAY_RULE.reason,
        additionalContext: 'RED alert',
      },
    });
  });

  it('accepts a responder bound AFTER construction — the injector is built later than the receiver', async () => {
    const receiver = new HookReceiver({ now: () => NOW });
    receiver.setResponder(async (event) =>
      event.event === 'UserPromptSubmit'
        ? {
            statusCode: 200,
            body: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'rules' } },
          }
        : null,
    );
    const result = await receiver.receive({ cli: 'claude', event: 'UserPromptSubmit', payload: { prompt: 'hi' } }, 's1');
    const nested = (result.body as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput;
    expect(nested.additionalContext).toBe('rules');
  });
});
