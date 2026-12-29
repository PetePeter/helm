/** What a factory session is told about itself at SessionStart and on every prompt. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import { ContextInjector } from '../../src/session/hooks/context-injector.js';
import type { HookEvent } from '../../src/session/hooks/hook-normaliser.js';
import { FACTORY_AUTONOMY, renderRoleStart, resolveRoleContext } from '../../src/session/hooks/role-context.js';
import { ADHOC_ROLE_ID, BUILTIN_ROLES, RoleManager } from '../../src/session/role-manager.js';
import type { Factory, RoleDefinition } from '../../src/types/factory.js';
import type { SessionInfo } from '../../src/types/session.js';

const factory: Factory = { id: 'f1', projectId: 'p1', name: 'Alpha', targetBranch: 'main', maxWorkers: 3, pushToRemote: true };
const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;
const session = (patch: Partial<SessionInfo>): SessionInfo => ({ id: 's1', name: 'Tab fixer', cliType: 'c', processId: 1, factoryId: 'f1', ...patch });

describe('through the real ContextInjector', () => {
  const sources = (roles: Record<string, RoleDefinition | undefined>) => ({
    getRole: (id: string) => roles[id] ?? null,
    getFactory: (id: string) => (id === 'f1' ? factory : null),
    getSession: (id: string) => (id === 'sm-1' ? session({ id: 'sm-1', name: 'tabs', factoryRoleId: 'sequence-manager' }) : null),
    getClaimedPlan: () => ({ humanId: 'P-1870', title: 'Tab focus' }),
  });
  const workerRow = session({ id: 'w1', factoryRoleId: 'worker', createdBySessionId: 'sm-1', factoryBranch: 'P-1870-tab-focus', workingDir: '/wt/w' });
  const injectorFor = (row: SessionInfo, roles = { worker: role('worker') }) => new ContextInjector({
    getSession: () => row,
    getClaimedPlan: () => null,
    getStartablePlans: () => [],
    getHandover: () => undefined,
    suggest: async () => null,
    getProjectIdForDirectory: () => null,
    getRoleContext: s => resolveRoleContext(s, sources(roles)),
  });
  const event = (kind: 'SessionStart' | 'UserPromptSubmit', extra: Record<string, unknown> = {}): HookEvent =>
    ({ cli: 'claude', event: kind, helmSessionId: 'w1', receivedAt: 1, raw: {}, prompt: 'hello', ...extra });
  const textOf = (response: Awaited<ReturnType<ContextInjector['respond']>>) =>
    JSON.stringify(response?.body ?? {});

  it('gives a worker the full block at SessionStart and again after a compaction', async () => {
    const injector = injectorFor(workerRow);
    for (const extra of [{}, { source: 'compact' }]) {
      const text = textOf(await injector.respond(event('SessionStart', extra)));
      expect(text).toContain('[HELM_ROLE] You are the Worker');
      expect(text).toContain('parent: tabs (sequence-manager)');
      expect(text).toContain('P-1870');
    }
  });

  it('says nothing about a role to an ad hoc session or one attached to a factory', async () => {
    for (const row of [session({ id: 'w1' }), session({ id: 'w1', factoryId: 'f1' }), session({ id: 'w1', factoryId: 'f1', factoryRoleId: 'adhoc' })]) {
      const injector = injectorFor(row);
      expect(textOf(await injector.respond(event('SessionStart')))).not.toContain('HELM_ROLE');
      expect(textOf(await injector.respond(event('UserPromptSubmit')))).not.toContain('HELM_ROLE');
    }
  });
});

describe('factory autonomy (UAT U3: a personal "halt for confirmation" rule stalled the factory)', () => {
  const roles = new RoleManager({ persist: () => {} });
  const sources = (roleId: string) => ({
    getRole: (id: string) => roles.get(id),
    getFactory: () => factory,
    getSession: () => null,
    getClaimedPlan: () => null,
  });

  it('every factory role, even with an edited brief, is told it runs unattended and its parent\'s approval is the confirmation', () => {
    roles.set({ id: 'worker', brief: 'Do the plan.' });
    const factoryRoles = roles.list().filter(r => r.id !== ADHOC_ROLE_ID);
    expect(factoryRoles.map(r => r.id).sort()).toEqual(['factory-manager', 'investigator', 'reviewer', 'sequence-manager', 'worker']);
    for (const r of factoryRoles) {
      const ctx = resolveRoleContext(session({ factoryRoleId: r.id }), sources(r.id));
      const prompt = renderRoleStart(ctx!);
      expect(prompt).toContain(FACTORY_AUTONOMY);
      expect(prompt).toContain('Reuse plan evidence');
      expect(prompt).toContain('mandatory');
      expect(prompt).not.toMatch(/re-run (its|the|your) tests/i);
      if (r.id.endsWith('-manager')) {
        expect(prompt).toContain('one joint check');
        expect(prompt).toContain('at GO');
      }
      if (r.id === 'investigator') expect(prompt).toContain('Investigator tests are optional');
    }
  });
});
