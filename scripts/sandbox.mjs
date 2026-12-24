// Sandbox launcher and remote control — see docs/sandbox-mode.md.
//
//   npm run sandbox                      build, then launch a sandbox attached to this terminal
//   npm run sandbox:ctl -- <command>     drive a sandbox from a script or an agent
//
// Commands
//   start        launch the built app (builds only with --build, or when nothing is built yet). --detach returns once launched;
//                --wait (implies --detach) returns once the sandbox MCP endpoint answers and
//                prints its sandbox.json (url, token, pid) as JSON on stdout.
//   status       print sandbox.json plus whether the pid and the MCP endpoint are alive.
//   call <tool> [jsonArgs]   invoke a Helm MCP tool on the sandbox (shared bearer). Tools that need a
//                caller identity (session_send_text, session_send_input, …) take --as=<sessionId>,
//                which signs a session token with the SANDBOX's own secret.
//   list         the running sandboxes (pid + dir), found from live `--sandbox=<dir>` command lines.
//   stop         (--all: every running sandbox) kill ONLY the process tree this sandbox recorded (sandbox.json / sandbox.pid), after
//                checking its command line still carries this sandbox's --sandbox=<dir>.
//
// Driving the UI (screenshots, clicks, DOM text) lives in scripts/sandbox-drive.mjs.
//
// ONE sandbox at a time: start/launch reuses a sandbox already running in the same dir and REFUSES while a
// different one is up. Matching keys on the exact `--sandbox=<dir>` flag, never on the word "sandbox".
//
// Options: --as=<sessionId> (call) --name=<n> --dir=<path> --build --no-seed --detach --wait --debug-port=<n>
//          --port=<n> --allow-dir=<path> (repeatable) --enable=<svc,svc> --reseed
//          --mock-clis (a new sandbox whose only CLIs are mocks: no login, no real CLI; tools/mock-cli)
//          --mobile (own LAN phone bridge, loopback only, for an Android emulator at 10.0.2.2)
//          --mobile-host=<ip> --mobile-port=<n>
//
// This file never touches the real Helm data dir and never signals a process it did not
// find in the sandbox's own sandbox.json.

import { spawn, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertSafeSandboxDir, isMockSandbox, prepareMockSandbox, realAppDataBase } from '../src/utils/sandbox-path-guard.mjs';
import { installMockClis } from '../tools/mock-cli/cli-types.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_FILE = 'sandbox.json';
const SEED_MARKER = 'seed-manifest.json';
const PID_FILE = 'sandbox.pid';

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

/**
 * The sandbox dir for these flags. Refuses a dir that is, contains or leads into the REAL Helm data dir (or a
 * drive root) BEFORE the caller can write, clear or unlink anything there — same guard the app applies.
 */
