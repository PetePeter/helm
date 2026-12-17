import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { dirname, join } from 'node:path';
import { claudeAbsolutePattern } from '../../src/session/role-spawn-args.js';
import { spawnConfiguredSession } from '../../src/session/configured-session-spawn.js';
import { recordRemovedSession } from '../../src/session/recycle-bin-manager.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('spawning a session with a role', () => {
  it('records the role on the session and sends only the task in the prompt (the hook injection carries the brief)', async () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('claude-code', process.cwd(), 'Rev', { roleId: 'reviewer', initialPrompt: 'Review P-1.' });
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.sessions.get(created.id)?.factoryRoleId).toBe('reviewer');
    expect(h.delivered.find(d => d.sessionId === created.id)!.text).toBe('Review P-1.');
  });

  it('leaves an ad hoc spawn exactly as it was: no role, no brief', async () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('claude-code', process.cwd(), 'Plain', { roleId: 'adhoc', initialPrompt: 'Do it.' });
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.sessions.get(created.id)).not.toHaveProperty('factoryRoleId');
    expect(h.delivered.find(d => d.sessionId === created.id)!.text).toBe('Do it.');
  });

  it('refuses an unknown role before anything spawns', () => {
    const h = makeFactoryHarness();
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'X', { roleId: 'janitor' })).toThrow(/Unknown role/);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('points a worktree role at factory_spawn instead of spawning it in the shared checkout', () => {
    const h = makeFactoryHarness();
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'W', { roleId: 'worker' })).toThrow(/factory_spawn/);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('stops every factory role from creating sessions with session_create, but not an ad hoc caller', () => {
    const h = makeFactoryHarness();
    h.sessions.set('reviewer-1', { id: 'reviewer-1', name: 'R', cliType: 'claude-code', factoryRoleId: 'reviewer' });
    h.sessions.set('manager-1', { id: 'manager-1', name: 'B', cliType: 'claude-code', factoryRoleId: 'factory-manager' });
    h.sessions.set('plain-1', { id: 'plain-1', name: 'P', cliType: 'claude-code' });

    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'x', { creatorSessionId: 'reviewer-1' })).toThrow(/factory_spawn/);
    // A manager spawns members with factory_spawn only; session_create is not its way.
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'x', { creatorSessionId: 'manager-1' })).toThrow(/factory_spawn/);
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'x', { creatorSessionId: 'plain-1' })).not.toThrow();
  });

  it('keeps the role when a session switches CLI', async () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('claude-code', process.cwd(), 'Rev', { roleId: 'reviewer' });
    h.sessions.set(created.id, { ...h.sessions.get(created.id), workingDir: process.cwd() });
    vi.spyOn(await import('../../src/session/transcript-strip.js'), 'writeStrippedTranscript').mockReturnValue('x.md');

    const switched = (h.service as any).sessionService.switchCli(created.id, 'claude-code', {});
    expect(h.sessions.get(switched.newSessionId)?.factoryRoleId).toBe('reviewer');
  });
});

describe('a factory session that quick-compacts or switches CLI', () => {
  it('keeps its parent, factory, branch and children: the replacement takes its place in the tree', async () => {
    const h = makeFactoryHarness();
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
    const sm = h.service.spawnCli('claude-code', process.cwd(), 'SM', { roleId: 'sequence-manager', factoryId: factory.id });
    h.sessions.set(sm.id, { ...h.sessions.get(sm.id), workingDir: process.cwd(), createdBySessionId: 'fm-1', reportsTo: 'fm-1', factoryBranch: 'S-x', factorySequenceId: 'seq-1', surfaced: true });
    h.sessions.set('w1', { id: 'w1', name: 'W', cliType: 'claude-code', factoryId: factory.id, factoryRoleId: 'worker', createdBySessionId: sm.id, reportsTo: sm.id });
    vi.spyOn(await import('../../src/session/transcript-strip.js'), 'writeStrippedTranscript').mockReturnValue('x.md');

    // The switch is asked for by the session itself, which would otherwise become the replacement's "parent".
    const switched = (h.service as any).sessionService.switchCli(sm.id, 'claude-code', { creatorSessionId: sm.id });
    const replacement = h.sessions.get(switched.newSessionId)!;

    expect(replacement).toMatchObject({ factoryRoleId: 'sequence-manager', factoryId: factory.id, createdBySessionId: 'fm-1', reportsTo: 'fm-1', factoryBranch: 'S-x', factorySequenceId: 'seq-1', surfaced: true });
    expect(h.sessions.get('w1')).toMatchObject({ createdBySessionId: switched.newSessionId, reportsTo: switched.newSessionId });
  });
});

