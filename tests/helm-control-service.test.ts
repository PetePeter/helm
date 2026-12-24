import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HelmControlService, parseSubmitSuffix } from '../src/mcp/helm-control-service.js';
import { parseSessionAuthToken } from '../src/mcp/session-auth.js';
import { ChatBroker } from '../src/session/chat/chat-broker.js';
import type { ChatOutboundMessage } from '../src/session/chat/chat-bridge.js';
import { SkillManager } from '../src/session/skill-manager.js';
import { SkillAnalyticsManager } from '../src/session/skill-analytics-manager.js';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { logger } from '../src/utils/logger.js';
import { unusedPlanAttachmentManager } from './helpers/plan-attachment-manager.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

process.env.HELM_INTERSESSION_VERIFY_DELAY_MS = '0';

function makeService(schedulerManager?: { createTask: ReturnType<typeof vi.fn> }) {
  const ptyManager = {
    has: vi.fn(() => true),
    deliverText: vi.fn(() => Promise.resolve()),
    nudgeResize: vi.fn(() => Promise.resolve()),
    write: vi.fn(),
    spawn: vi.fn(() => ({ pid: 1234 })),
    kill: vi.fn(),
    getTerminalTail: vi.fn(() => ({
      raw: ['\x1b[31mraw\x1b[0m'],
      stripped: ['raw'],
      lastOutputAt: 1234,
    })),
  };
  const getAllSessions = vi.fn(() => [{ id: 's1', name: 'Claude', cliType: 'claude-code' }]);
  const projectStore = new ProjectStore();
  projectStore.resolveForPath('/work');
  const sessionManager = {
    getSession: vi.fn((id: string) => ({ id, name: 'Claude', cliType: 'claude-code' })),
    getAllSessions,
    hasSession: vi.fn((id: string) => getAllSessions().some((session) => session.id === id)),
    addSession: vi.fn(),
    updateSession: vi.fn(),
    removeSession: vi.fn(),
    getSpawnCwdContext: () => ({ userProfileId: '1', projectStore }),
  };
  const planManager = {
    getForDirectory: vi.fn(() => []),
    getItem: vi.fn(),
    getSequence: vi.fn(() => null),
    getProjectIdForDirectory: vi.fn((dirPath: string) => dirPath === '/work' ? 'project-1' : null),
    getDirectoryForProject: vi.fn((projectId: string) => projectId === 'project-1' ? '/work' : null),
    exportAll: vi.fn(() => ({})),
    resolveItemRef: vi.fn((ref: string) => {
      const item = planManager.getItem(ref);
      return item ? { status: 'found' as const, item } : { status: 'missing' as const };
    }),
    setState: vi.fn(),
    getHandovers: () => ({}),
    pruneClaimsForPlan: vi.fn(),
    claimPlan: vi.fn((id: string, sessionId: string) => {
      const direct = planManager.getItem(id);
      const resolved = direct ? null : planManager.resolveItemRef(id);
      const plan = direct ?? (resolved?.status === 'found' ? resolved.item : undefined);
      if (plan && typeof plan === 'object') {
        const claims = Array.isArray((plan as any).sessionClaims) ? (plan as any).sessionClaims : [];
        if (!claims.some((claim: any) => claim.sessionId === sessionId)) {
          (plan as any).sessionClaims = [...claims, { sessionId, claimedAt: 10 }];
        }
        (plan as any).sessionId = (plan as any).sessionClaims[0]?.sessionId ?? sessionId;
      }
      return true;
    }),
  };
  const configLoader = {
    getWorkingDirectories: vi.fn(() => [{ name: 'Helm', path: '/work' }]),
    getCliTypes: vi.fn(() => [] as string[]),
    getCliTypeEntry: vi.fn(() => ({})),
    getCliTypeLabel: vi.fn((ref: string) => ref),
    resolveCliType: vi.fn((ref: string) => {
      const config = configLoader.getCliTypeEntry();
      return config ? { id: ref, config } : null;
    }),
    getAllCliTypes: vi.fn(() => []),
    getCliTypeConfig: vi.fn(() => ({})),
    getMcpConfig: vi.fn(() => ({ enabled: true, port: 47373, authToken: 'helm-token' })),
  };

  const service = new HelmControlService(
    planManager as unknown as import('../src/session/plan-manager.js').PlanManager,
    sessionManager as unknown as import('../src/session/manager.js').SessionManager,
    ptyManager as unknown as import('../src/session/pty-manager.js').PtyManager,
    configLoader as unknown as import('../src/config/loader.js').ConfigLoader,
    unusedPlanAttachmentManager(),
    schedulerManager as unknown as import('../src/session/scheduled-task-manager.js').ScheduledTaskManager | undefined,
  );

  return { service, ptyManager, sessionManager, configLoader, planManager, schedulerManager };
}

