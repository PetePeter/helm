#!/usr/bin/env node
// Sandbox launcher and remote control — see docs/sandbox-mode.md.
//
//   npm run sandbox                      build, then launch a sandbox attached to this terminal
//   npm run sandbox:ctl -- <command>     drive a sandbox from a script or an agent
//
// Commands
//   start        build (unless --no-build) and launch. --detach returns once launched;
//                --wait (implies --detach) returns once the sandbox MCP endpoint answers and
//                prints its sandbox.json (url, token, pid) as JSON on stdout.
//   status       print sandbox.json plus whether the pid and the MCP endpoint are alive.
//   call <tool> [jsonArgs]   invoke a Helm MCP tool on the sandbox (shared bearer).
//   screenshot <file.png>    capture the sandbox window over CDP (needs --debug-port at start).
//   eval <js>    evaluate JS in the sandbox window over CDP.
//   stop         kill ONLY the process tree recorded in this sandbox's sandbox.json.
//
// Options: --name=<n> --dir=<path> --no-build --no-seed --detach --wait --debug-port=<n>
//          --port=<n> --allow-dir=<path> (repeatable) --enable=<svc,svc> --reseed
//
// This file never touches the real Helm data dir and never signals a process it did not
// find in the sandbox's own sandbox.json.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_FILE = 'sandbox.json';
const SEED_MARKER = 'seed-manifest.json';

// Mirrors src/utils/sandbox.ts (parity pinned by tests/sandbox/sandbox-launcher.test.ts).
export function sanitizeName(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'default';
}

export function defaultSandboxDir(name, env = process.env, platform = process.platform) {
  const home = env.USERPROFILE || env.HOME || homedir();
  const base = platform === 'win32'
    ? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : env.XDG_DATA_HOME || join(home, '.local', 'share');
  return join(base, 'helm-sandbox', sanitizeName(name));
}

export function parseArgs(argv) {
  const out = { command: 'start', positional: [], flags: {}, allowDirs: [] };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('--')) out.command = rest.shift();
  for (const arg of rest) {
    if (!arg.startsWith('--')) { out.positional.push(arg); continue; }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const value = eq === -1 ? true : arg.slice(eq + 1);
    if (key === 'allow-dir' && typeof value === 'string') out.allowDirs.push(value);
    else out.flags[key] = value;
  }
  return out;
}

export function resolveDir(flags, env = process.env, platform = process.platform) {
  if (typeof flags.dir === 'string') return resolve(flags.dir);
  if (env.HELM_SANDBOX_DIR) return resolve(env.HELM_SANDBOX_DIR);
  return defaultSandboxDir(typeof flags.name === 'string' ? flags.name : env.HELM_SANDBOX_NAME || 'default', env, platform);
}

/** The argv handed to Electron after the app path. Seeds only a dir that was never seeded. */
export function buildSandboxArgs({ dir, flags, allowDirs }, seeded) {
  const args = [`--sandbox=${dir}`];
  if (typeof flags.name === 'string') args.push(`--sandbox-name=${flags.name}`);
  if (flags['no-seed'] !== true && !seeded) args.push('--sandbox-seed');
  if (flags.reseed === true) args.push('--sandbox-reseed');
  if (typeof flags['debug-port'] === 'string') args.push(`--sandbox-debug-port=${flags['debug-port']}`);
  if (typeof flags.port === 'string') args.push(`--sandbox-port=${flags.port}`);
  if (typeof flags.enable === 'string') args.push(`--sandbox-enable=${flags.enable}`);
  for (const allowed of allowDirs) args.push(`--sandbox-allow-dir=${resolve(allowed)}`);
  return args;
}