export function resolveDir(flags, env = process.env, platform = process.platform) {
  let dir;
  if (typeof flags.dir === 'string') dir = resolve(flags.dir);
  else if (env.HELM_SANDBOX_DIR) dir = resolve(env.HELM_SANDBOX_DIR);
  else dir = defaultSandboxDir(typeof flags.name === 'string' ? flags.name : env.HELM_SANDBOX_NAME || 'default', env, platform);
  assertSafeSandboxDir(dir, realAppDataBase(platform, env));
  return dir;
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
  if (flags.mobile === true) args.push('--sandbox-mobile');
  if (typeof flags['mobile-host'] === 'string') args.push(`--sandbox-mobile-host=${flags['mobile-host']}`);
  if (typeof flags['mobile-port'] === 'string') args.push(`--sandbox-mobile-port=${flags['mobile-port']}`);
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

/** Same format as src/mcp/session-auth.ts mintSessionAuthToken — signed with the sandbox's own token only. */
export function mintSessionToken(baseToken, sessionId, sessionName = sessionId) {
  const payload = `${sessionId}.${Buffer.from(sessionName, 'utf8').toString('base64url')}`;
  const signature = createHmac('sha256', baseToken).update(payload).digest('base64url');
  return `helm_session_v1.${payload}.${signature}`;
}

export async function mcp(runtime, method, params, asSession) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.mcpToken}` };
  if (asSession) {
    headers.Authorization = `Bearer ${mintSessionToken(runtime.mcpToken, asSession)}`;
    headers['x-helm-session-id'] = asSession;
  }
  const response = await fetch(runtime.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`MCP ${method}: HTTP ${response.status}`);
  return response.json();
}

export async function mcpAlive(runtime) {
  try {
    await mcp(runtime, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sandbox-ctl', version: '1' },
    });
    return true;
  } catch { return false; }
}

/**
 * Build only when asked (`--build`) or when there is nothing to launch. A build writes dist/ in this
 * checkout — and a real dev Helm run from the same checkout loads that dist.
 */
export function shouldBuild(flags, distExists) {
  return flags.build === true || !distExists;
}

function build() {
  log('building (npm run build)…');
  const result = spawnSync('npm run build', { cwd: REPO_ROOT, shell: true, stdio: ['ignore', 2, 2] });
  if (result.status !== 0) throw new Error('build failed');
}

function electronBinary() {
  return createRequire(import.meta.url)('electron');
}

/** The pid we recorded for this sandbox: the app's own sandbox.json, else the launcher's sandbox.pid. */
export function recordedPid(dir) {
  const runtime = readRuntime(dir);
  if (runtime && Number.isInteger(runtime.pid)) return runtime.pid;
  try {
    const pid = JSON.parse(readFileSync(join(dir, PID_FILE), 'utf8')).pid;
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
}

const runPs = (...args) => spawnSync('ps', ['-ww', ...args], { encoding: 'utf8' }).stdout ?? '';

function commandLineOf(pid) {
  if (process.platform === 'win32') {
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { encoding: 'utf8' });
    return (probe.stdout ?? '').trim();
  }
  return runPs('-p', String(pid), '-o', 'args=').trim();
}

const normalizePath = (value) => String(value).replace(/\//g, '\\').replace(/^"|"$/g, '').toLowerCase();

/**
 * The `--sandbox=<dir>` a command line carries, or null. A dir with a space reaches the command line in
 * three shapes: the whole argument quoted (`"--sandbox=C:\a b"`, what Node/Windows produce), only the value
 * quoted (`--sandbox="C:\a b"`), or bare. ps never quotes, so a bare POSIX dir runs to the
 * next flag. Keyed on the exact flag, never on the word "sandbox".
 */
export function extractSandboxDir(commandLine) {
  const text = String(commandLine ?? '');
  const wholeArgument = /(?:^|\s)"--sandbox=([^"]*)"/.exec(text);
  if (wholeArgument) return wholeArgument[1];
  const quotedValue = /(?:^|\s)--sandbox="([^"]*)"/.exec(text);
  if (quotedValue) return quotedValue[1];
  const bare = /(?:^|\s)--sandbox=(\/.*?(?=\s+--|\s*$)|\S+)/.exec(text);
  return bare ? bare[1] : null;
}

/** True only for a process launched as THIS sandbox: its command line carries --sandbox=<this dir>. */
export function commandLineMatchesSandbox(commandLine, dir) {
  const found = extractSandboxDir(commandLine);
  return found !== null && normalizePath(found) === normalizePath(dir);
}

/**
 * Parse `pid<TAB>name<TAB>commandLine` rows into the sandboxes they describe. Keyed on the exact
 * `--sandbox=<dir>` flag, never on the word "sandbox": the real Helm also carries Chromium's
 * `--disable-gpu-sandbox`, and must never be mistaken for one.
 */
export function parseSandboxProcesses(rows, names = DEFAULT_PROCESS_NAMES) {
  const wanted = names.map((name) => name.toLowerCase());
  const found = [];
  for (const row of rows) {
    const [pidText, name = '', ...rest] = row.split('\t');
    const commandLine = rest.join('\t');
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || !wanted.some((base) => name.toLowerCase().replace(/\.exe$/, '') === base)) continue;
    const dir = extractSandboxDir(commandLine);
    if (dir !== null) found.push({ pid, dir });
  }
  return found;
}

/**
 * `pid<TAB>name<TAB>commandLine` rows from two ps listings. Two, because macOS prints the program's whole
 * path as its name: with a space in it, nothing tells where the name ends and the arguments begin.
 */
export function parsePsRows(nameListing, commandListing) {
  const byPid = (listing) => new Map([...listing.matchAll(/^\s*(\d+)\s+(.*)$/gm)].map((m) => [m[1], m[2].trim()]));
  const commands = byPid(commandListing);
  return [...byPid(nameListing)]
    .filter(([pid]) => commands.has(pid))
    .map(([pid, name]) => `${pid}\t${basename(name)}\t${commands.get(pid)}`);
}

const DEFAULT_PROCESS_NAMES = ['electron', 'Helm'];

/** Every running sandbox on this machine (any worktree, any dir), found from live command lines. */
export function findRunningSandboxes({ names = DEFAULT_PROCESS_NAMES } = {}) {
  let rows;
  if (process.platform === 'win32') {
    const filter = names.map((name) => `$_.Name -ieq '${name}.exe'`).join(' -or ');
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { (${filter}) -and $_.CommandLine -match '--sandbox=' } | `
      + 'ForEach-Object { "{0}`t{1}`t{2}" -f $_.ProcessId, $_.Name, $_.CommandLine }'], { encoding: 'utf8' });
    rows = (probe.stdout ?? '').split(/\r?\n/).filter(Boolean);
  } else {
    rows = parsePsRows(runPs('-eo', 'pid=,comm='), runPs('-eo', 'pid=,args='));
  }
  return parseSandboxProcesses(rows, names).filter((entry) => entry.pid !== process.pid);
}