describe('HelmControlService.sendTextToSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws when PTY is not running', async () => {
    const { service, ptyManager } = makeService();
    (ptyManager.has as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await expect(service.sendTextToSession('s1', 'hello')).rejects.toThrow('Session PTY is not running: s1');
  });

  it('throws when the sender is anonymous or the receiver itself', async () => {
    const { service } = makeService();
    for (const sender of [undefined, { senderSessionId: 'sid' }]) {
      await expect(service.sendTextToSession('s1', 'hello', sender)).rejects.toThrow('senderSessionId and senderSessionName are required');
    }
    await expect(
      service.sendTextToSession('s1', 'hello', { senderSessionId: 's1', senderSessionName: 'Same' }),
    ).rejects.toThrow('Cannot send a message from a session to itself — sender and receiver must be different sessions');
  });

  it('resolves an exact session id before a name, so a name cannot shadow an id', async () => {
    const { service, ptyManager, sessionManager } = makeService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 'codex-1', name: 'potato-4', cliType: 'codex' },
      { id: 'potato-4', name: 'potato', cliType: 'claude-code' },
    ]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockImplementation((ref: string) => {
      if (ref === 'codex-1') return { id: 'codex-1', name: 'potato-4', cliType: 'codex' };
      if (ref === 'potato-4') return { id: 'potato-4', name: 'potato', cliType: 'claude-code' };
      return null;
    });

    const result = await service.sendTextToSession('potato-4', 'hello potato', {
      senderSessionId: 'sender',
      senderSessionName: 'Sender',
    });

    expect(result.ok).toBe(true);
    expect(ptyManager.deliverText).toHaveBeenCalledWith('potato-4', expect.stringContaining('hello potato'), expect.anything());
  });

  it('rejects ambiguous session names when no id matches', async () => {
    const { service, sessionManager } = makeService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 'first', name: 'potato', cliType: 'claude-code' },
      { id: 'second', name: 'potato', cliType: 'codex' },
    ]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue(null);

    await expect(
      service.sendTextToSession('potato', 'hello', { senderSessionId: 'sender', senderSessionName: 'Sender' }),
    ).rejects.toThrow('Multiple sessions found with name: potato. Use sessionId instead.');
  });
});

describe('HelmControlService directory validation', () => {
  it('createPlan rejects unconfigured dirPath', () => {
    const { service } = makeService();
    expect(() => service.createPlan('/unconfigured', 'Title', 'Desc')).toThrow('not configured in Helm');
  });
});