export function readRuntime(dir) {
  try { return JSON.parse(readFileSync(join(dir, RUNTIME_FILE), 'utf8')); } catch { return null; }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

const log = (message) => process.stderr.write(`[sandbox] ${message}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function mcp(runtime, method, params) {
  const response = await fetch(runtime.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.mcpToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`MCP ${method}: HTTP ${response.status}`);
  return response.json();
}

async function mcpAlive(runtime) {
  try {
    await mcp(runtime, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sandbox-ctl', version: '1' },
    });
    return true;
  } catch { return false; }
}

function build() {
  log('building (npm run build)…');
  const result = spawnSync('npm run build', { cwd: REPO_ROOT, shell: true, stdio: ['ignore', 2, 2] });
  if (result.status !== 0) throw new Error('build failed');
}

function electronBinary() {
  return createRequire(import.meta.url)('electron');
}

async function start({ flags, allowDirs }) {
  const dir = resolveDir(flags);
  const existing = readRuntime(dir);
  if (existing && pidAlive(existing.pid)) {
    log(`already running (pid ${existing.pid}); not starting a second copy`);
    process.stdout.write(`${JSON.stringify(existing)}\n`);
    return 0;
  }
  if (flags['no-build'] !== true) build();

  const args = buildSandboxArgs({ dir, flags, allowDirs }, existsSync(join(dir, SEED_MARKER)));
  // Keep the real Helm session's credentials out of the sandbox even before its own bootstrap scrubs them.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('HELM_MCP_') || key === 'HELM_HOOK_URL' || key === 'HELM_SESSION_ID'
    || key === 'HELM_SESSION_NAME' || key === 'HELM_CONTEXT_USAGE_URL') delete env[key];
  delete env.ELECTRON_RUN_AS_NODE;
  log(`launching ${args.join(' ')}`);

  const detach = flags.detach === true || flags.wait === true;
  const child = spawn(electronBinary(), [REPO_ROOT, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: detach ? 'ignore' : 'inherit',
    detached: detach,
    windowsHide: false,
  });
  if (!detach) {
    return await new Promise((done) => child.on('exit', (code) => done(code ?? 0)));
  }
  child.unref();

  if (flags.wait !== true) {
    process.stdout.write(`${JSON.stringify({ pid: child.pid, dir })}\n`);
    return 0;
  }
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const runtime = readRuntime(dir);
    if (runtime && runtime.pid === child.pid && await mcpAlive(runtime)) {
      process.stdout.write(`${JSON.stringify(runtime)}\n`);
      return 0;
    }
    if (!pidAlive(child.pid)) { log('sandbox exited during startup (already running, or startup failed — see its logs)'); return 1; }
    await sleep(1000);
  }
  log('timed out waiting for the sandbox MCP endpoint');
  return 1;
}

async function status({ flags }) {
  const dir = resolveDir(flags);
  const runtime = readRuntime(dir);
  if (!runtime) { process.stdout.write(`${JSON.stringify({ dir, running: false })}\n`); return 1; }
  const alive = pidAlive(runtime.pid);
  const mcp_ok = alive && await mcpAlive(runtime);
  process.stdout.write(`${JSON.stringify({ ...runtime, running: alive, mcpResponding: mcp_ok })}\n`);
  return alive ? 0 : 1;
}

async function call({ flags, positional }) {
  const runtime = readRuntime(resolveDir(flags));
  if (!runtime) throw new Error('no running sandbox (sandbox.json missing)');
  const [name, rawArgs] = positional;
  if (!name) throw new Error('usage: call <tool> [jsonArgs]');
  const reply = await mcp(runtime, 'tools/call', { name, arguments: rawArgs ? JSON.parse(rawArgs) : {} });
  process.stdout.write(`${JSON.stringify(reply.result ?? reply)}\n`);
  return reply.error ? 1 : 0;
}

async function cdpTarget(flags) {
  const runtime = readRuntime(resolveDir(flags));
  if (!runtime?.debugPort) throw new Error('sandbox was started without --debug-port; restart it with --debug-port=9333');
  const list = await (await fetch(`http://127.0.0.1:${runtime.debugPort}/json`)).json();
  const target = list.find((entry) => entry.type === 'page' && String(entry.title).startsWith('[SANDBOX'))
    ?? list.find((entry) => entry.type === 'page');
  if (!target) throw new Error('no page target on the sandbox debug port');
  return target.webSocketDebuggerUrl;
}

async function cdp(url, method, params = {}) {
  const socket = new WebSocket(url);
  await new Promise((open, fail) => { socket.onopen = open; socket.onerror = () => fail(new Error('CDP connect failed')); });
  try {
    return await new Promise((done, fail) => {
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        if (message.error) fail(new Error(message.error.message)); else done(message.result);
      };
      socket.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally { socket.close(); }
}

async function screenshot({ flags, positional }) {
  const file = positional[0];
  if (!file) throw new Error('usage: screenshot <file.png>');
  const result = await cdp(await cdpTarget(flags), 'Page.captureScreenshot', { format: 'png' });
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(resolve(file), Buffer.from(result.data, 'base64'));
  process.stdout.write(`${JSON.stringify({ file: resolve(file) })}\n`);
  return 0;
}

async function evaluate({ flags, positional }) {
  if (!positional[0]) throw new Error('usage: eval <js>');
  const result = await cdp(await cdpTarget(flags), 'Runtime.evaluate', {
    expression: positional.join(' '), returnByValue: true, awaitPromise: true,
  });
  process.stdout.write(`${JSON.stringify(result.result?.value ?? result)}\n`);
  return result.exceptionDetails ? 1 : 0;
}

/** Kill ONLY the pid tree recorded in this sandbox's own sandbox.json, after checking it is still an Electron process. */
async function stop({ flags }) {
  const dir = resolveDir(flags);
  const runtime = readRuntime(dir);
  if (!runtime) { log('nothing to stop (no sandbox.json)'); return 0; }
  if (!pidAlive(runtime.pid)) {
    unlinkSync(join(dir, RUNTIME_FILE));
    log(`pid ${runtime.pid} is gone; removed the stale sandbox.json`);
    return 0;
  }
  if (process.platform === 'win32') {
    const probe = spawnSync('tasklist', ['/FI', `PID eq ${runtime.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    if (!/electron|helm/i.test(probe.stdout)) {
      throw new Error(`pid ${runtime.pid} is not an Electron/Helm process (${probe.stdout.trim()}); refusing to kill it`);
    }
    spawnSync('taskkill', ['/PID', String(runtime.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    process.kill(runtime.pid, 'SIGTERM');
  }
  try { unlinkSync(join(dir, RUNTIME_FILE)); } catch { /* already removed by the app */ }
  log(`stopped sandbox pid ${runtime.pid}`);
  return 0;
}

const COMMANDS = { start, status, call, screenshot, eval: evaluate, stop };

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const run = COMMANDS[parsed.command];
  if (!run) throw new Error(`unknown command "${parsed.command}" (${Object.keys(COMMANDS).join(', ')})`);
  process.exitCode = await run(parsed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { log(error.message); process.exitCode = 1; });
}
