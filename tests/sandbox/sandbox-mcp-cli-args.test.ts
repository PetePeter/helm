/**
 * Sandbox CLIs must reach the SANDBOX's Helm MCP, not the real one. Claude/Codex register Helm once, globally,
 * at the real instance's fixed URL; the sandbox repoints it per launch with arguments. Real spawn path
 * (spawnConfiguredSession); only the PTY process and the config loader's lookups are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnConfiguredSession } from '../../src/session/configured-session-spawn.js';
import { ProjectStore } from '../../src/session/project-store.js';
import { activateSandbox, deactivateSandbox } from '../../src/utils/sandbox-state.js';
import { parseSessionAuthToken } from '../../src/mcp/session-auth.js';
import {
  SANDBOX_CLAUDE_MCP_FILE,
  SANDBOX_COPILOT_MCP_DIR,
  buildSandboxClaudeMcpConfig,
  resolveSandboxContext,
  sandboxMcpCliArgs,
  sandboxMcpFamily,
  sandboxMcpLaunch,
  writeSandboxClaudeMcpConfig,
} from '../../src/utils/sandbox.js';

const PORT = 47683;
let root: string;

function startSandbox() {
  const context = resolveSandboxContext({
    argv: ['electron', '.', `--sandbox=${join(root, 'my box')}`], // a space in the path on purpose
    env: {},
    realAppDataBase: join(root, 'real'),
  })!;
  activateSandbox(context);
  return context;
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'helm-sandbox-mcp-args-')); });
afterEach(() => { deactivateSandbox(); rmSync(root, { recursive: true, force: true }); });

describe('claude MCP config', () => {
  it('points `helm` at the sandbox port and keeps the per-session token and id as env placeholders', () => {
    const helm = buildSandboxClaudeMcpConfig(PORT).mcpServers.helm;
    expect(helm).toMatchObject({ type: 'http', url: `http://127.0.0.1:${PORT}/mcp` });
    expect(helm.headers).toEqual({ Authorization: 'Bearer ${HELM_MCP_TOKEN}', 'X-Helm-Session-Id': '${HELM_SESSION_ID}' });
  });

  it('writes under the sandbox dir, and only rewrites when the port changes', () => {
    const context = startSandbox();
    const file = writeSandboxClaudeMcpConfig(context, PORT);
    expect(file).toBe(join(context.dir, SANDBOX_CLAUDE_MCP_FILE));
    expect(JSON.parse(readFileSync(file, 'utf8')).mcpServers.helm.url).toBe(`http://127.0.0.1:${PORT}/mcp`);
    writeSandboxClaudeMcpConfig(context, PORT + 1);
    expect(JSON.parse(readFileSync(file, 'utf8')).mcpServers.helm.url).toBe(`http://127.0.0.1:${PORT + 1}/mcp`);
  });
});

describe('sandboxMcpCliArgs', () => {
  it('claude gets --mcp-config <file>; codex gets a url override; an unmapped tool gets nothing', () => {
    const context = startSandbox();
    expect(sandboxMcpCliArgs('claude', context, PORT)).toEqual(['--mcp-config', join(context.dir, SANDBOX_CLAUDE_MCP_FILE)]);
    expect(sandboxMcpCliArgs('codex', context, PORT)).toEqual(['-c', `mcp_servers.helm.url=http://127.0.0.1:${PORT}/mcp`]);
    expect(sandboxMcpCliArgs(null, context, PORT)).toEqual([]);
  });

  it('does not write the claude file for a codex launch', () => {
    const context = startSandbox();
    sandboxMcpCliArgs('codex', context, PORT);
    expect(existsSync(join(context.dir, SANDBOX_CLAUDE_MCP_FILE))).toBe(false);
  });
});

describe('which family a CLI type belongs to', () => {
  it('uses the stamped provider first, then the words in its name and commands, opencode included', () => {
    expect(sandboxMcpFamily({ provider: 'copilot', displayName: 'Claude-ish' })).toBe('copilot');
    expect(sandboxMcpFamily({ displayName: 'OpenCode local', spawnCommand: 'opencode --standalone' })).toBe('opencode');
    expect(sandboxMcpFamily({ spawnCommand: 'claude --model haiku' })).toBe('claude');
    expect(sandboxMcpFamily({ displayName: 'cmd', spawnCommand: 'cmd.exe' })).toBeNull();
    expect(sandboxMcpFamily({ displayName: 'Claudia', spawnCommand: 'codexify' })).toBeNull();
  });
});

describe('copilot and opencode (their global config also points at the real Helm)', () => {
  const session = { sessionId: 'sess-42', token: 'session-token-value' };

  it('copilot: disables the global helm server and adds a per-session sandbox one that carries THIS session\'s token', () => {
    const context = startSandbox();
    const launch = sandboxMcpLaunch('copilot', context, PORT, session);
    const file = join(context.dir, SANDBOX_COPILOT_MCP_DIR, 'sess-42.json');
    expect(launch.args).toEqual(['--disable-mcp-server', 'helm', '--additional-mcp-config', `@${file}`]);
    expect(launch.env).toEqual({});
    const entry = JSON.parse(readFileSync(file, 'utf8')).mcpServers['helm-sandbox'];
    expect(entry).toMatchObject({ type: 'http', url: `http://127.0.0.1:${PORT}/mcp`, tools: ['*'] });
    expect(entry.headers.Authorization).toBe('Bearer session-token-value');
  });

  it('copilot: a session id can never escape the sandbox dir through the file name', () => {
    const context = startSandbox();
    const launch = sandboxMcpLaunch('copilot', context, PORT, { sessionId: '..\\..\\evil/x', token: 't' });
    const file = launch.args[3].slice(1);
    expect(file.startsWith(join(context.dir, SANDBOX_COPILOT_MCP_DIR))).toBe(true);
    expect(file).not.toContain('evil/x');
  });

  it('opencode: inline config via OPENCODE_CONFIG_CONTENT (highest precedence), token left as the env placeholder', () => {
    const context = startSandbox();
    const launch = sandboxMcpLaunch('opencode', context, PORT, session);
    expect(launch.args).toEqual([]);
    const helm = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT).mcp.helm;
    expect(helm).toMatchObject({ type: 'remote', url: `http://127.0.0.1:${PORT}/mcp`, enabled: true });
    expect(helm.headers.Authorization).toBe('Bearer {env:HELM_MCP_TOKEN}');
  });

  it('claude and codex keep their per-launch routing through the same entry point', () => {
    const context = startSandbox();
    expect(sandboxMcpLaunch('claude', context, PORT, session).args[0]).toBe('--mcp-config');
    expect(sandboxMcpLaunch('codex', context, PORT, session)).toEqual({ args: ['-c', `mcp_servers.helm.url=http://127.0.0.1:${PORT}/mcp`], env: {} });
    expect(sandboxMcpLaunch(null, context, PORT, session)).toEqual({ args: [], env: {} });
  });
});

describe('the real spawn path', () => {
  const CLAUDE_CMD = 'claude --session-id {cliSessionName} --model haiku --effort high';
  const CLAUDE_RESUME = 'claude --resume={cliThreadId} --model haiku';
  const CODEX_CMD = 'codex-profiles load --label x && codex -m gpt -c model_reasoning_effort="low"';

  const types: Record<string, Record<string, unknown>> = {
    claudeType: { name: 'c', displayName: 'Claude', provider: 'claude', spawnCommand: CLAUDE_CMD, resumeCommand: CLAUDE_RESUME },
    codexType: { name: 'x', displayName: 'Codex', provider: 'codex', spawnCommand: CODEX_CMD },
    copilotType: { name: 'p', displayName: 'Copilot', provider: 'copilot', spawnCommand: 'copilot --banner' },
    opencodeType: { name: 'o', displayName: 'OpenCode', spawnCommand: 'opencode --standalone' },
    shellType: { name: 's', displayName: 'cmd', spawnCommand: 'cmd.exe' },
  };

  function spawnFull(cliType: string, extra: Record<string, unknown> = {}) {
    const store = new ProjectStore();
    store.resolveForPath(process.cwd());
    const ptyManager = { spawn: vi.fn().mockReturnValue({ pid: 77 }), write: vi.fn(), interceptExit: vi.fn() };
    const configLoader = {
      resolveCliType: (ref: string) => (types[ref] ? { id: ref, config: types[ref] } : undefined),
      getMcpConfig: () => ({ enabled: true, port: PORT, authToken: 'sandbox-secret' }),
    };
    spawnConfiguredSession({
      ptyManager: ptyManager as never,
      sessionManager: {
        addSession: vi.fn(), updateSession: vi.fn(), hasSession: () => false, getSession: () => undefined,
        getUserProfileId: () => '1', getSpawnCwdContext: () => ({ userProfileId: '1', projectStore: store }),
      } as never,
      configLoader: configLoader as never,
      cliType,
      cwd: process.cwd(),
      ...extra,
    });
    return ptyManager.spawn.mock.calls[0][0] as { rawCommand?: string; env?: Record<string, string>; sessionId: string };
  }
  const spawn = (cliType: string, extra: Record<string, unknown> = {}) => spawnFull(cliType, extra).rawCommand;

  it('outside a sandbox the launch line is exactly what the CLI type says (the real Helm is unchanged)', () => {
    expect(spawn('claudeType')).toMatch(/^claude --session-id [0-9a-f-]+ --model haiku --effort high$/);
    expect(spawn('codexType')).toBe(CODEX_CMD);
  });

  it('claude: appends --mcp-config <sandbox>/mcp-claude.json LAST, quoted because the path has a space', () => {
    const context = startSandbox();
    const line = spawn('claudeType')!;
    expect(line).toMatch(/^claude --session-id [0-9a-f-]+ --model haiku --effort high --mcp-config "[^"]+mcp-claude\.json"$/);
    expect(line).toContain(join(context.dir, SANDBOX_CLAUDE_MCP_FILE));
    expect(JSON.parse(readFileSync(join(context.dir, SANDBOX_CLAUDE_MCP_FILE), 'utf8')).mcpServers.helm.url).toBe(`http://127.0.0.1:${PORT}/mcp`);
  });

  it('claude resume gets it too, after any extra args the caller supplied', () => {
    startSandbox();
    const line = spawn('claudeType', { resumeSessionName: 'abc', resumeThreadId: 'thread-9', extraArgs: '--verbose' })!;
    expect(line).toMatch(/^claude --resume=thread-9 --model haiku --verbose --mcp-config "[^"]+mcp-claude\.json"$/);
  });

  it('codex: appends the url override to the codex command, after the profile switch and the user\'s own -c', () => {
    startSandbox();
    expect(spawn('codexType')).toBe(`${CODEX_CMD} -c mcp_servers.helm.url=http://127.0.0.1:${PORT}/mcp`);
  });

  it('copilot: the global helm entry (a baked-in REAL token) is disabled and the sandbox one carries the session token', () => {
    const context = startSandbox();
    const launched = spawnFull('copilotType');
    const file = join(context.dir, SANDBOX_COPILOT_MCP_DIR, `${launched.sessionId}.json`);
    // The sandbox dir has a space, so the @file token is quoted for the shell.
    expect(launched.rawCommand).toBe(`copilot --banner --disable-mcp-server helm --additional-mcp-config "@${file}"`);
    const entry = JSON.parse(readFileSync(file, 'utf8')).mcpServers['helm-sandbox'];
    const token = String(entry.headers.Authorization).replace('Bearer ', '');
    // Signed with the SANDBOX secret for this very session: accepted here, worthless against any other instance.
    expect(parseSessionAuthToken('sandbox-secret', token)?.sessionId).toBe(launched.sessionId);
    expect(parseSessionAuthToken('the-real-instances-secret', token)).toBeNull();
    expect(token).toBe(launched.env?.HELM_MCP_TOKEN);
  });

  it('opencode: the inline sandbox config rides in the PTY environment, the command line is untouched', () => {
    startSandbox();
    const launched = spawnFull('opencodeType');
    expect(launched.rawCommand).toBe('opencode --standalone');
    const helm = JSON.parse(launched.env!.OPENCODE_CONFIG_CONTENT).mcp.helm;
    expect(helm.url).toBe(`http://127.0.0.1:${PORT}/mcp`);
    expect(launched.env!.HELM_MCP_TOKEN).toBeTruthy();
  });

  it('leaves plain shells untouched, and a normal launch never gets any of it', () => {
    startSandbox();
    expect(spawn('shellType')).toBe('cmd.exe');
    deactivateSandbox();
    expect(spawn('copilotType')).toBe('copilot --banner');
    expect(spawnFull('opencodeType').env?.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });
});