describe('HelmControlService.spawnCli', () => {
  it('injects Helm-managed environment variables into spawned CLI sessions', () => {
    const { service, ptyManager, configLoader } = makeService();
    (configLoader.getCliTypeEntry as ReturnType<typeof vi.fn>).mockReturnValue({
      name: 'Claude Code',
      spawnCommand: 'claude',
      env: [{ name: 'EXTRA_FLAG', value: 'enabled' }],
    });

    service.spawnCli('claude-code', '/work', 'Claude');

    expect(ptyManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({
          EXTRA_FLAG: 'enabled',
          HELM_MCP_TOKEN: expect.any(String),
          HELM_SESSION_ID: expect.any(String),
          HELM_SESSION_NAME: 'Claude',
        }),
      }),
    );
    const env = (ptyManager.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
    expect(parseSessionAuthToken('helm-token', env.HELM_MCP_TOKEN)).toEqual({
      sessionId: env.HELM_SESSION_ID,
      sessionName: 'Claude',
    });
  });

  // MCP clients put HELM_SESSION_NAME straight into a request header, and an em
  // dash in the name made `claude mcp add` reject the entire Helm server.
  it('exports a header-safe HELM_SESSION_NAME', () => {
    const { service, ptyManager, configLoader } = makeService();
    (configLoader.getCliTypeEntry as ReturnType<typeof vi.fn>).mockReturnValue({
      name: 'Claude Code',
      spawnCommand: 'claude',
    });

    service.spawnCli('claude-code', '/work', 'Windows verify — artifacts');

    const env = (ptyManager.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
    expect(env.HELM_SESSION_NAME).toBe('Windows verify - artifacts');
  });

  describe('initialPrompt scheduling', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('sends configured initialPrompt sequences to PTY after delay', async () => {
      const { service, ptyManager, configLoader } = makeService();
      (configLoader.getCliTypeEntry as ReturnType<typeof vi.fn>).mockReturnValue({
        name: 'Claude Code',
        spawnCommand: 'claude',
        initialPrompt: [{ label: 'hello', sequence: 'Hello world{Enter}' }],
        initialPromptDelay: 1000,
      });

      service.spawnCli('claude-code', '/work', 'Claude');
      expect(ptyManager.write).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      await vi.runAllTimersAsync();

      expect(ptyManager.deliverText).toHaveBeenCalledWith(
        expect.any(String),
        'Hello world', expect.anything(),
      );
      expect(ptyManager.deliverText).toHaveBeenCalledWith(expect.any(String), '', expect.objectContaining({ submitSuffix: '\r' }));
    });
  });

  it('sets the explicit working plan for a session and reassigns a startable plan', () => {
    const { service, sessionManager } = makeService();
    const planManager = (service as any).planManager;
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1',
      name: 'Claude',
      cliType: 'claude-code',
      workingDir: '/work',
    });
    (planManager.getItem as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'plan-1',
      dirPath: '/work',
      title: 'Auth refactor',
      description: 'Desc',
      status: 'ready',
    });
    (planManager.setState as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'plan-1',
      dirPath: '/work',
      title: 'Auth refactor',
      description: 'Desc',
      status: 'coding',
      sessionId: 's1',
    });

    const result = service.claimSessionPlan('s1', 'plan-1');

    expect(planManager.setState).toHaveBeenCalledWith('plan-1', 'coding');
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', { currentPlanId: 'plan-1' });
    expect(result).toMatchObject({ ok: true, members: [{ id: 's1', name: 'Claude', lead: true }], memberCount: 1 });
  });

  // normalizeProjectPath lowercases paths only on win32, so case-insensitive
  // directory matching is genuinely Windows-only behavior — gate it there and
  // assert the case-sensitive Unix equivalent separately below.
  it.runIf(process.platform === 'win32')('matches Windows session and plan directories case-insensitively when setting the working plan', () => {
    const { service, sessionManager } = makeService();
    const planManager = (service as any).planManager;
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1',
      name: 'Claude',
      cliType: 'claude-code',
      workingDir: 'X:\\coding\\gamepad-cli-hub',
    });
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({
      status: 'found',
      item: {
        id: 'plan-1',
        dirPath: 'x:\\coding\\gamepad-cli-hub',
        title: 'Lowercase drive',
        description: 'Desc',
        status: 'ready',
      },
    });
    (planManager.setState as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'plan-1',
      dirPath: 'x:\\coding\\gamepad-cli-hub',
      title: 'Lowercase drive',
      description: 'Desc',
      status: 'coding',
      sessionId: 's1',
    });

    const result = service.claimSessionPlan('s1', 'plan-1');

    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', { currentPlanId: 'plan-1' });
    expect(result).toMatchObject({ ok: true, members: [{ id: 's1', name: 'Claude', lead: true }], memberCount: 1 });
  });

  // Unix counterpart of the win32-gated test above: paths are case-sensitive on
  // Unix, so an exact-case match succeeds while a case-variant directory is rejected.
  it.runIf(process.platform !== 'win32')('matches Unix session and plan directories case-sensitively when setting the working plan', () => {
    const { service, sessionManager } = makeService();
    const planManager = (service as any).planManager;
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1',
      name: 'Claude',
      cliType: 'claude-code',
      workingDir: '/coding/gamepad-cli-hub',
    });
    const plan = {
      id: 'plan-1',
      dirPath: '/coding/gamepad-cli-hub',
      title: 'Exact case',
      description: 'Desc',
      status: 'ready',
    };
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({ status: 'found', item: plan });
    (planManager.setState as ReturnType<typeof vi.fn>).mockReturnValue({ ...plan, status: 'coding', sessionId: 's1' });

    const result = service.claimSessionPlan('s1', 'plan-1');

    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', { currentPlanId: 'plan-1' });
    expect(result).toMatchObject({ ok: true });

    // A case-variant plan directory must NOT match on case-sensitive Unix paths.
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({
      status: 'found',
      item: { ...plan, dirPath: '/Coding/Gamepad-CLI-Hub' },
    });
    expect(() => service.claimSessionPlan('s1', 'plan-1')).toThrow('does not belong to session project');
  });

  it('lets a session in any directory of the plan project claim it (worktree regression)', () => {
    const { service, sessionManager, planManager } = makeService();
    planManager.getProjectIdForDirectory.mockImplementation((dirPath: string) =>
      dirPath === '/work' || dirPath === '/work-worktree' ? 'project-1' : null);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1', name: 'Claude', cliType: 'claude-code', workingDir: '/work-worktree',
    });
    const plan = { id: 'plan-1', dirPath: '/work', title: 'T', description: 'D', status: 'coding' };
    planManager.resolveItemRef.mockReturnValue({ status: 'found', item: plan } as any);

    expect(service.claimSessionPlan('s1', 'plan-1')).toMatchObject({ ok: true, members: [{ id: 's1', name: 'Claude', lead: true }], memberCount: 1 });

    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1', name: 'Claude', cliType: 'claude-code', workingDir: '/elsewhere',
    });
    expect(() => service.claimSessionPlan('s1', 'plan-1')).toThrow('does not belong to session project');
  });

  it('reports ambiguous P-id references clearly', () => {
    const { service, sessionManager } = makeService();
    const planManager = (service as any).planManager;
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1',
      name: 'Claude',
      cliType: 'claude-code',
      workingDir: '/work',
    });
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({
      status: 'ambiguous',
      matches: [
        { id: 'a', humanId: 'P-0042', dirPath: '/work' },
        { id: 'b', humanId: 'P-0042', dirPath: '/other' },
      ],
    });

    expect(() => service.claimSessionPlan('s1', 'P-0042')).toThrow('Plan reference is ambiguous: P-0042');
  });
});