/**
 * ONE sandbox at a time, machine-wide. The same dir already running is reused (never started twice);
 * a different sandbox running is a refusal that names it, so the caller stops it first.
 */
export function decideLaunch(running, dir, { mockClis = false } = {}) {
  const same = running.find((entry) => normalizePath(entry.dir) === normalizePath(dir));
  if (same && mockClis && !isMockSandbox(dir)) {
    return { action: 'refuse', pid: same.pid, dir: same.dir,
      error: `already running (pid ${same.pid}) with other CLI types; --mock-clis needs a new sandbox (use another --name or --dir)` };
  }
  if (same) return { action: 'reuse', pid: same.pid };
  if (running.length > 0) {
    const other = running[0];
    return { action: 'refuse', pid: other.pid, dir: other.dir,
      error: `already running: a sandbox is up (pid ${other.pid}, ${other.dir}); use stop first (stop --dir=${other.dir})` };
  }
  return { action: 'start' };
}

/**
 * What the recorded pid of this sandbox is RIGHT NOW. Three answers must never be conflated:
 *   none    - nothing recorded
 *   gone    - recorded, but no such process
 *   ours    - alive and its command line carries --sandbox=<this dir>
 *   other   - alive, command line readable, and it is NOT this sandbox (a recycled pid, the real Helm)
 *   unknown - alive, but the OS gave no command line: not provably ours, not provably someone else's
 */
export function inspectSandbox(dir, deps = {}) {
  const pid = recordedPid(dir);
  if (!pid) return { state: 'none', pid: null };
  if (!pidAlive(pid)) return { state: 'gone', pid };
  const commandLine = (deps.commandLineOf ?? commandLineOf)(pid);
  if (!commandLine) return { state: 'unknown', pid };
  return { state: commandLineMatchesSandbox(commandLine, dir) ? 'ours' : 'other', pid };
}

/** The recorded pid, but only if it is alive AND still this sandbox (a recycled pid must never be signalled). */
export function liveSandboxPid(dir) {
  const inspected = inspectSandbox(dir);
  return inspected.state === 'ours' ? inspected.pid : null;
}

