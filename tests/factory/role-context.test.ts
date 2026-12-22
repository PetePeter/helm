/** What a factory session is told about itself at SessionStart and on every prompt. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import { ContextInjector } from '../../src/session/hooks/context-injector.js';
import type { HookEvent } from '../../src/session/hooks/hook-normaliser.js';
import { FACTORY_AUTONOMY, renderRolePrompt, renderRoleStart, resolveRoleContext, type RoleContextInput } from '../../src/session/hooks/role-context.js';
import { ADHOC_ROLE_ID, BUILTIN_ROLES, RoleManager } from '../../src/session/role-manager.js';
import type { Factory, RoleDefinition } from '../../src/types/factory.js';
import type { SessionInfo } from '../../src/types/session.js';

const factory: Factory = { id: 'f1', projectId: 'p1', name: 'Alpha', targetBranch: 'main', maxWorkers: 3, pushToRemote: true };
const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;
const session = (patch: Partial<SessionInfo>): SessionInfo => ({ id: 's1', name: 'Tab fixer', cliType: 'c', processId: 1, factoryId: 'f1', ...patch });

function input(roleId: string, patch: Partial<RoleContextInput> = {}, sessionPatch: Partial<SessionInfo> = {}): RoleContextInput {
  return {
    session: session({ factoryRoleId: roleId, ...sessionPatch }),
    role: role(roleId),
    factory,
    parent: { name: 'tabs', roleId: 'sequence-manager' },
    plan: null,
    ...patch,
  };
}

describe('renderRoleStart', () => {
  it.each(['factory-manager', 'sequence-manager', 'worker'])('guides %s on concise handovers', id => {
    const text = renderRoleStart(input(id));
    for (const heading of ['What changed', 'What we learned', 'Dead ends', 'Untested']) expect(text).toContain(heading);
  });

  it('tells a worker its role, parent, branch, plan, target branch, who to message and how to finish', () => {
    const text = renderRoleStart(input('worker', { plan: { humanId: 'P-1870', title: 'Tab focus' } }, { factoryBranch: 'P-1870-tab-focus', workingDir: '/wt/P-1870-tab-focus' }));
    expect(text).toContain(role('worker').brief);
    expect(text).toContain('Worker (worker)');
    expect(text).toContain('factory "Alpha"');
    expect(text).toContain('parent: tabs (sequence-manager)');
    expect(text).toContain('P-1870-tab-focus');
    expect(text).toContain('/wt/P-1870-tab-focus');
    expect(text).toContain('P-1870 "Tab focus"');
    expect(text).toContain('Target branch of the factory: main');
    expect(text).toMatch(/You may message:.*sequence manager/i);
    expect(text).toMatch(/Commit your work.*session_send_text/is);
    expect(text).toContain('you are done');
    expect(text).toContain('your parent lands it with factory_merge');
  });

  it('tells a sequence manager its sequence and how to land its workers and ask the user', () => {
    const text = renderRoleStart(input('sequence-manager', { parent: { name: 'FM', roleId: 'factory-manager' } }, { factoryBranch: 'S-checkout', workingDir: '/wt/S-checkout' }));
    expect(text).toContain('Sequence: S-checkout');
    expect(text).toContain('factory_merge');
    expect(text).toContain('factory_ask');
    expect(text).toContain('factory_settle');
    expect(text).toMatch(/Helm chat/);
  });

  it('puts a trunk-model sequence manager on the target branch, in no worktree, and names its sequence', () => {
    const at = input('sequence-manager', { parent: { name: 'FM', roleId: 'factory-manager' }, sequence: { title: 'Checkout flow' } }, { workingDir: '/repo' });
    const text = renderRoleStart(at);
    expect(text).toContain('Your branch: main');
    expect(text).not.toContain('in your worktree /repo');
    expect(text).toContain('Sequence: Checkout flow');
    expect(renderRolePrompt(at)).toBe('[HELM_ROLE] sequence-manager · parent FM FM · branch main');
  });

  it('tells the factory manager it works on the target branch and merges sequence managers', () => {
    const text = renderRoleStart(input('factory-manager', { parent: null }));
    expect(text).toContain('Your branch: main');
    expect(text).not.toContain('parent:');
    expect(text).toContain('factory_merge');
    expect(text).toContain('factory_ask');
  });

  it('points a reviewer at reporting, with no branch of its own', () => {
    const text = renderRoleStart(input('reviewer'));
    expect(text).toMatch(/report .*findings/i);
    expect(text).not.toContain('Your branch');
  });

  it('adds the role skills to activate, on top of whatever skills Helm injects anyway', () => {
    const withSkills = renderRoleStart({ ...input('worker'), role: { ...role('worker'), skills: ['tdd', 'review'] } });
    expect(withSkills).toContain('skill_activate');
    expect(withSkills).toContain('tdd, review');
    expect(renderRoleStart(input('worker'))).not.toContain('skill_activate');
  });
});

describe('renderRolePrompt', () => {
  it('is one short line: role, plan, parent and branch', () => {
    const line = renderRolePrompt(input('worker', { plan: { humanId: 'P-1870', title: 'Tab focus' }, parent: { name: 'tabs', roleId: 'sequence-manager' } }, { factoryBranch: 'P-1870-tab-focus' }));
    expect(line).toBe('[HELM_ROLE] worker · P-1870 · parent SM tabs · branch P-1870-tab-focus');
    expect(line).not.toContain('\n');
  });

  it('names the factory for its manager, and the sequence for a sequence manager', () => {
    expect(renderRolePrompt(input('factory-manager', { parent: null }))).toBe('[HELM_ROLE] factory-manager · factory Alpha · branch main');
    expect(renderRolePrompt(input('sequence-manager', { parent: { name: 'FM', roleId: 'factory-manager' } }, { factoryBranch: 'S-checkout' })))
      .toBe('[HELM_ROLE] sequence-manager · parent FM FM · branch S-checkout');
  });
});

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

  it('adds the one-line reminder on every prompt', async () => {
    const injector = injectorFor(workerRow);
    const text = textOf(await injector.respond(event('UserPromptSubmit')));
    expect(text).toContain('[HELM_ROLE] worker · P-1870 · parent SM tabs · branch P-1870-tab-focus');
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
    expect(factoryRoles.map(r => r.id).sort()).toEqual(['factory-manager', 'reviewer', 'sequence-manager', 'worker']);
    for (const r of factoryRoles) {
      const ctx = resolveRoleContext(session({ factoryRoleId: r.id }), sources(r.id));
      expect(renderRoleStart(ctx!)).toContain(FACTORY_AUTONOMY);
    }
  });

  it('an ad hoc session in a factory is told nothing, so keeps its interactive habits', () => {
    expect(resolveRoleContext(session({ factoryRoleId: ADHOC_ROLE_ID }), sources(ADHOC_ROLE_ID))).toBeNull();
  });
});
