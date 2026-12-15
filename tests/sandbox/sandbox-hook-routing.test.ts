/**
 * Sandbox-spawned CLIs must report to the SANDBOX, never the real Helm. Hooks find
 * their Helm through the PTY environment (HELM_HOOK_URL + a session token signed
 * with the instance's own secret), so routing is decided by what the sandbox puts
 * in that environment. Real ConfigLoader, real spawn-env builder, and the real
 * shim binary posting to a real HTTP server.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConfigLoader } from '../../src/config/loader.js';
import { resolveConfiguredSpawnEnv } from '../../src/session/configured-session-spawn.js';
import { parseSessionAuthToken } from '../../src/mcp/session-auth.js';
import { enforceSandboxSettings, sandboxHookNote, sandboxHookShimPath } from '../../src/utils/sandbox.js';

let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'helm-sandbox-hooks-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('spawn environment of a sandboxed session', () => {
  it('points the hook, MCP and context-usage URLs at the sandbox port and signs with the sandbox token', () => {
    const configDir = join(root, 'config');
    mkdirSync(configDir, { recursive: true });
    const { token } = enforceSandboxSettings(join(configDir, 'settings.yaml'), { enabledServices: new Set() }, { port: 47651, realToken: 'real-token' });
    const loader = new ConfigLoader(configDir);
    loader.load();

    const env = resolveConfiguredSpawnEnv(loader, undefined, { sessionId: 'sess-1', sessionName: 'Probe' })!;

    expect(env.HELM_HOOK_URL).toBe('http://127.0.0.1:47651/hooks');
    expect(env.HELM_MCP_URL).toBe('http://127.0.0.1:47651/mcp');
    expect(env.HELM_CONTEXT_USAGE_URL).toBe('http://127.0.0.1:47651/context-usage');
    expect(env.HELM_SESSION_ID).toBe('sess-1');
    // Valid against the sandbox secret, worthless against the real instance's secret.
    expect(parseSessionAuthToken(token, env.HELM_MCP_TOKEN)).toEqual({ sessionId: 'sess-1', sessionName: 'Probe' });
    expect(parseSessionAuthToken('real-token', env.HELM_MCP_TOKEN)).toBeNull();
  });
});

describe('the installed hook shim follows the environment, not a fixed address', () => {
  const python = spawnSync('python', ['--version']).status === 0 ? 'python' : null;
  const shim = resolve(__dirname, '../../src/config/hooks/helm-hook-shim.py');

  it.skipIf(!python)('posts a hook event to HELM_HOOK_URL with the sandbox session token and nowhere else', async () => {
    const received: Array<{ auth?: string; sid?: string; body: string }> = [];
    const sandboxServer = createServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        received.push({ auth: req.headers.authorization, sid: req.headers['x-helm-session-id'] as string, body });
        res.end('{}');
      });
    });
    await new Promise<void>(resolveListen => sandboxServer.listen(0, '127.0.0.1', resolveListen));
    const port = (sandboxServer.address() as { port: number }).port;
    try {
      // Async spawn: spawnSync would block this process's event loop, and the server with it.
      const status = await new Promise<number | null>(resolveExit => {
        const child = spawn(python!, [shim, 'claude', 'UserPromptSubmit'], {
          env: {
            ...process.env,
            HELM_SESSION_ID: 'sandbox-session',
            HELM_MCP_TOKEN: 'sandbox-session-token',
            HELM_HOOK_URL: `http://127.0.0.1:${port}/hooks`,
          },
        });
        child.on('close', resolveExit);
        child.stdin.end(JSON.stringify({ session_id: 'cli-1', prompt: 'hi' }));
      });
      expect(status).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ auth: 'Bearer sandbox-session-token', sid: 'sandbox-session' });
      expect(JSON.parse(received[0].body)).toMatchObject({ cli: 'claude', event: 'UserPromptSubmit' });
    } finally {
      await new Promise(resolveClose => sandboxServer.close(resolveClose));
    }
  });

  it.skipIf(!python)('does nothing at all without a Helm session id (a CLI Helm did not spawn)', () => {
    const run = spawnSync(python!, [shim, 'claude', 'Stop'], {
      input: '{}',
      env: { ...process.env, HELM_SESSION_ID: '', HELM_HOOK_URL: 'http://127.0.0.1:9/hooks', HELM_MCP_TOKEN: 't' },
      encoding: 'utf8',
    });
    expect([run.status, run.stdout]).toEqual([0, '']);
  });
});

describe('hook status in a sandbox', () => {
  it('reads status against the REAL install\'s shim path (read-only), so the sandbox reports truthfully', () => {
    const shimPath = sandboxHookShimPath({ realAppDataBase: join(root, 'real') });
    expect(shimPath).toBe(join(root, 'real', 'Helm', 'config', 'hooks', 'helm-hook-shim.py'));
    expect(existsSync(shimPath)).toBe(false); // computing it created nothing
  });

  it('shows a note when hooks are missing and never offers to install them', () => {
    const context = { name: 'x' } as never;
    expect(sandboxHookNote(['installed', 'not-installed'], context).sandboxNote).toMatch(/never writes ~\/\.claude/);
    expect(sandboxHookNote(['installed', 'installed'], context).sandboxNote).toMatch(/report to THIS instance/);
    expect(sandboxHookNote(['installed'], null)).toEqual({});
  });
});
