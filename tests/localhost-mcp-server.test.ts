import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HelmControlService } from '../src/mcp/helm-control-service.js';
import { LocalhostMcpServer } from '../src/mcp/localhost-mcp-server.js';
import { mintSessionAuthToken } from '../src/mcp/session-auth.js';
import { initializeMainProcessAdminGuard } from '../src/electron/ipc/admin-guard.js';

/** The tool payload: compact JSON on the first line of the text content (a reminder may follow). */
function toolPayload(json: any): any {
  return JSON.parse(json.result.content[0].text.split('\n\n')[0]);
}

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function makeService(): HelmControlService {
  return {
    listClis: vi.fn(() => [{ cliType: 'codex', name: 'codex', command: 'codex', supportsResume: false, supportedDirPaths: ['X:\\coding\\gamepad-cli-hub'] }]),
    listSkills: vi.fn(() => [{ id: 'skill-1', name: 'Review', triggerCondition: 'Use for reviews' }]),
    getSkill: vi.fn((id: string) => ({ id, name: 'Review', description: 'Use for reviews', body: 'Check the diff', aiAmendable: false, allProjects: true, projectIds: [] })),
    createSkill: vi.fn((input: Record<string, unknown>) => ({ id: 'skill-created', description: '', body: '', aiAmendable: false, allProjects: true, projectIds: [], ...input })),
    updateSkill: vi.fn((id: string, updates: Record<string, unknown>) => ({ id, name: 'Review', description: 'Use for reviews', body: 'Check the diff', aiAmendable: true, allProjects: true, projectIds: [], ...updates })),
    resolveSkill: vi.fn((type: string, _filter?: { projectId?: string; dirPath?: string }) => ({
      id: 'resolved-1',
      name: 'System Guide',
      description: 'Built-in guide',
      body: 'System guide body',
      type,
      source: 'system',
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
    })),
    submitSkillFeedback: vi.fn((_id: string, _stars: number, _summary: string, _improvement?: string) => ({ received: true })),
    getSkillStats: vi.fn(() => ({
      useCount: 7,
      avgRating: 2.5,
      reviewCount: 2,
      reviews: [
        { stars: 1, summary: 'Did nothing useful', improvement: 'Drop step 3', cliName: 'codex-a', cliType: 'codex', timestamp: '2026-01-01T00:00:00.000Z' },
        { stars: 4, summary: 'Mostly worked', cliName: 'claude-b', cliType: 'claude', timestamp: '2026-01-02T00:00:00.000Z' },
      ],
    })),
    clearSkillReviews: vi.fn(() => ({ useCount: 7, avgRating: 0, reviewCount: 0, reviews: [] })),
    deleteSkill: vi.fn(() => true),
    listDirectories: vi.fn(() => [{ dirPath: 'X:\\coding\\gamepad-cli-hub', name: 'Helm', source: ['config', 'plans'], planCount: 8, sessionCount: 0 }]),
    listPlans: vi.fn((dirPath: string) => [{ id: 'p1', dirPath, title: 'Task', description: 'Desc', status: 'ready' }]),
    plansSummary: vi.fn(() => [{ id: 'p1', humanId: 'P-0001', title: 'Task', status: 'ready', blockedBy: [], blocks: [] }]),
    getPlan: vi.fn((id: string) => ({
      id,
      dirPath: '/proj',
      title: 'Task',
      description: 'Desc',
      status: 'ready',
      sequenceId: 'seq-1',
    })),
    getPlanSequence: vi.fn((id: string) => ({ id, dirPath: '/proj', title: 'Sequence', missionStatement: 'Mission', order: 0, createdAt: 1, updatedAt: 1, memberPlanIds: ['p1'], memberHumanIds: ['P-0001'] })),
    createPlan: vi.fn((dirPath: string, title: string, description: string, type?: string) => ({ id: 'created', dirPath, title, description, status: 'ready', ...(type ? { type } : {}) })),
    updatePlan: vi.fn((id: string, updates: { title?: string; description?: string; type?: string | null }) => ({ id, dirPath: '/proj', title: updates.title ?? 'Task', description: updates.description ?? 'Desc', status: 'ready', ...(updates.type ? { type: updates.type } : {}) })),
    deletePlan: vi.fn(() => true),
    completePlan: vi.fn((id: string, _notes?: string) => ({ id, dirPath: '/proj', title: 'Task', description: 'Desc', status: 'done' })),
    setPlanState: vi.fn((id: string, status: string) => ({ id, dirPath: '/proj', title: 'Task', description: 'Desc', status })),
    linkPlans: vi.fn(),
    unlinkPlans: vi.fn(),
    listPlanAttachments: vi.fn(() => [{ id: 'a1', planId: 'p1', filename: 'note.txt', sizeBytes: 5, relativePath: 'p1/a1.txt', createdAt: 1, updatedAt: 1 }]),
    addPlanAttachment: vi.fn((planId: string, input: { filePath: string; contentType?: string }) => {
      const filename = input.filePath.split('/').pop() ?? input.filePath.split('\\').pop() ?? 'file';
      return {
        id: 'a1',
        planId,
        filename,
        ...(input.contentType ? { contentType: input.contentType } : {}),
        sizeBytes: 3,
        relativePath: `${planId}/a1.txt`,
        createdAt: 1,
        updatedAt: 1,
      };
    }),
    deletePlanAttachment: vi.fn(() => true),
    getPlanAttachment: vi.fn((planId: string, attachmentId: string) => ({
      attachment: { id: attachmentId, planId, filename: 'note.txt', sizeBytes: 5, relativePath: `${planId}/${attachmentId}.txt`, createdAt: 1, updatedAt: 1 },
      tempPath: 'C:\\Temp\\helm-attachment-a1-note.txt',
    })),
    exportDirectory: vi.fn((dirPath: string) => ({ dirPath, items: [], dependencies: [] })),
    exportItem: vi.fn((id: string) => ({ item: { id, dirPath: '/proj', title: 'Task', description: 'Desc', status: 'ready' }, dependencies: [] })),
    createSession: vi.fn(async (_caller: string | undefined, p: { cliType: string; dirPath: string; name?: string }) => ({ id: 's2', name: p.name, cliType: p.cliType, workingDir: p.dirPath })),
    listSessions: vi.fn((dirPath?: string, projectId?: string) => [{ id: 's1', name: 'Claude', cliType: 'claude-code', ...(dirPath ? { workingDir: dirPath } : {}), ...(projectId ? { projectId } : {}) }]),
    getSession: vi.fn((sessionId: string) => ({ id: sessionId, name: 'Claude', cliType: 'claude-code' })),
    lookupSession: vi.fn((sessionId: string) => ({ id: sessionId, name: 'Claude' })),
    sendTextToSession: vi.fn(async (sessionRef: string, text: string, _options?: { submit?: boolean; senderSessionId?: string; senderSessionName?: string; expectsResponse?: boolean }) => ({ success: true, sessionId: sessionRef, name: 'Claude' })),
    sendChat: vi.fn(async () => ({ sent: true })),
    sendInputToSession: vi.fn(async (sessionRef: string, _sequence: string, _options?: { senderSessionId?: string; senderSessionName?: string; impliedSubmit?: boolean; verify?: boolean }) => ({ success: true, sessionId: sessionRef, name: 'Claude' })),
    clearSession: vi.fn(async (sessionRef: string, _options: { senderSessionId: string; senderSessionName: string; context?: string }) => ({ ok: true, contextRelayed: false, usedTempFile: false, sessionId: sessionRef })),
    readSessionTerminal: vi.fn((sessionRef: string, lines = 50, mode = 'both') => ({
      sessionId: sessionRef,
      name: 'Claude',
      cliType: 'claude-code',
      requestedLines: lines,
      returnedLines: 1,
      mode,
      ptyRunning: true,
      raw: ['\x1b[32mhello\x1b[0m'],
      stripped: ['hello'],
      lastOutputAt: 1234,
    })),
    claimSessionPlan: vi.fn((sessionRef: string, planId: string) => ({ sessionId: sessionRef, name: 'Claude', planId, planTitle: 'Task', planStatus: 'coding' })),
    notifyUser: vi.fn((sessionRef: string, title: string, content: string) => ({ delivered: 'bubble', sessionRef, title, content })),
    getAppVisibility: vi.fn(() => ({ visibility: 'visible-focused', screenLocked: false, activeSessionId: 's1' })),
    restartHelmGated: vi.fn((_callerSessionId: string, _handoverArtifactId: string | undefined, resume = true) => ({ sessionsClosed: resume ? 0 : 2, resume })),
    createScheduledTask: vi.fn((params: Record<string, unknown>) => ({ id: 'task-1', status: 'pending', ...params })),
    listScheduledTasks: vi.fn(() => [{ id: 'task-1', title: 'Follow up', status: 'pending' }]),
    getScheduledTask: vi.fn((id: string) => ({ id, title: 'Follow up', status: 'pending' })),
    updateScheduledTask: vi.fn((id: string, updates: Record<string, unknown>) => ({ id, title: 'Updated', status: 'pending', ...updates })),
    cancelScheduledTask: vi.fn(() => true),
    deleteScheduledTask: vi.fn(() => true),
    getPlanIdMapping: vi.fn((humanId: string) => ({ uuid: 'p1', humanId: 'P-0001' })),
  } as unknown as HelmControlService;
}