describe('HelmControlService.getSessionInfo', () => {
  function makeSkillService(
    skillManager: SkillManager,
    projectIdForWork: string | undefined = 'project-1',
    skillAnalyticsManager?: SkillAnalyticsManager,
  ) {
    const { planManager, sessionManager, ptyManager, configLoader } = makeService();
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1',
      name: 'Claude',
      cliType: 'claude-code',
      workingDir: '/work',
    });
    const projectStore = {
      findByPath: vi.fn((path: string) =>
        path === '/work' && projectIdForWork
          ? { id: projectIdForWork, name: 'Project', canonicalPath: '/work' }
          : undefined),
      list: vi.fn(() => []),
    };
    return new HelmControlService(
      planManager as unknown as import('../src/session/plan-manager.js').PlanManager,
      sessionManager as unknown as import('../src/session/manager.js').SessionManager,
      ptyManager as unknown as import('../src/session/pty-manager.js').PtyManager,
      configLoader as unknown as import('../src/config/loader.js').ConfigLoader,
      unusedPlanAttachmentManager(),
      undefined,
      projectStore as any,
      skillManager,
      skillAnalyticsManager,
    );
  }

  it('lists project-scoped and allProjects skills, excludes other-project skills, with type precedence', () => {
    const skillDir = mkdtempSync(join(tmpdir(), 'helm-skills-service-'));
    try {
      const skillManager = new SkillManager(join(skillDir, 'skills.yaml'));
      // Same type 'guide' on global + project-1 scoped → project-scoped overrides global for project-1.
      skillManager.create({ name: 'Global Guide', type: 'guide', allProjects: true, body: 'Global' });
      const scoped = skillManager.create({
        name: 'Project Guide',
        type: 'guide',
        allProjects: false,
        projectIds: ['project-1'],
        body: 'Scoped',
      });
      // Distinct type, allProjects → always applicable.
      const allProj = skillManager.create({
        name: 'Everywhere',
        type: 'everywhere',
        allProjects: true,
        body: 'Anywhere',
      });
      // Scoped to a different project → excluded for project-1.
      skillManager.create({
        name: 'Other Project',
        type: 'other',
        allProjects: false,
        projectIds: ['project-2'],
      });

      const service = makeSkillService(skillManager, 'project-1');
      const listed = service.listSkills({}, { sessionId: 's1', sessionName: 'Claude' });
      const names = listed.map((s) => s.name);

      expect(listed.map((s) => s.id)).toContain(scoped.id);
      expect(names).toContain('Everywhere');
      // Type precedence: project-scoped 'guide' overrides the global 'guide'.
      expect(names).not.toContain('Global Guide');
      // Other-project-only skill excluded.
      expect(names).not.toContain('Other Project');
      expect(listed.map((s) => s.id)).toContain(allProj.id);
    } finally {
      rmSync(skillDir, { recursive: true, force: true });
    }
  });

  it('reports review stats and clears reviews while preserving the use count', () => {
    const skillDir = mkdtempSync(join(tmpdir(), 'helm-skills-stats-'));
    try {
      const skillManager = new SkillManager(join(skillDir, 'skills.yaml'));
      const created = skillManager.create({ name: 'Guide', type: 'guide', allProjects: true, body: 'Do the thing' });
      const analytics = new SkillAnalyticsManager(join(skillDir, 'analytics.json'));
      const service = makeSkillService(skillManager, 'project-1', analytics);

      service.submitSkillFeedback(created.id, 1, 'Useless', 'Delete step 3', { sessionId: 's1' });
      service.submitSkillFeedback(created.id, 4, 'Mostly fine', undefined, { sessionId: 's1' });
      service.getSkill(created.id);

      const stats = service.getSkillStats(created.id);
      expect(stats).toMatchObject({ useCount: 1, avgRating: 2.5, reviewCount: 2 });
      expect(stats.reviews.map((r) => r.stars)).toEqual([1, 4]);
      expect(stats.reviews[0]!.improvement).toBe('Delete step 3');
      expect(stats.reviews[0]!.cliName).toBe('Claude');

      const cleared = service.clearSkillReviews(created.id);
      expect(cleared).toMatchObject({ useCount: 1, avgRating: 0, reviewCount: 0 });
      expect(cleared.reviews).toEqual([]);
      expect(service.getSkillStats(created.id).reviewCount).toBe(0);
    } finally {
      rmSync(skillDir, { recursive: true, force: true });
    }
  });
});

describe('HelmControlService.readSessionTerminal', () => {
  it('refuses a session re-reading the same terminal within 5 minutes; the user is never limited', async () => {
    const { service, sessionManager, configLoader } = makeService();
    configLoader.getCliTypeEntry.mockReturnValue({ name: 'claude', provider: 'claude' } as any);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({ id: 's1', name: 'Claude', cliType: 'claude-code', workingDir: '/work' });

    await service.readSessionTerminal('s1', 10, 'both', false, 'fm');
    await expect(service.readSessionTerminal('s1', 10, 'both', false, 'fm')).rejects.toThrow(/Busy polling is discouraged.*Retry in \d+ seconds/);
    await service.readSessionTerminal('s1', 10, 'both');
    await expect(service.readSessionTerminal('s1', 10, 'both')).resolves.toBeTruthy();
  });

  it('limits reads of an API tool (an LLM) but never of a session with no provider (a shell)', async () => {
    const { service, sessionManager, configLoader } = makeService();
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({ id: 's1', name: 'x', cliType: 't', workingDir: '/work' });
    configLoader.getCliTypeEntry.mockReturnValue({ name: 'cmd', provider: null } as any);
    await service.readSessionTerminal('s1', 10, 'both', false, 'fm');
    await expect(service.readSessionTerminal('s1', 10, 'both', false, 'fm')).resolves.toBeTruthy();
    configLoader.getCliTypeEntry.mockReturnValue({ name: 'local', api: { model: 'qwen' } } as any);
    await service.readSessionTerminal('s1', 10, 'both', false, 'sm');
    await expect(service.readSessionTerminal('s1', 10, 'both', false, 'sm')).rejects.toThrow(/Busy polling/);
    // Never mapped (no provider field) is not a shell: an unmapped LLM CLI stays limited.
    configLoader.getCliTypeEntry.mockReturnValue({ name: 'gemini', spawnCommand: 'gemini' } as any);
    await service.readSessionTerminal('s1', 10, 'both', false, 'w');
    await expect(service.readSessionTerminal('s1', 10, 'both', false, 'w')).rejects.toThrow(/Busy polling/);
  });

  it('does not limit reads of a session still starting up (trust prompts: read, answer, reread)', async () => {
    const { service, sessionManager } = makeService();
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({ id: 's1', name: 'Claude', cliType: 'claude-code', workingDir: '/work', createdAt: Date.now() });
    await service.readSessionTerminal('s1', 10, 'both', false, 'creator');
    await expect(service.readSessionTerminal('s1', 10, 'both', false, 'creator')).resolves.toBeTruthy();
  });
});

