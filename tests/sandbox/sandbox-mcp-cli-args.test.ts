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
import {
  SANDBOX_CLAUDE_MCP_FILE,
  buildSandboxClaudeMcpConfig,
  resolveSandboxContext,
  sandboxMcpCliArgs,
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
  it('claude gets --mcp-config <file>; codex gets a url override; everything else gets nothing', () => {
    const context = startSandbox();
    expect(sandboxMcpCliArgs('claude', context, PORT)).toEqual(['--mcp-config', join(context.dir, SANDBOX_CLAUDE_MCP_FILE)]);
    expect(sandboxMcpCliArgs('codex', context, PORT)).toEqual(['-c', `mcp_servers.helm.url=http://127.0.0.1:${PORT}/mcp`]);
    expect(sandboxMcpCliArgs('copilot', context, PORT)).toEqual([]);
    expect(sandboxMcpCliArgs(null, context, PORT)).toEqual([]);
  });

  it('does not write the claude file for a codex launch', () => {
    const context = startSandbox();
    sandboxMcpCliArgs('codex', context, PORT);
    expect(existsSync(join(context.dir, SANDBOX_CLAUDE_MCP_FILE))).toBe(false);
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
    shellType: { name: 's', displayName: 'cmd', spawnCommand: 'cmd.exe' },
  };

  function spawn(cliType: string, extra: Record<string, unknown> = {}) {
    const store = new ProjectStore();
    store.resolveForPath(process.cwd());
    const ptyManager = { spawn: vi.fn().mockReturnValue({ pid: 77 }), write: vi.fn() };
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
    return (ptyManager.spawn.mock.calls[0][0] as { rawCommand?: string }).rawCommand;
  }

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

  it('leaves copilot and plain shells untouched', () => {
    startSandbox();
    expect(spawn('copilotType')).toBe('copilot --banner');
    expect(spawn('shellType')).toBe('cmd.exe');
  });
});