function clearRecords(dir) {
  for (const file of [RUNTIME_FILE, PID_FILE]) {
    try { unlinkSync(join(dir, file)); } catch { /* not there */ }
  }
}

const NOT_INHERITED = new Set(['HELM_HOOK_URL', 'HELM_SESSION_ID', 'HELM_SESSION_NAME', 'HELM_CONTEXT_USAGE_URL', 'HELM_TMP',
  'ELECTRON_RUN_AS_NODE', 'TEMP', 'TMP', 'TMPDIR']);

/**
 * The environment Electron starts with. The app's own bootstrap fixes these too, but only once the process
 * runs: until then it would hold the launching session's credentials and write to that session's temp folder.
 * Creates the sandbox temp folder. Windows ignores the case of variable names, so there it is ignored here.
 */
export function sandboxLaunchEnv(dir, base = process.env, platform = process.platform) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    const key = platform === 'win32' ? name.toUpperCase() : name;
    if (!key.startsWith('HELM_MCP_') && !NOT_INHERITED.has(key)) env[name] = value;
  }
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp, { recursive: true });
  return { ...env, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
}

export async function start({ flags, allowDirs = [] }) {
  let dir;
  try {
    dir = resolveDir(flags);
  } catch (error) {
    log(error.message);
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    return 1;
  }
  const decision = decideLaunch(findRunningSandboxes(), dir, { mockClis: flags['mock-clis'] === true });
  if (decision.action === 'reuse') {
    log(`already running (pid ${decision.pid}); reusing it, not starting a second copy`);
    process.stdout.write(`${JSON.stringify({ ...(readRuntime(dir) ?? { dir }), pid: decision.pid, reused: true })}\n`);
    return 0;
  }
  if (decision.action === 'refuse') {
    log(decision.error);
    process.stdout.write(`${JSON.stringify({ ok: false, error: decision.error, pid: decision.pid, dir: decision.dir })}\n`);
    return 1;
  }
  const recorded = inspectSandbox(dir);
  if (recorded.state === 'unknown') {
    // A live process we cannot identify owns the records: do not start over them (clearRecords would erase them).
    const error = `pid ${recorded.pid} recorded for ${dir} is alive but unverifiable; refusing to start over it (stop it first)`;
    log(error);
    process.stdout.write(`${JSON.stringify({ ok: false, error, pid: recorded.pid, dir })}\n`);
    return 1;
  }
  if (flags['mock-clis'] === true || isMockSandbox(dir)) {
    try {
      // A seed copies the real CLI types over the mocks, also on a later start without the flag.
      if (flags.reseed === true) throw new Error('a sandbox with mock CLIs cannot be seeded from the real install (--reseed)');
      flags = { ...flags, 'no-seed': true };
      if (flags['mock-clis'] === true) installMockClis(dir, realAppDataBase());
      prepareMockSandbox(dir);
    } catch (error) {
      log(error.message);
      process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
      return 1;
    }
  }
  if (shouldBuild(flags, existsSync(join(REPO_ROOT, 'dist-electron', 'main.js')))) build();

  const args = buildSandboxArgs({ dir, flags, allowDirs }, existsSync(join(dir, SEED_MARKER)));
  const env = sandboxLaunchEnv(dir);
  log(`launching ${args.join(' ')}`);
  clearRecords(dir); // a stale record must not satisfy the readiness poll below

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
  // Written at once, before the app has booted, so `stop` can still find a half-started sandbox.
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, PID_FILE), JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));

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

export async function status({ flags }) {
  const dir = resolveDir(flags);
  const pid = liveSandboxPid(dir);
  const runtime = readRuntime(dir);
  if (!runtime) { process.stdout.write(`${JSON.stringify({ dir, running: Boolean(pid), ...(pid ? { pid } : {}) })}\n`); return pid ? 0 : 1; }
  const mcpOk = pid !== null && await mcpAlive(runtime);
  process.stdout.write(`${JSON.stringify({ ...runtime, running: pid !== null, mcpResponding: mcpOk })}\n`);
  return pid !== null ? 0 : 1;
}