describe('HelmControlService plan attachments', () => {
  it('reads file from filePath and passes basename + content to attachment manager', () => {
    const { planManager, sessionManager, ptyManager, configLoader } = makeService();
    const plan = { id: 'plan-1', humanId: 'P-0001', dirPath: '/work', title: 'Task', description: 'Desc', status: 'ready' };
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({ status: 'found', item: plan });
    const attachmentManager = {
      list: vi.fn(() => []),
      add: vi.fn((_planId: string, input: { filename: string; content: Buffer; contentType?: string }) => ({
        id: 'a1',
        planId: 'plan-1',
        filename: input.filename,
        sizeBytes: input.content.byteLength,
        relativePath: 'plan-1/a1.txt',
        createdAt: 1,
        updatedAt: 1,
      })),
      delete: vi.fn(() => true),
      getToTempFile: vi.fn(),
      deletePlanAttachments: vi.fn(),
    };
    const service = new HelmControlService(
      planManager as unknown as import('../src/session/plan-manager.js').PlanManager,
      sessionManager as unknown as import('../src/session/manager.js').SessionManager,
      ptyManager as unknown as import('../src/session/pty-manager.js').PtyManager,
      configLoader as unknown as import('../src/config/loader.js').ConfigLoader,
      attachmentManager as any,
    );

    const tempDir = mkdtempSync(join(tmpdir(), 'helm-att-'));
    const tmpFile = join(tempDir, 'note.txt');
    writeFileSync(tmpFile, 'hello world');
    try {
      const attachment = service.addPlanAttachment('P-0001', {
        filePath: tmpFile,
        contentType: 'text/plain',
      });

      expect(attachmentManager.add).toHaveBeenCalledWith('plan-1', {
        filename: 'note.txt',
        content: Buffer.from('hello world'),
        contentType: 'text/plain',
      });
      expect(attachment.id).toBe('a1');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects contentBase64 input with clear error', () => {
    const { planManager, sessionManager, ptyManager, configLoader } = makeService();
    const plan = { id: 'plan-1', humanId: 'P-0001', dirPath: '/work', title: 'Task', description: 'Desc', status: 'ready' };
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({ status: 'found', item: plan });
    const attachmentManager = {
      list: vi.fn(() => []), add: vi.fn(), delete: vi.fn(() => true),
      getToTempFile: vi.fn(), deletePlanAttachments: vi.fn(),
    };
    const service = new HelmControlService(
      planManager as any, sessionManager as any, ptyManager as any, configLoader as any, attachmentManager as any,
    );

    expect(() => service.addPlanAttachment('P-0001', {
      filePath: '/some/file.txt',
      contentBase64: Buffer.from('hello').toString('base64'),
    } as any)).toThrow('contentBase64 is no longer accepted');
  });

  it('rejects relative filePath', () => {
    const { planManager, sessionManager, ptyManager, configLoader } = makeService();
    const plan = { id: 'plan-1', humanId: 'P-0001', dirPath: '/work', title: 'Task', description: 'Desc', status: 'ready' };
    (planManager.resolveItemRef as ReturnType<typeof vi.fn>).mockReturnValue({ status: 'found', item: plan });
    const attachmentManager = {
      list: vi.fn(() => []), add: vi.fn(), delete: vi.fn(() => true),
      getToTempFile: vi.fn(), deletePlanAttachments: vi.fn(),
    };
    const service = new HelmControlService(
      planManager as any, sessionManager as any, ptyManager as any, configLoader as any, attachmentManager as any,
    );

    expect(() => service.addPlanAttachment('P-0001', {
      filePath: 'relative/file.txt',
    })).toThrow('absolute path');
  });
});

describe('HelmControlService chat', () => {
  it('routes chat by session ID only, never by name', async () => {
    const { service, sessionManager } = makeService();
    // getSession resolves the UUID only; a session name does not resolve to a session.
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockImplementation((ref: string) =>
      ref === 's1' ? { id: 's1', name: 'dup-name', cliType: 'claude-code', workingDir: '/work' } : undefined,
    );
    const sent: ChatOutboundMessage[] = [];
    const broker = new ChatBroker();
    broker.register({
      provider: 'recorder',
      isAvailable: () => true,
      sendToSession: async message => { sent.push(message); return { sent: true }; },
    });
    service.setChatBroker(broker);

    const byId = await service.sendChat('s1', 'by id');
    expect(byId.sent).toBe(true);
    expect(sent).toEqual([{ sessionId: 's1', text: 'by id' }]);

    // Passing a name must NOT route anywhere — it is rejected, never resolved.
    const byName = await service.sendChat('dup-name', 'by name');
    expect(byName.sent).toBe(false);
    expect(byName.reason).toContain('not found by ID');
  });
});

describe('HelmControlService LLM notifications', () => {
  it('resolves a unique session name and rejects ambiguous names', () => {
    const { service, sessionManager } = makeService();
    const notificationManager = {
      notifyLlmDirected: vi.fn(() => 'bubble'),
      getAppVisibilityDetails: vi.fn(() => ({ visibility: 'hidden', screenLocked: false, activeSessionId: null })),
    };
    service.setNotificationManager(notificationManager as any);

    expect(service.notifyUser('Claude', 'Done', 'The task is complete.')).toEqual({ delivered: 'bubble' });
    expect(notificationManager.notifyLlmDirected).toHaveBeenCalledWith('s1', 'Done', 'The task is complete.');

    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', name: 'Claude', cliType: 'claude-code' },
      { id: 's2', name: 'Claude', cliType: 'claude-code' },
    ]);
    expect(() => service.notifyUser('Claude', 'Need input', 'Choose one.')).toThrow(
      'Multiple sessions found with name: Claude. Use sessionId instead.',
    );
  });
});