describe('role limits at spawn', () => {
  const spawnedCommand = (h: ReturnType<typeof makeFactoryHarness>) => (h.ptyManager.spawn.mock.calls.at(-1) as unknown as [{ rawCommand: string }])[0].rawCommand;

  it('starts a reviewer on codex read-only and a manager on claude without the writing tools', () => {
    const h = makeFactoryHarness();
    h.service.spawnCli('codex', process.cwd(), 'Rev', { roleId: 'reviewer' });
    expect(spawnedCommand(h)).toBe('codex --sandbox read-only -a never -c mcp_servers.helm.default_tools_approval_mode="approve"');
    const manager = h.service.spawnCli('claude-code', process.cwd(), 'Manager', { roleId: 'factory-manager' });
    const settingsFile = join(h.paths.roleSettingsDir, `${manager.id}.json`);
    expect(spawnedCommand(h)).toBe(`claude --disallowedTools Edit,Write,NotebookEdit --settings "${settingsFile}"`);
    const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    expect(settings.permissions.deny).toContain('Edit(//**)');
    expect(settings.permissions.deny).toContain(`Read(${claudeAbsolutePattern(dirname(h.paths.roleSettingsDir))}/**)`);
  });

  it('starts a restricted role on a CLI type that carries a sandbox-bypass flag, with level none and the flag as the reason', async () => {
    const h = makeFactoryHarness();
    const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
    for (const [flag, spawnCommand] of [['--yolo', 'codex --yolo'], ['--dangerously-skip-permissions', 'claude --dangerously-skip-permissions'], ['--dangerously-bypass-approvals-and-sandbox', 'codex --dangerously-bypass-approvals-and-sandbox']]) {
      const config = { name: 'x', spawnCommand, provider: spawnCommand.startsWith('claude') ? 'claude' : 'codex' };
      (h.configLoader.getCliTypeEntry as unknown) = () => config;
      (h.configLoader as { resolveCliType: unknown }).resolveCliType = (ref: string) => ({ id: ref, config });

      // Even with its hooks installed: a bypassed sandbox confines nothing, and the UI is told.
      const created = await callMcpTool(deps, 'session_create', { cliType: 'codex', dirPath: process.cwd(), roleId: 'reviewer' }, {}) as { id: string };
      expect(h.sessions.get(created.id), flag).toMatchObject({ factoryRoleId: 'reviewer', roleEnforcement: 'none' });
      expect((await h.service.roleEnforcementTable()).codex.roles.reviewer, flag).toEqual({ level: 'none', reason: `CLI type runs with ${flag}` });
    }
    // The same flag does not limit an ad hoc session: there is no role to enforce.
    expect((await h.service.roleEnforcementTable()).codex.roles).not.toHaveProperty('adhoc');
    const plain = await callMcpTool(deps, 'session_create', { cliType: 'codex', dirPath: process.cwd() }, {}) as { id: string };
    expect(h.sessions.get(plain.id)).not.toHaveProperty('roleEnforcement');
  });

  it('never splits a quoted path in the extra arguments on whitespace', () => {
    const h = makeFactoryHarness();
    // A type with no command template takes the argv route, where extra arguments used to be split on every space.
    (h.configLoader as { resolveCliType: unknown }).resolveCliType = (ref: string) => ({ id: ref, config: { name: 'bare' } });
    spawnConfiguredSession({
      ptyManager: h.ptyManager as never, sessionManager: h.sessionManager as never, configLoader: h.configLoader as never,
      cliType: 'unconfigured', command: 'tool', args: ['--first'], extraArgs: '--settings "C:\\Users\\Jane Doe\\s.json" --add-dir \'/a b\'', cwd: process.cwd(),
    });
    expect((h.ptyManager.spawn.mock.calls.at(-1) as unknown as [{ args: string[] }])[0].args)
      .toEqual(['--first', '--settings', 'C:\\Users\\Jane Doe\\s.json', '--add-dir', '/a b']);
  });

  it('adds nothing to an ad hoc spawn', () => {
    const h = makeFactoryHarness();
    h.service.spawnCli('codex', process.cwd(), 'Plain');
    expect(spawnedCommand(h)).toBe('codex');
  });

  it('starts a restricted role on a tool Helm cannot confine, with no role arguments added', () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('plain', process.cwd(), 'X', { roleId: 'reviewer' });
    expect(spawnedCommand(h)).toBe('plain.exe');
    expect(h.sessions.get(created.id)?.factoryRoleId).toBe('reviewer');
  });

  it('keeps the limits when the session is resumed from its row', () => {
    const h = makeFactoryHarness();
    h.sessions.set('r1', { id: 'r1', name: 'R', cliType: 'codex', factoryRoleId: 'reviewer', cliThreadId: 'thread-9' });
    spawnConfiguredSession({
      ptyManager: h.ptyManager as never, sessionManager: h.sessionManager as never, configLoader: h.configLoader as never,
      sessionId: 'r1', cliType: 'codex', cwd: process.cwd(), resumeSessionName: 'cli-name',
    });
    expect(spawnedCommand(h)).toBe('codex resume thread-9 --sandbox read-only -a never -c mcp_servers.helm.default_tools_approval_mode="approve"');
  });

  it('refuses to resume a session whose role has since vanished, instead of resuming it unrestricted', () => {
    const h = makeFactoryHarness();
    h.sessions.set('r1', { id: 'r1', name: 'R', cliType: 'codex', factoryRoleId: 'deleted-role' });
    expect(() => spawnConfiguredSession({
      ptyManager: h.ptyManager as never, sessionManager: h.sessionManager as never, configLoader: h.configLoader as never,
      sessionId: 'r1', cliType: 'codex', cwd: process.cwd(), resumeSessionName: 'cli-name',
    })).toThrow(/deleted-role/);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('carries role and factory through the recycle bin so a restored session is not promoted to adhoc', () => {
    const appended: Array<Record<string, unknown>> = [];
    recordRemovedSession(
      { sessionId: 's1', timestamp: 1, session: { id: 's1', name: 'W', cliType: 'codex', processId: 1, cliSessionName: 'c', workingDir: '/w', factoryRoleId: 'worker', factoryId: 'f1' } } as never,
      { append: entry => { appended.push(entry); return { id: 'e', ...entry } as never; } },
      () => {},
    );
    expect(appended[0]).toMatchObject({ factoryRoleId: 'worker', factoryId: 'f1' });
  });
});

describe('factoryRoleId persistence', () => {
  it('is written to disk for a role session and omitted for adhoc (invariant 6 allow-list)', () => {
    const base = { id: 's', name: 'S', cliType: 'c', processId: 1 };
    expect(serializeSession({ ...base, factoryRoleId: 'worker' })).toMatchObject({ factoryRoleId: 'worker' });
    expect(serializeSession(base)).not.toHaveProperty('factoryRoleId');
  });
});
