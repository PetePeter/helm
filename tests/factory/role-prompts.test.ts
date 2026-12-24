/**
 * Role-aware Helm prompts (UAT U3): factory roles run unattended, so every Helm text that
 * says "stop and wait for the user" reads differently for them. Interactive sessions (ad hoc,
 * no role) must get exactly the text they got before.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import { ContextInjector, type ContextInjectorDeps } from '../../src/session/hooks/context-injector.js';
import type { HookEvent } from '../../src/session/hooks/hook-normaliser.js';
import { resolveRoleContext } from '../../src/session/hooks/role-context.js';
import { RoleManager } from '../../src/session/role-manager.js';
import { resolveInitialPromptConfig } from '../../src/session/session-reload-prompt.js';
import type { Factory } from '../../src/types/factory.js';
import type { SessionInfo } from '../../src/types/session.js';

const factory: Factory = { id: 'f1', projectId: 'p1', name: 'Alpha', targetBranch: 'main', maxWorkers: 3, pushToRemote: true };
const roles = new RoleManager({ persist: () => {} });
const row = (patch: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id: 's1', name: 'tab', cliType: 'claude-code', processId: 1, eta: { at: 2, setAt: 1 }, ...patch });
const sources = {
  getRole: (id: string) => roles.get(id),
  getFactory: (id: string) => (id === 'f1' ? factory : null),
  getSession: () => null,
  getClaimedPlan: () => null,
};

/** The user's personal, interactive session instructions: the text that halted the SM. */
const PERSONAL = 'Always plan mode first. Wait for user confirmation.';

function injector(session: SessionInfo, extra: Partial<ContextInjectorDeps> = {}) {
  return new ContextInjector({
    getSession: () => session,
    getClaimedPlan: () => null,
    getStartablePlans: () => [],
    getHandover: () => undefined,
    suggest: async () => null,
    getProjectIdForDirectory: () => null,
    getTodos: () => [{ id: 't1', text: 'Wire the chart', status: 'open', createdAt: 1 }],
    mcpTools: () => [{ name: 'chat_send' }] as never,
    getHookInjectionOverrides: () => ({ sessionInstructions: PERSONAL }),
    getRoleContext: s => resolveRoleContext(s, sources),
    ...extra,
  });
}

const event = (kind: HookEvent['event'], prompt?: string): HookEvent =>
  ({ cli: 'claude', event: kind, helmSessionId: 's1', receivedAt: 1, raw: {}, ...(prompt ? { prompt } : {}) });

/** Everything Helm says to a session over one start, one enveloped prompt and one stop. */
async function transcript(i: ContextInjector): Promise<string> {
  const out = [
    await i.respond(event('SessionStart')),
    await i.respond(event('UserPromptSubmit', '[HELM_MSG]{"fromSessionId":"abc"}do it')),
    await i.respond(event('Stop')),
  ];
  return JSON.stringify(out.map(r => r?.body ?? null));
}

const FACTORY_ROLES = ['factory-manager', 'sequence-manager', 'worker', 'reviewer'];

describe('interactive sessions are unchanged', () => {
  it('an ad hoc session gets byte-identical text with or without the role decider wired', async () => {
    for (const s of [row(), row({ factoryId: 'f1' }), row({ factoryId: 'f1', factoryRoleId: 'adhoc' })]) {
      const withDecider = await transcript(injector(s));
      const without = await transcript(injector(s, { getRoleContext: undefined }));
      expect(withDecider).toBe(without);
      expect(withDecider).toContain(PERSONAL);
      expect(withDecider).toContain('If progress depends on the user, another session or a job, park the item with session_todo_wait and keep on with work it does not block; resume it when unblocked.');
      expect(withDecider).toContain('Then stand by for the reply. Do not guess and do not proceed on assumptions.');
      expect(withDecider).toContain('Waiting on the user, another session or a job?');
    }
  });
});

describe('factory roles get role-aware wording', () => {
  const expectedAsk: Record<string, RegExp> = {
    'factory-manager': /the user \(with factory_ask\)/,
    'sequence-manager': /your factory manager \(session_send_text; factory_ask only for a decision it cannot make\)/,
    worker: /your sequence manager \(session_send_text\)/,
    reviewer: /your sequence manager \(session_send_text\)/,
  };

  it('each role asks its superior and keeps working, and never reads the personal interactive rules', async () => {
    for (const roleId of FACTORY_ROLES) {
      const text = await transcript(injector(row({ factoryId: 'f1', factoryRoleId: roleId })));
      expect(text, roleId).toMatch(expectedAsk[roleId]);
      expect(text, roleId).not.toContain(PERSONAL);
      expect(text, roleId).toContain('Call session_info to get Helm MCP initial information.');
      expect(text, roleId).not.toContain('depends on the user, another session or a job');
      expect(text, roleId).not.toContain('stand by for the reply');
      expect(text, roleId).not.toContain('Waiting on the user, another session or a job');
      expect(text, roleId).toContain('never stop and wait at your prompt');
    }
  });
});

describe('CLI type initial prompt per role', () => {
  const cli = {
    initialPrompt: [
      { label: 'model', sequence: '/model opus{Enter}' },
      { label: 'keys', sequence: '{Wait 500}{Esc}' },
      { label: 'personal', sequence: 'Always plan mode first. Wait for my confirmation.{Enter}' },
      { label: 'helm init', sequence: 'Call session_info.{Enter}', interactiveOnly: false },
      { label: 'forced', sequence: '/clear{Enter}', interactiveOnly: true },
    ],
    renameCommand: '/rename {cliSessionName}',
  } as never;

  it('a factory role gets the mechanical items and the rename; prose is skipped unless flagged for all', () => {
    const resolved = resolveInitialPromptConfig(cli, 'n1', true);
    expect(resolved.initialPrompt?.map(i => i.label)).toEqual(['model', 'keys', 'helm init']);
    expect(resolved.renameCommand).toContain('n1');
  });
});