describe('HelmControlService.closeSession', async () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('continues if ptyManager.kill() throws an error', async () => {
    const { service, ptyManager, sessionManager } = makeService();
    const killError = new Error('PTY kill failed');
    (ptyManager.kill as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw killError;
    });
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 's1',
      name: 'Claude',
      cliType: 'claude-code',
    });

    const result = await service.closeSession('s1');

    expect(sessionManager.removeSession).toHaveBeenCalledWith('s1', { skipCloseGuard: true });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to kill PTY for session s1:'),
    );
    expect(result).toEqual({ ok: true });
  });
});

describe('HelmControlService.restartHelm', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves sessions by default so they resume after relaunch', () => {
    const { service, ptyManager, sessionManager } = makeService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', name: 'One', cliType: 'claude-code' },
      { id: 's2', name: 'Two', cliType: 'codex' },
    ]);
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(service.restartHelm()).toEqual({ sessionsClosed: 0, resume: true });
    expect(ptyManager.kill).not.toHaveBeenCalled();
    expect(sessionManager.removeSession).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('closes all sessions, emits restart-requested, and returns the closed count when resume is false', () => {
    const { service, ptyManager, sessionManager } = makeService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', name: 'One', cliType: 'claude-code' },
      { id: 's2', name: 'Two', cliType: 'codex' },
      { id: 's3', name: 'Three', cliType: 'copilot' },
    ]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
      id,
      name: id,
      cliType: 'claude-code',
    }));
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(service.restartHelm(false)).toEqual({ sessionsClosed: 3, resume: false });
    expect(ptyManager.kill).toHaveBeenCalledWith('s1');
    expect(ptyManager.kill).toHaveBeenCalledWith('s2');
    expect(ptyManager.kill).toHaveBeenCalledWith('s3');
    expect(sessionManager.removeSession).toHaveBeenCalledTimes(3);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('continues closing sessions when one close fails', () => {
    const { service, ptyManager, sessionManager } = makeService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', name: 'One', cliType: 'claude-code' },
      { id: 'missing', name: 'Missing', cliType: 'codex' },
      { id: 's3', name: 'Three', cliType: 'copilot' },
    ]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockImplementation((id: string) => (
      id === 'missing' ? null : { id, name: id, cliType: 'claude-code' }
    ));
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(service.restartHelm(false)).toEqual({ sessionsClosed: 2, resume: false });
    expect(ptyManager.kill).toHaveBeenCalledWith('s1');
    expect(ptyManager.kill).toHaveBeenCalledWith('s3');
    expect(sessionManager.removeSession).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to close session missing during restart'));
  });

  it('creates a one-shot direct self-resume task before emitting restart-requested when a resumePrompt is given', () => {
    const schedulerManager = { on: vi.fn(), listTasks: () => [], createTask: vi.fn((_params: unknown) => ({ id: 'task-1' })) };
    const { service, sessionManager } = makeService(schedulerManager);
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'caller-1',
      name: 'Caller',
      cliType: 'claude-code',
      workingDir: '/work',
    });
    const listener = vi.fn();
    service.on('restart-requested', listener);

    const before = Date.now();
    const result = service.restartHelm(true, { callerSessionId: 'caller-1', resumePrompt: 'Continue the deploy.' });

    expect(result).toEqual({ sessionsClosed: 0, resume: true, resumeTaskId: 'task-1' });
    expect(schedulerManager.createTask).toHaveBeenCalledTimes(1);
    const params = schedulerManager.createTask.mock.calls[0][0] as Record<string, unknown>;
    expect(params).toMatchObject({
      title: 'Restart self-resume',
      initialPrompt: 'Continue the deploy.',
      cliType: '',
      dirPath: '/work',
      mode: 'direct',
      targetSessionId: 'caller-1',
    });
    const fireAt = new Date(params.scheduledTime as string).getTime();
    expect(fireAt).toBeGreaterThanOrEqual(before + 90_000);
    expect(fireAt).toBeLessThanOrEqual(Date.now() + 150_000);
    // The task must exist before the restart cuts the process down.
    expect(schedulerManager.createTask.mock.invocationCallOrder[0]).toBeLessThan(listener.mock.invocationCallOrder[0]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('rejects a resumePrompt when the caller session cannot be found, before restarting', () => {
    const schedulerManager = { on: vi.fn(), listTasks: () => [], createTask: vi.fn() };
    const { service, sessionManager } = makeService(schedulerManager);
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(() => service.restartHelm(true, { callerSessionId: 'ghost', resumePrompt: 'Continue.' }))
      .toThrow('Session not found: ghost');
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects a resumePrompt when the scheduler is unavailable, before restarting', () => {
    const { service, sessionManager } = makeService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'caller-1', name: 'Caller', cliType: 'claude-code', workingDir: '/work',
    });
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(() => service.restartHelm(true, { callerSessionId: 'caller-1', resumePrompt: 'Continue.' }))
      .toThrow('Scheduler is not available');
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('HelmControlService.restartHelmGated (helm_restart two-phase gate)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A real ArtifactManager — the ownership rule under test is production code. */
  function makeGatedService(schedulerManager?: { createTask: ReturnType<typeof vi.fn> }) {
    const made = makeService(schedulerManager);
    made.service.setArtifactManager(new ArtifactManager());
    return made;
  }

  it('phase 1 — no handoverArtifactId always refuses, teaching the ritual, and never restarts', () => {
    const { service, sessionManager } = makeGatedService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(() => service.restartHelmGated('caller-1', undefined))
      .toThrow(/session_send_text[\s\S]*artifact_create[\s\S]*handoverArtifactId/);
    expect(listener).not.toHaveBeenCalled();
  });

  it('phase 2 — a valid caller-owned artifact restarts and its content becomes the self-resume prompt', () => {
    const schedulerManager = { on: vi.fn(), listTasks: () => [], createTask: vi.fn((_params: unknown) => ({ id: 'task-1' })) };
    const { service, sessionManager } = makeGatedService(schedulerManager);
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'caller-1', name: 'Caller', cliType: 'claude-code', workingDir: '/work',
    });
    const artifact = service.createArtifact('caller-1', 'Restart handover', 'markdown', 'Continue the deploy.');
    const listener = vi.fn();
    service.on('restart-requested', listener);

    const result = service.restartHelmGated('caller-1', artifact.id);

    expect(result).toEqual({ sessionsClosed: 0, resume: true, resumeTaskId: 'task-1' });
    const params = schedulerManager.createTask.mock.calls[0][0] as Record<string, unknown>;
    expect(params.initialPrompt).toBe('Continue the deploy.');
    expect(params.targetSessionId).toBe('caller-1');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('phase 2 — an unknown artifact id fails without restarting', () => {
    const { service, sessionManager } = makeGatedService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(() => service.restartHelmGated('caller-1', 'art-ghost'))
      .toThrow('Artifact not found: art-ghost');
    expect(listener).not.toHaveBeenCalled();
  });

  it('phase 2 — an artifact owned by another session answers not-found, without restarting', () => {
    const { service, sessionManager } = makeGatedService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([]);
    const artifact = service.createArtifact('other-session', 'Their handover', 'markdown', 'none of your business');
    const listener = vi.fn();
    service.on('restart-requested', listener);

    // Same message as a missing id — no cross-session existence leak.
    expect(() => service.restartHelmGated('caller-1', artifact.id))
      .toThrow(`Artifact not found: ${artifact.id}`);
    expect(listener).not.toHaveBeenCalled();
  });

  it('resume:false with a locked session refuses — absorbed force-restart behaviour', () => {
    const { service, sessionManager } = makeGatedService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's1', name: 'Locked One', cliType: 'claude-code', locked: true },
    ]);
    const artifact = service.createArtifact('caller-1', 'Restart handover', 'markdown', 'Force it.');
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(() => service.restartHelmGated('caller-1', artifact.id, false))
      .toThrow('Cannot force-restart while locked sessions exist');
    expect(listener).not.toHaveBeenCalled();
  });

  it('resume:false proceeds past the locked operator, leaving it open to resume next launch', () => {
    const { service, sessionManager } = makeGatedService();
    (sessionManager.getAllSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 'op', name: 'Helm', cliType: 'claude-code', locked: true, role: 'operator' },
    ]);
    const artifact = service.createArtifact('caller-1', 'Restart handover', 'markdown', 'Force it.');
    const listener = vi.fn();
    service.on('restart-requested', listener);

    expect(service.restartHelmGated('caller-1', artifact.id, false)).toMatchObject({ sessionsClosed: 0 });
    expect(listener).toHaveBeenCalled();
  });
});