export async function call({ flags, positional }) {
  const runtime = readRuntime(resolveDir(flags));
  if (!runtime) throw new Error('no running sandbox (sandbox.json missing)');
  const [name, rawArgs] = positional;
  if (!name) throw new Error('usage: call <tool> [jsonArgs]');
  const reply = await mcp(runtime, 'tools/call', { name, arguments: rawArgs ? JSON.parse(rawArgs) : {} },
    typeof flags.as === 'string' ? flags.as : undefined);
  process.stdout.write(`${JSON.stringify(reply.result ?? reply)}\n`);
  return reply.error ? 1 : 0;
}

/**
 * Kill ONLY the process tree this sandbox recorded, and only while its command line still says it is
 * this sandbox. A pid that is alive but no longer matches (recycled, or not ours) is never signalled:
 * the stale records are dropped instead.
 */
export async function stop({ flags }, deps = {}) {
  if (flags.all === true) return stopAll();
  const dir = resolveDir(flags);
  const inspected = inspectSandbox(dir, deps);
  const emit = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

  if (inspected.state === 'none') { log('nothing to stop (no sandbox.json / sandbox.pid)'); return 0; }
  if (inspected.state === 'gone' || inspected.state === 'other') {
    // Provably not a running sandbox: only now are the records stale.
    clearRecords(dir);
    log(`recorded pid ${inspected.pid} is ${inspected.state === 'gone' ? 'gone' : 'not this sandbox'}; signalled nothing, removed the stale records`);
    emit({ stopped: false, pid: inspected.pid });
    return 0;
  }
  if (inspected.state === 'unknown') {
    // Records of a possibly live sandbox are the only way back to it. Keep them.
    log(`pid ${inspected.pid} is alive but its command line could not be read; refusing to signal it or touch its records`);
    emit({ stopped: false, pid: inspected.pid, error: 'unverifiable-process' });
    return 1;
  }
  await (deps.kill ?? killTree)(inspected.pid);
  if (pidAlive(inspected.pid)) {
    log(`pid ${inspected.pid} survived the stop; keeping its records`);
    emit({ stopped: false, pid: inspected.pid, error: 'still-running' });
    return 1;
  }
  clearRecords(dir);
  log(`stopped sandbox pid ${inspected.pid}`);
  emit({ stopped: true, pid: inspected.pid });
  return 0;
}

async function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(250);
}

/** Stop every sandbox found by command line (each one matched on its own --sandbox=<dir>), and nothing else. */
async function stopAll() {
  const stopped = [];
  const survivors = [];
  for (const entry of findRunningSandboxes()) {
    await killTree(entry.pid);
    // Records go only once the process is confirmed gone.
    if (pidAlive(entry.pid)) { survivors.push(entry); continue; }
    clearRecords(entry.dir);
    stopped.push(entry);
  }
  process.stdout.write(`${JSON.stringify({ stopped: stopped.length > 0, sandboxes: stopped, ...(survivors.length ? { survivors } : {}) })}\n`);
  return survivors.length > 0 ? 1 : 0;
}

/** `list`: the running sandboxes, one JSON line each — `[]` semantics: no output, exit 1, when none. */
export async function list() {
  const running = findRunningSandboxes();
  for (const entry of running) process.stdout.write(`${JSON.stringify(entry)}\n`);
  return running.length > 0 ? 0 : 1;
}

const COMMANDS = { start, status, call, stop, list };

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const run = COMMANDS[parsed.command];
  if (!run) throw new Error(`unknown command "${parsed.command}" (${Object.keys(COMMANDS).join(', ')})`);
  process.exitCode = await run(parsed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { log(error.message); process.exitCode = 1; });
}