async function rpc(port: number, token: string | null, body: unknown, headers: Record<string, string> = {}) {
  const requestHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...headers,
  };
  if (token !== null) {
    requestHeaders.Authorization = `Bearer ${token}`;
  }
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: requestHeaders,
    body: JSON.stringify(body),
});
}

describe('LocalhostMcpServer', () => {
  const servers: LocalhostMcpServer[] = [];

beforeEach(() => initializeMainProcessAdminGuard({
  isAdmin: profileId => profileId === 'custom-admin',
  getActiveProfileId: () => 'custom-admin',
}));

function adminServer(service: HelmControlService): LocalhostMcpServer {
  return new LocalhostMcpServer(service, {
    token: 'secret-token',
    port: 0,
    resolveCallerServices: () => ({ userProfileId: 'custom-admin', service }),
  });
}

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await server.close();
    }
  });

  it('does not start when HELM_MCP_TOKEN is missing', async () => {
    const server = new LocalhostMcpServer(makeService(), { env: {} });
    servers.push(server);
    await expect(server.start()).resolves.toBe(false);
    expect(server.getAddress()).toBeNull();
  });

  it('retries the same port until it frees (EADDRINUSE resilience)', async () => {
    const blocker = createHttpServer();
    const blockerPort = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as AddressInfo).port));
    });

    const server = new LocalhostMcpServer(makeService(), { token: 'secret-token', port: blockerPort });
    servers.push(server);

    // Free the port mid-flight; a subsequent retry should bind the same port.
    setTimeout(() => blocker.close(), 250);

    await expect(server.start({ attempts: 20, delayMs: 100 })).resolves.toBe(true);
    expect(server.getAddress()!.port).toBe(blockerPort);
  });

  it('close() resolves promptly even with an idle keep-alive connection open', async () => {
    const server = new LocalhostMcpServer(makeService(), { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    // Open a keep-alive connection and leave the socket idle (not closed).
    const agent = new Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: '/mcp', method: 'GET', agent },
        (res) => { res.on('data', () => {}); res.on('end', () => resolve()); },
      );
      req.on('error', reject);
      req.end();
    });

    // Without closeAllConnections() the lingering socket would make this hang.
    await expect(
      Promise.race([
        server.close().then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000)),
      ]),
    ).resolves.toBe('closed');

    agent.destroy();
  });

  it('requires bearer auth', async () => {
    const server = new LocalhostMcpServer(makeService(), { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(response.status).toBe(401);
  });

  it('serves initialize and tools/list requests', async () => {
    const server = new LocalhostMcpServer(makeService(), { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const initResponse = await rpc(port, 'secret-token', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    });
    const initJson = await initResponse.json();
    expect(initJson.result.protocolVersion).toBe('2025-06-18');

    const toolsResponse = await rpc(port, 'secret-token', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const toolsJson = await toolsResponse.json();
    expect(Array.isArray(toolsJson.result.tools)).toBe(true);
    expect(toolsJson.result.tools.some((tool: { name: string }) => tool.name === 'chat_send')).toBe(true);
    expect(toolsJson.result.tools.some((tool: { name: string }) => tool.name === 'plan_list')).toBe(true);
    expect(toolsJson.result.tools.some((tool: { name: string }) => tool.name === 'restart_helm')).toBe(false);
  });

  it('dispatches tool calls into the shared service', async () => {
    const service = makeService();
    const server = adminServer(service);
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, mintSessionAuthToken('secret-token', 's1', 'Claude'), {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: { sessionId: 's1', text: 'hello', senderSessionId: 's1' },
      },
    }, {
      Accept: 'application/json, text/event-stream',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'session_send_text',
    });
    const json = await response.json();
    expect((service.sendTextToSession as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('s1', 'hello', { senderSessionId: 's1', senderSessionName: 'Claude' });
    expect(toolPayload(json)).toEqual({ success: true, sessionId: 's1', name: 'Claude' });

    const restartResponse = await rpc(port, mintSessionAuthToken('secret-token', 'sender-1', 'Session'), {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'helm_restart',
        arguments: { handoverArtifactId: 'art-1' },
      },
    }, {
      Accept: 'application/json, text/event-stream',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'helm_restart',
      'X-Helm-Session-Id': 'sender-1',
    });
    const restartJson = await restartResponse.json();
    // No resume arg → defaults to resume:true (sessions preserved for auto-resume).
    expect((service.restartHelmGated as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sender-1', 'art-1', true);
    expect(toolPayload(restartJson)).toEqual({ sessionsClosed: 0, resume: true });

    const forceResponse = await rpc(port, mintSessionAuthToken('secret-token', 'sender-1', 'Session'), {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'helm_restart',
        arguments: { handoverArtifactId: 'art-1', resume: false },
      },
    }, {
      Accept: 'application/json, text/event-stream',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'helm_restart',
      'X-Helm-Session-Id': 'sender-1',
    });
    const forceJson = await forceResponse.json();
    expect((service.restartHelmGated as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sender-1', 'art-1', false);
    expect(toolPayload(forceJson)).toEqual({ sessionsClosed: 2, resume: false });
  });

  it('rejects helm_restart without a handoverArtifactId — phase 1 teaches the ritual, never restarts', async () => {
    const service = makeService();
    // The server layer's job is coercion + error propagation; the phase-1
    // contract itself is tested against the real service in
    // helm-control-service.test.ts. This mock embodies it.
    (service.restartHelmGated as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (_callerSessionId: string, handoverArtifactId: string | undefined) => {
        if (handoverArtifactId !== undefined) return { sessionsClosed: 0, resume: true };
        throw new Error(
          'helm_restart refused — phase 1 of 2. session_send_text a pointer, artifact_create the handover, ' +
          'then re-call with handoverArtifactId. Nothing has restarted yet.',
        );
      },
    );
    const server = adminServer(service);
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, mintSessionAuthToken('secret-token', 'sender-1', 'Session'), {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'helm_restart',
        arguments: {},
      },
    }, {
      Accept: 'application/json, text/event-stream',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'helm_restart',
      'X-Helm-Session-Id': 'sender-1',
    });
    const json = await response.json();
    expect(json.error.message).toContain('session_send_text');
    expect(json.error.message).toContain('artifact_create');
    expect(json.error.message).toContain('handoverArtifactId');
    // The absent argument must reach the service as undefined, never coerced.
    expect((service.restartHelmGated as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sender-1', undefined, true);
  });

  it('returns explicit errors instead of null structured content for invalid plan transitions', async () => {
    const service = makeService();
    (service.getPlan as unknown as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'p1', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'ready' });
    (service.setPlanState as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('Plan p1 could not be set to blocked'); });

    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, 'secret-token', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'plan_set_state',
        arguments: { uuid: 'p1', status: 'blocked', stateInfo: 'waiting' },
      },
    });
    const json = await response.json();
    expect(json.error.message).toContain('could not be set to blocked');
  });

  it('infers sender info from a trusted session token when explicit sender fields are omitted', async () => {
    const service = makeService();
    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;
    const sessionToken = mintSessionAuthToken('secret-token', 'sender-1', 'Codex Session');

    const response = await rpc(port, sessionToken, {
      jsonrpc: '2.0',
      id: 38.5,
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: { sessionId: 's1', text: 'hello', expectsResponse: true },
      },
    });
    const json = await response.json();
    expect((service.sendTextToSession as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('s1', 'hello', {
      senderSessionId: 'sender-1',
      senderSessionName: 'Codex Session',
      expectsResponse: true,
    });
    expect(toolPayload(json)).toEqual({ success: true, sessionId: 's1', name: 'Claude' });
  });

  it('rejects caller-supplied session identity with the shared bearer token', async () => {
    const service = makeService();
    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, 'secret-token', {
      jsonrpc: '2.0',
      id: 38.6,
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: { sessionId: 's1', text: 'hello', expectsResponse: true },
      },
    }, {
      'X-Helm-Session-Id': 'sender-1',
      'X-Helm-Session-Name': 'Header Session',
    });
    expect(response.status).toBe(401);
    expect(service.sendTextToSession).not.toHaveBeenCalled();

    const blankHeader = await rpc(port, 'secret-token', {
      jsonrpc: '2.0', id: 38.7, method: 'tools/call',
      params: { name: 'session_list', arguments: {} },
    }, { 'X-Helm-Session-Id': '' });
    expect(blankHeader.status).toBe(401);
  });

  it('rejects a signed session token paired with a different session header', async () => {
    const service = makeService();
    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();

    const response = await rpc(server.getAddress()!.port,
      mintSessionAuthToken('secret-token', 'signed-session', 'Signed Session'), {
        jsonrpc: '2.0', id: 38.8, method: 'tools/call',
        params: { name: 'session_list', arguments: {} },
      }, { 'X-Helm-Session-Id': 'other-session' });

    expect(response.status).toBe(401);
    expect(service.listSessions).not.toHaveBeenCalled();
  });

  it('rejects session_send_text when only a caller-supplied sender id is present', async () => {
    const service = makeService();
    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, 'secret-token', {
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: { sessionId: 's1', text: 'hello', senderSessionId: 's1' },
      },
    });
    const json = await response.json();
    expect(json.error.message).toContain('could not identify the sending session');
  });

  it('ignores a caller-supplied senderSessionId when a signed session identity is present', async () => {
    const service = makeService();
    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    servers.push(server);
    await server.start();
    const port = server.getAddress()!.port;

    const response = await rpc(port, mintSessionAuthToken('secret-token', 'signed-sender', 'Signed Sender'), {
      jsonrpc: '2.0',
      id: 40.1,
      method: 'tools/call',
      params: {
        name: 'session_send_text',
        arguments: { sessionId: 's1', text: 'hello', senderSessionId: 'unknown-id' },
      },
    });
    const json = await response.json();
    expect(toolPayload(json)).toEqual({ success: true, sessionId: 's1', name: 'Claude' });
    expect(service.sendTextToSession).toHaveBeenCalledWith('s1', 'hello', {
      senderSessionId: 'signed-sender',
      senderSessionName: 'Signed Sender',
    });
  });

  describe('plan_complete with documentation', () => {
    it('accepts valid documentation and passes it through', async () => {
      const service = makeService();
      (service.getPlan as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        id: 'p1', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'coding',
        members: [{ id: 's1', name: 'Claude', lead: true }, { id: 's2', name: 'Worker', lead: false }],
      });
      (service.completePlan as unknown as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'p1', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'done', completionNotes: 'All tests pass and feature works' });
      (service.exportDirectory as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        dirPath: '/proj',
        items: [
          { id: 'p1', humanId: 'P-0001', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'done' },
          { id: 'p2', humanId: 'P-0002', dirPath: '/proj', title: 'Follow up', description: 'More', status: 'ready' },
          { id: 'p3', humanId: 'P-0003', dirPath: '/proj', title: 'Manual QA', description: 'Check', status: 'planning' },
        ],
        dependencies: [
          { fromId: 'p1', toId: 'p2' },
          { fromId: 'p1', toId: 'p3' },
        ],
      });

      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      const response = await rpc(port, mintSessionAuthToken('secret-token', 's1', 'Claude'), {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: {
          name: 'plan_complete',
          arguments: { uuid: 'p1', documentation: 'All tests pass and feature works' },
        },
      });
      const json = await response.json();
      expect((service.completePlan as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('p1', 'All tests pass and feature works', 's1');
      expect(toolPayload(json).followUpPlans).toEqual([
        { id: 'p2', humanId: 'P-0002', title: 'Follow up', status: 'ready' },
        { id: 'p3', humanId: 'P-0003', title: 'Manual QA', status: 'planning' },
      ]);
      expect(toolPayload(json).otherMembers).toEqual([{ id: 's2', name: 'Worker', lead: false }]);
      expect(toolPayload(json).autoFollowUpPlans).toBeUndefined();
      expect(toolPayload(json).testingInstructions).toBeUndefined();
      // The moment a plan closes is when its lessons are freshest.
      expect(toolPayload(json).memoryReminder).toMatch(/memory_create/);
    });

    it('rejects documentation shorter than 10 characters', async () => {
      const service = makeService();
      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      const response = await rpc(port, 'secret-token', {
        jsonrpc: '2.0',
        id: 52,
        method: 'tools/call',
        params: {
          name: 'plan_complete',
          arguments: { uuid: 'p1', documentation: 'short' },
        },
      });
      const json = await response.json();
      expect(json.error.message).toContain('at least 10 characters');
    });

    it('emits an in-app notification to the calling session on completion', async () => {
      const service = makeService();
      (service.getPlan as unknown as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'p1', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'coding' });
      (service.completePlan as unknown as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'p1', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'done', completionNotes: 'All tests pass' });
      (service.exportDirectory as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        dirPath: '/proj',
        items: [{ id: 'p1', humanId: 'P-0001', dirPath: '/proj', title: 'Task', description: 'Desc', status: 'done' }],
        dependencies: [],
      });
      (service.getSession as unknown as ReturnType<typeof vi.fn>).mockReturnValue({ id: 's1', name: 'Claude' });

      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      await rpc(port, mintSessionAuthToken('secret-token', 's1', 'Claude'), {
        jsonrpc: '2.0',
        id: 53,
        method: 'tools/call',
        params: {
          name: 'plan_complete',
          arguments: { uuid: 'p1', documentation: 'All tests pass and feature works' },
        },
      });

      expect((service.notifyUser as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
        's1',
        'Plan completed — Task',
        'All tests pass and feature works',
      );
    });
  });

  describe('session_send_text MCP response — helmPreambleForInterSession', () => {

    it('session_send_text MCP response when preambleUsed=false with expectsResponse=true', async () => {
      const service = makeService();
      // Update mock to return multiple sessions
      (service.listSessions as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
        { id: 'target-sess', name: 'Recipient', cliType: 'claude-code' },
        { id: 'sender-sess', name: 'Sender', cliType: 'claude-code' },
      ]);

      const sendTextMock = (service.sendTextToSession as unknown as ReturnType<typeof vi.fn>);
      sendTextMock.mockImplementationOnce(async () => ({
        success: true,
        sessionId: 'target-sess',
        name: 'Recipient',
        preambleUsed: false,
      }));

      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      const response = await rpc(port, mintSessionAuthToken('secret-token', 's1', 'Claude'), {
        jsonrpc: '2.0',
        id: 81,
        method: 'tools/call',
        params: {
          name: 'session_send_text',
          arguments: {
            sessionId: 'target-sess',
            text: 'what is the status?',
            senderSessionId: 'sender-sess',
            expectsResponse: true,
          },
        },
      });
      const json = await response.json();

      expect(toolPayload(json)).toEqual({
        success: true,
        sessionId: 'target-sess',
        name: 'Recipient',
        preambleUsed: false,
      });

      // When preambleUsed=false, the response should include the polling hint
      const textContent = json.result.content[0].text;
      expect(textContent).toContain('cannot reply via HELM_MSG');
      expect(textContent).toContain("session_read_terminal with sessionId='target-sess'");
      expect(textContent).toContain("lines=50, mode='stripped'");
    });
  });

  describe('session_send_input MCP dispatch', () => {

    it('rejects senderSessionId as identity when there is no signed session', async () => {
      const service = makeService();
      (service.listSessions as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
        { id: 's1', name: 'Claude', cliType: 'claude-code' },
      ]);

      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      const response = await rpc(port, 'secret-token', {
        jsonrpc: '2.0',
        id: 82,
        method: 'tools/call',
        params: {
          name: 'session_send_input',
          arguments: { sessionId: 's1', sequence: '{Esc}', senderSessionId: 'unknown-id' },
        },
      });

      const json = await response.json();
      expect(json.error.message).toContain('signed session token');
    });
  });

  describe('chat_send caller routing', () => {
    it('routes to the authenticated caller session, ignoring args.name', async () => {
      const service = makeService();
      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      const response = await rpc(port, mintSessionAuthToken('secret-token', 's1', 'Claude'), {
        jsonrpc: '2.0',
        id: 90,
        method: 'tools/call',
        // A misleading name must NOT override the verified caller identity.
        params: { name: 'chat_send', arguments: { name: 'some-other-session', message: 'hi' } },
      });

      const json = await response.json();
      expect(toolPayload(json)).toEqual({ sent: true });
      expect(service.sendChat).toHaveBeenCalledWith('s1', 'hi', undefined);
    });

    it('rejects name-only calls with no caller identity instead of mis-routing', async () => {
      const service = makeService();
      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      // No x-helm-session-id header → anonymous; name alone is ambiguous.
      const response = await rpc(port, 'secret-token', {
        jsonrpc: '2.0',
        id: 91,
        method: 'tools/call',
        params: { name: 'chat_send', arguments: { name: 'claudecode-opus-low', message: 'hi' } },
      });

      const json = await response.json();
      expect(json.error.message).toContain('could not determine your session');
      expect(json.error.message).toContain('session_info');
      expect(service.sendChat).not.toHaveBeenCalled();
    });

    it('accepts an explicit sessionId override for global-token callers', async () => {
      const service = makeService();
      const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
      servers.push(server);
      await server.start();
      const port = server.getAddress()!.port;

      const response = await rpc(port, 'secret-token', {
        jsonrpc: '2.0',
        id: 92,
        method: 'tools/call',
        params: { name: 'chat_send', arguments: { sessionId: 's7', message: 'hi' } },
      });

      const json = await response.json();
      expect(toolPayload(json)).toEqual({ sent: true });
      expect(service.sendChat).toHaveBeenCalledWith('s7', 'hi', undefined);
    });
  });
});