describe('HelmControlService.sendTextToSession — helmPreambleForInterSession toggle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sendTextToSession preamble=false respects text content exactly', async () => {
    const { service, ptyManager, configLoader } = makeService();
    (configLoader.getCliTypeEntry as ReturnType<typeof vi.fn>).mockReturnValue({
      helmPreambleForInterSession: false,
    });

    const multilineText = 'Line 1\nLine 2\nSpecial chars: $, %, &, @';
    const result = await service.sendTextToSession('s1', multilineText, {
      senderSessionId: 'sender1',
      senderSessionName: 'Sender',
    });

    expect(result.preambleUsed).toBe(false);
    const deliverCall = (ptyManager.deliverText as ReturnType<typeof vi.fn>).mock.calls[0];
    const message = deliverCall[1] as string;
    // Submit suffix is now sent via ptyManager.deliverText with submitSuffix option
    expect(message).toBe(multilineText);
    expect(ptyManager.deliverText).toHaveBeenCalledWith('s1', '', expect.objectContaining({ submitSuffix: '\r' }));
  });

  it('sendTextToSession preamble=true includes sender info in envelope', async () => {
    const { service, ptyManager, configLoader } = makeService();
    (configLoader.getCliTypeEntry as ReturnType<typeof vi.fn>).mockReturnValue({
      helmPreambleForInterSession: true,
    });

    await service.sendTextToSession('s1', 'test', {
      senderSessionId: 'agent-1',
      senderSessionName: 'Research Agent',
      expectsResponse: true,
    });

    const deliverCall = (ptyManager.deliverText as ReturnType<typeof vi.fn>).mock.calls[0];
    const message = deliverCall[1] as string;
    const envelopeMatch = message.match(/^\[HELM_MSG[^\]]*\](\{[^\n}]*\})/);
    expect(envelopeMatch).toBeTruthy();
    const envelope = JSON.parse(envelopeMatch![1]);
    expect(envelope.fromSessionId).toBe('agent-1');
    expect(envelope.fromSessionName).toBe('Research Agent');
    expect(envelope.expectsResponse).toBe(true);
  });
});

// =============================================================================
// parseSubmitSuffix — escape sequence parsing for submit behavior
// =============================================================================

describe('parseSubmitSuffix', () => {
  describe('edge cases', () => {
    it('differentiates between \\r and \\r\\n', () => {
      const cr = parseSubmitSuffix('\\r');
      const crlf = parseSubmitSuffix('\\r\\n');
      expect(cr).not.toBe(crlf);
      expect(cr).toBe('\r');
      expect(crlf).toBe('\r\n');
    });
  });

  describe('integration with sendTextToSession', () => {
    it('parseSubmitSuffix is used by sendTextToSession to determine submit behavior', async () => {
      const { service, ptyManager, configLoader } = makeService();
      (configLoader.getCliTypeEntry as ReturnType<typeof vi.fn>).mockReturnValue({
        submitSuffix: '\\n',
      });

      await service.sendTextToSession('s1', 'command', {
        senderSessionId: 'sender1',
        senderSessionName: 'Sender',
      });

      // Should have called ptyManager.deliverText with LF (\n) as the submit suffix, not CR (\r)
      expect(ptyManager.deliverText).toHaveBeenCalledWith('s1', expect.stringContaining('command'), expect.anything());
      expect(ptyManager.deliverText).toHaveBeenCalledWith('s1', '', expect.objectContaining({ submitSuffix: '\n' }));
    });
  });
});

describe('HelmControlService artifact session ownership', () => {
  it('cleans matching chat history after deleting a stored artifact attachment', async () => {
    const { ArtifactAttachmentManager } = await import('../src/session/artifact-attachment-manager.js');
    const { service } = makeService();
    const directory = mkdtempSync(join(tmpdir(), 'helm-delete-chat-image-'));
    try {
      const attachments = new ArtifactAttachmentManager(directory);
      service.setArtifactManager(new ArtifactManager(), attachments);
      const artifact = service.createArtifact('sessA', 'Chat files', 'markdown', '');
      const attachment = attachments.add(artifact.id, {
        filename: 'result.png', content: Buffer.from('image'), contentType: 'image/png',
      });
      const deleted = vi.fn();
      service.setArtifactAttachmentDeletedHandler(deleted);

      expect(service.deleteArtifactAttachment('sessA', artifact.id, attachment.id)).toEqual({
        artifactId: artifact.id, attachmentId: attachment.id, deleted: true,
      });
      expect(attachments.get(artifact.id, attachment.id)).toBeNull();
      expect(deleted).toHaveBeenCalledWith('sessA', artifact.id, attachment.id);
      expect(service.deleteArtifactAttachment('sessA', artifact.id, attachment.id).deleted).toBe(false);
      expect(deleted).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('blocks a session from reading, updating, revealing, or deleting another session\'s artifact', async () => {
    const { ArtifactManager } = await import('../src/session/artifact-manager.js');
    const { service } = makeService();
    const artifacts = new ArtifactManager();
    service.setArtifactManager(artifacts);

    // Session A owns an artifact; session B must not touch it by id.
    const owned = service.createArtifact('sessA', 'Report', 'markdown', 'v1 body');

    // Owner still works.
    expect(service.getArtifact('sessA', owned.id).id).toBe(owned.id);
    expect(service.updateArtifact('sessA', owned.id, 'v2 body').versions).toHaveLength(2);

    // Cross-session access is denied with an existence-preserving "not found".
    expect(() => service.getArtifact('sessB', owned.id)).toThrow('Artifact not found');
    expect(() => service.updateArtifact('sessB', owned.id, 'hijack')).toThrow('Artifact not found');
    expect(() => service.showArtifact('sessB', owned.id)).toThrow('Artifact not found');
    expect(() => service.deleteArtifact('sessB', owned.id)).toThrow('Artifact not found');

    // The artifact was never mutated by the rejected calls.
    expect(service.getArtifact('sessA', owned.id).versions).toHaveLength(2);
  });
});

describe('HelmControlService artifact title revision', () => {
  async function setup() {
    const { ArtifactManager } = await import('../src/session/artifact-manager.js');
    const { ArtifactAttachmentManager } = await import('../src/session/artifact-attachment-manager.js');
    const { service } = makeService();
    service.setArtifactManager(new ArtifactManager(), new ArtifactAttachmentManager(mkdtempSync(join(tmpdir(), 'helm-empty-artifacts-'))));
    const created = service.createArtifact('sessA', 'Old', 'markdown', 'v1 body');
    return { service, id: created.id };
  }

  it('renames with a new version and keeps prior versions', async () => {
    const { service, id } = await setup();
    const updated = service.updateArtifact('sessA', id, 'v2 body', '  New  ');
    expect(updated.title).toBe('New');
    expect(updated.versions.map(v => v.content)).toEqual(['v1 body', 'v2 body']);
  });

  it('rejects a blank title without mutating the artifact', async () => {
    const { service, id } = await setup();
    expect(() => service.updateArtifact('sessA', id, 'v2 body', '   ')).toThrow('title must not be blank');
    const after = service.getArtifact('sessA', id);
    expect(after.title).toBe('Old');
    expect(after.versions).toHaveLength(1);
  });
});
