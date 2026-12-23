/**
 * Sandbox mode — a second, fully isolated Helm instance that runs from a build
 * alongside the user's real install without touching it. See docs/sandbox-mode.md.
 *
 * LEAF-MODULE RULE: nothing here may import the logger (directly or through
 * persistence-utils / project-store). The logger computes its directory at import
 * time, and `sandbox-bootstrap.ts` must activate the sandbox before that happens.
 * Node built-ins, `yaml`, `app-paths` (call-time only) and `sandbox-state` only.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import * as YAML from 'yaml';
import { APP_NAME } from './app-paths.js';
import {
  assertSafeAllowDir,
  assertSafeSandboxDir,
  canonicalPath,
  isMockSandbox,
  isPathInside,
  pathsOverlap,
  prepareMockSandbox,
  realHomeDir,
} from './sandbox-path-guard.mjs';
import {
  SANDBOX_SERVICES,
  getActiveSandbox,
  type SandboxContext,
  type SandboxService,
} from './sandbox-state.js';

export { SANDBOX_SERVICES, assertSafeSandboxDir, assertSafeAllowDir, isPathInside };
export type { SandboxContext, SandboxService };

/** Ambient env a Helm-spawned shell carries; a sandbox launched from one must not inherit it. */
export const AMBIENT_HELM_ENV = [
  'HELM_MCP_TOKEN',
  'HELM_MCP_URL',
  'HELM_MCP_PORT',
  'HELM_MCP_HOST',
  'HELM_MCP_ENABLED',
  'HELM_HOOK_URL',
  'HELM_CONTEXT_USAGE_URL',
  'HELM_SESSION_ID',
  'HELM_SESSION_NAME',
  'HELM_TMP',
] as const;

const SANDBOX_FLAG = /^--sandbox(?:=|$|-)/;
const MCP_PORT_RANGE_START = 47600;
const MCP_PORT_RANGE_SIZE = 100;
/** The sandbox phone bridge: port N for phones, N+1 for first pairings. Clear of the real 47475/47476. */
const MOBILE_PORT_RANGE_START = 47700;
const MOBILE_PORT_RANGE_SIZE = 50;

/** The Android emulator's alias for the host's loopback interface. */
export const EMULATOR_HOST = '10.0.2.2';
export const DEFAULT_SANDBOX_MOBILE_HOST = '127.0.0.1';

export const SANDBOX_RUNTIME_FILE = 'sandbox.json';
export const SANDBOX_SEED_MARKER = 'seed-manifest.json';

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export interface ResolveSandboxInput {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  /** The real app-data base, captured BEFORE the sandbox overrides it. */
  realAppDataBase: string;
  platform?: NodeJS.Platform;
  cwd?: string;
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const hit = [...argv].reverse().find(arg => arg.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}

function flagValues(argv: readonly string[], name: string): string[] {
  const prefix = `${name}=`;
  return argv.filter(arg => arg.startsWith(prefix)).map(arg => arg.slice(prefix.length)).filter(Boolean);
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

export function sanitizeSandboxName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return cleaned || 'default';
}

function defaultLocalAppData(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const home = env.USERPROFILE || env.HOME || '.';
  if (platform === 'win32') return env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  return env.XDG_DATA_HOME || path.join(home, '.local', 'share');
}

/**
 * Decide whether this launch is a sandbox, and where it lives. Returns null for a
 * normal launch. Throws on a sandbox dir that would overlap the real data dir —
 * failing the launch is the only safe answer to "write into the real config".
 *
 * ANY `--sandbox…` flag activates it: a typo'd `--sandbox-seed` must fail safe
 * into a sandbox, never silently start the real instance.
 */
export function resolveSandboxContext(input: ResolveSandboxInput): SandboxContext | null {
  const { argv, env } = input;
  const platform = input.platform ?? process.platform;
  const cwd = input.cwd ?? process.cwd();
  const flagged = argv.some(arg => SANDBOX_FLAG.test(arg));
  const envDir = env.HELM_SANDBOX_DIR?.trim();
  if (!flagged && !envDir) return null;

  const dirArg = (flagValue(argv, '--sandbox') || envDir || '').trim();
  const nameArg = flagValue(argv, '--sandbox-name') || env.HELM_SANDBOX_NAME;
  const name = sanitizeSandboxName(nameArg || (dirArg ? path.basename(path.resolve(cwd, dirArg)) : 'default'));
  const dir = dirArg
    ? path.resolve(cwd, dirArg)
    : path.join(defaultLocalAppData(env, platform), 'helm-sandbox', name);

  assertSafeSandboxDir(dir, input.realAppDataBase);

  const requested = new Set<string>(
    flagValues(argv, '--sandbox-enable').flatMap(value => value.split(',')).map(value => value.trim().toLowerCase()),
  );
  // --sandbox-mobile is shorthand for --sandbox-enable=mobile-lan.
  if (argv.includes('--sandbox-mobile')) requested.add('mobile-lan');
  const unknown = [...requested].filter(value => value && !(SANDBOX_SERVICES as readonly string[]).includes(value));
  if (unknown.length > 0) {
    throw new Error(`Unknown --sandbox-enable service: ${unknown.join(', ')} (known: ${SANDBOX_SERVICES.join(', ')})`);
  }

  const allowDirs = [
    ...flagValues(argv, '--sandbox-allow-dir'),
    ...(env.HELM_SANDBOX_ALLOW_DIRS ?? '').split(path.delimiter).filter(Boolean),
  ].map(entry => path.resolve(cwd, entry));
  // An allowed dir must not hand sessions the real Helm data dir (its config, plans, memories, tokens).
  for (const allowed of allowDirs) assertSafeAllowDir(allowed, input.realAppDataBase);

  const reseed = argv.includes('--sandbox-reseed');
  return {
    name,
    dir,
    appDataBase: path.join(dir, 'appdata'),
    tempDir: path.join(dir, 'tmp'),
    workspaceDir: path.join(dir, 'workspace'),
    realAppDataBase: input.realAppDataBase,
    allowDirs,
    enabledServices: new Set(SANDBOX_SERVICES.filter(service => requested.has(service))),
    seed: reseed || argv.includes('--sandbox-seed'),
    reseed,
    port: parsePort(flagValue(argv, '--sandbox-port')),
    mobileHost: flagValue(argv, '--sandbox-mobile-host')?.trim() || DEFAULT_SANDBOX_MOBILE_HOST,
    mobilePort: parsePort(flagValue(argv, '--sandbox-mobile-port')),
    debugPort: parsePort(flagValue(argv, '--sandbox-debug-port')),
  };
}

/** Drop the real Helm session's credentials from this process's environment. Returns what was removed. */
export function scrubAmbientHelmEnv(env: NodeJS.ProcessEnv): string[] {
  const removed: string[] = [];
  for (const key of AMBIENT_HELM_ENV) {
    if (env[key] === undefined) continue;
    delete env[key];
    removed.push(key);
  }
  return removed;
}

/** Create the sandbox skeleton and point the OS temp vars at it. */
export function prepareSandboxEnvironment(context: SandboxContext, env: NodeJS.ProcessEnv): void {
  for (const dir of [context.dir, context.appDataBase, context.tempDir, context.workspaceDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  env.TEMP = context.tempDir;
  env.TMP = context.tempDir;
  env.TMPDIR = context.tempDir;
  useMockHome(context, env);
}

/**
 * A sandbox made with --mock-clis gets its own home, on every start, so that no reader of the home folder
 * (hook status, transcripts, a mock) sees the real CLI folders. Any other sandbox is unchanged.
 */
function useMockHome(context: SandboxContext, env: NodeJS.ProcessEnv): void {
  if (!isMockSandbox(context.dir)) return;
  const home = prepareMockSandbox(context.dir);
  // Git still needs the user's name for commits in test repos.
  const gitConfig = path.join(realHomeDir(), '.gitconfig');
  if (!env.GIT_CONFIG_GLOBAL && fs.existsSync(gitConfig)) env.GIT_CONFIG_GLOBAL = gitConfig;
  env.USERPROFILE = home;
  env.HOME = home;
  for (const key of ['HOMEDRIVE', 'HOMEPATH', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME']) delete env[key];
}

// ---------------------------------------------------------------------------
// Directory guard — sandbox sessions never run in, or write to, the real repos
// ---------------------------------------------------------------------------

export function isDirAllowedInSandbox(context: SandboxContext, dirPath: string): boolean {
  const resolved = canonicalPath(dirPath);
  return [context.dir, ...context.allowDirs].some(root => isPathInside(canonicalPath(root), resolved));
}

/**
 * Throws when a sandbox is active and `dirPath` is outside the sandbox dir and
 * every `--sandbox-allow-dir`. A no-op outside a sandbox. Called from
 * `validateProjectDirectory`, which every project create and PTY spawn passes through.
 */
export function assertDirAllowedInSandbox(dirPath: string): void {
  const sandbox = getActiveSandbox();
  if (!sandbox || isDirAllowedInSandbox(sandbox, dirPath)) return;
  throw new Error(
    `Sandbox "${sandbox.name}" refuses "${dirPath}": it is outside the sandbox dir (${sandbox.dir}). `
    + 'Pass --sandbox-allow-dir=<path> at launch to allow a real directory.',
  );
}

// ---------------------------------------------------------------------------
// Seeding — copy SETTINGS only, never data
// ---------------------------------------------------------------------------

/**
 * Settings keys a seed may carry: appearance and behaviour preferences, tool paths and the editable text
 * injections. An ALLOW-list on purpose — a deny-list ships whatever key is added next release, including
 * the next integration's token. Everything else (mcp, mobileLan, fleet, operator, sessionGroups, layouts,
 * sidebar bounds, filterPreferences, planFilters, any unknown key) stays behind.
 */
export const SEED_ALLOWED_SETTINGS_KEYS = [
  'activeProfile', // the binding profile name
  'hapticFeedback',
  'notifications',
  'onboardingCompleted',
  'escProtectionEnabled',
  'sorting',
  'editorPrefs',
  'voice', // tool PATHS only (OpenWhispr, Piper, ffmpeg)
  'suggestionScoring',
  'reminderDelivery',
  'hookInjections',
] as const;

/**
 * What a seed may copy. Anything not listed is not copied — projects, plans,
 * sequences, contexts, memories, sessions, artifacts, attachments, logs and every
 * secret/pairing store are absent by construction, not by a skip list.
 */
const SEED_GLOBAL_FILES = ['settings.yaml', 'input-config.yaml', 'bindings.yaml'] as const;
const SEED_PROFILE_FILES = ['cli-types.yaml'] as const;
const SEED_PROFILE_YAML_DIRS = ['profiles'] as const; // binding profiles

export function sanitizeSeededSettings(raw: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const key of SEED_ALLOWED_SETTINGS_KEYS) if (key in raw) kept[key] = raw[key];
  return kept;
}

const SECRET_NAME = /(api[_-]?key|apikey|token|secret|passw(?:or)?d|credential|authorization|bearer|private[_-]?key|cookie)/i;
const SECRET_VALUES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI / Anthropic style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];

function scrubString(value: string): { text: string; hits: number } {
  let hits = 0;
  let text = value;
  for (const pattern of SECRET_VALUES) {
    text = text.replace(pattern, () => { hits += 1; return '<redacted>'; });
  }
  return { text, hits };
}

/**
 * Blank secrets in a parsed config before it is copied into a sandbox. CLI-type `env` entries and API blocks can
 * hold live keys. A value is blanked when its NAME says secret (env `name`, or the object key) or when the VALUE
 * is shaped like one (sk-…, ghp_…, JWT, Bearer …); a secret embedded in a longer string (a command line) is
 * replaced in place. `${VAR}` references and ordinary values are kept, so tools still resolve.
 */
export function redactSeededSecrets(input: unknown): { value: unknown; redacted: number } {
  let redacted = 0;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const { text, hits } = scrubString(node);
      redacted += hits;
      return text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const record = node as Record<string, unknown>;
    // An env entry: { name, value } — the NAME decides, the value shape backs it up.
    if (typeof record.name === 'string' && typeof record.value === 'string') {
      const looksSecret = scrubString(record.value).hits > 0;
      if (record.value !== '' && (SECRET_NAME.test(record.name) || looksSecret)) {
        redacted += 1;
        return { ...walkObject(record, 'value'), value: '' };
      }
    }
    return walkObject(record);
  };
  const walkObject = (record: Record<string, unknown>, skip?: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      if (key === skip) continue;
      if (typeof child === 'string' && child !== '' && SECRET_NAME.test(key)) { redacted += 1; out[key] = ''; continue; }
      out[key] = walk(child);
    }
    return out;
  };
  return { value: walk(input), redacted };
}

export interface SeedResult {
  seeded: boolean;
  copied: string[];
  /** How many secret values were blanked while copying (never the values themselves). */
  redacted: number;
  reason?: string;
}

function sandboxConfigRoots(appDataBase: string): { global: string; profile: string } {
  const userData = path.join(appDataBase, APP_NAME);
  return { global: path.join(userData, 'config'), profile: path.join(userData, 'profiles', '1', 'config') };
}

function writeSeedFile(target: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { mode: 0o600 });
}

/**
 * Copy the real instance's settings into the sandbox. Read-only on the source:
 * every operation against `realAppDataBase` is a read, and the call refuses to
 * run if source and target overlap. Idempotent — a marker records the first seed
 * and later runs do nothing unless `force` (the `--sandbox-reseed` flag). A mock
 * sandbox is never seeded: the real CLI types would replace its mocks.
 */
export function seedSandboxSettings(
  context: Pick<SandboxContext, 'dir' | 'appDataBase' | 'realAppDataBase'>,
  options: { force?: boolean } = {},
): SeedResult {
  if (isMockSandbox(context.dir)) return { seeded: false, copied: [], redacted: 0, reason: 'mock sandbox' };
  const marker = path.join(context.dir, SANDBOX_SEED_MARKER);
  if (fs.existsSync(marker) && !options.force) return { seeded: false, copied: [], redacted: 0, reason: 'already seeded' };

  const source = sandboxConfigRoots(context.realAppDataBase);
  const target = sandboxConfigRoots(context.appDataBase);
  if (pathsOverlap(context.realAppDataBase, context.appDataBase)) {
    throw new Error('Refusing to seed: the sandbox app-data dir overlaps the real one');
  }

  const copied: string[] = [];
  let redacted = 0;
  /** Every file is parsed, optionally reduced, and scrubbed of secrets; one that does not parse is not copied. */
  const copyFile = (from: string, to: string, label: string, reduce: (raw: Record<string, unknown>) => Record<string, unknown> = raw => raw) => {
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) return;
    if (fs.existsSync(to) && !options.force) return;
    let parsed: unknown;
    try { parsed = YAML.parse(fs.readFileSync(from, 'utf8')); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const scrubbed = redactSeededSecrets(reduce(parsed as Record<string, unknown>));
    redacted += scrubbed.redacted;
    writeSeedFile(to, YAML.stringify(scrubbed.value));
    copied.push(label);
  };

  for (const file of SEED_GLOBAL_FILES) {
    copyFile(path.join(source.global, file), path.join(target.global, file), `config/${file}`,
      file === 'settings.yaml' ? sanitizeSeededSettings : undefined);
  }
  for (const file of SEED_PROFILE_FILES) {
    copyFile(path.join(source.profile, file), path.join(target.profile, file), `profiles/1/config/${file}`);
  }
  for (const dirName of SEED_PROFILE_YAML_DIRS) {
    const from = path.join(source.profile, dirName);
    if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) continue;
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      copyFile(path.join(from, entry.name), path.join(target.profile, dirName, entry.name), `profiles/1/config/${dirName}/${entry.name}`);
    }
  }

  fs.mkdirSync(context.dir, { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ seededAt: new Date().toISOString(), copied, redacted }, null, 2));
  return { seeded: true, copied, redacted };
}

// ---------------------------------------------------------------------------
// Own MCP port + token, and the services that stay off
// ---------------------------------------------------------------------------

export interface RealMcpIdentity {
  port?: number;
  authToken?: string;
  /** The real instance's phone LAN port (its pairing listener is one above). */
  mobileLanPort?: number;
}

/** Read (never write) the real instance's MCP port and token so the sandbox can avoid both. */
export function readRealMcpIdentity(realAppDataBase: string): RealMcpIdentity {
  try {
    const file = path.join(sandboxConfigRoots(realAppDataBase).global, 'settings.yaml');
    const parsed = YAML.parse(fs.readFileSync(file, 'utf8')) as {
      mcp?: { port?: unknown; authToken?: unknown };
      mobileLan?: { port?: unknown };
    } | null;
    const port = typeof parsed?.mcp?.port === 'number' ? parsed.mcp.port : undefined;
    const authToken = typeof parsed?.mcp?.authToken === 'string' && parsed.mcp.authToken ? parsed.mcp.authToken : undefined;
    const mobileLanPort = typeof parsed?.mobileLan?.port === 'number' ? parsed.mobileLan.port : undefined;
    return { port, authToken, mobileLanPort };
  } catch {
    return {};
  }
}

export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

/**
 * Pick the sandbox MCP port: an explicit `--sandbox-port`, else a free port from a
 * range reserved for sandboxes, starting at a name-derived offset so the same
 * sandbox keeps the same port run to run. The real instance's port is skipped even
 * when it is not currently bound.
 */
export async function pickSandboxPort(
  context: Pick<SandboxContext, 'name' | 'port'>,
  options: { realPort?: number; isFree?: (port: number) => Promise<boolean> } = {},
): Promise<number> {
  const isFree = options.isFree ?? isPortFree;
  if (context.port) {
    if (context.port === options.realPort) throw new Error(`--sandbox-port=${context.port} is the real Helm MCP port`);
    return context.port;
  }
  const offset = createHash('sha256').update(context.name).digest().readUInt16BE(0) % MCP_PORT_RANGE_SIZE;
  for (let i = 0; i < MCP_PORT_RANGE_SIZE; i++) {
    const port = MCP_PORT_RANGE_START + ((offset + i) % MCP_PORT_RANGE_SIZE);
    if (port !== options.realPort && await isFree(port)) return port;
  }
  throw new Error(`No free sandbox MCP port in ${MCP_PORT_RANGE_START}-${MCP_PORT_RANGE_START + MCP_PORT_RANGE_SIZE - 1}`);
}

/**
 * Pick the sandbox phone-bridge port. The bridge uses TWO ports (phones on N, first pairings on N+1),
 * so both must be free, and neither may be the real instance's pair. Stable per sandbox name.
 */
export async function pickSandboxMobilePort(
  context: Pick<SandboxContext, 'name' | 'mobilePort' | 'mobileHost'>,
  options: { realPort?: number; isFree?: (port: number, host: string) => Promise<boolean> } = {},
): Promise<number> {
  const isFree = options.isFree ?? isPortFree;
  const real = options.realPort;
  const collidesWithReal = (port: number) => real !== undefined && (port === real || port === real + 1 || port + 1 === real);
  if (context.mobilePort) {
    if (collidesWithReal(context.mobilePort)) throw new Error(`--sandbox-mobile-port=${context.mobilePort} overlaps the real Helm phone ports`);
    return context.mobilePort;
  }
  const offset = createHash('sha256').update(`mobile:${context.name}`).digest().readUInt16BE(0) % MOBILE_PORT_RANGE_SIZE;
  for (let i = 0; i < MOBILE_PORT_RANGE_SIZE - 1; i++) {
    const port = MOBILE_PORT_RANGE_START + ((offset + i) % (MOBILE_PORT_RANGE_SIZE - 1));
    if (collidesWithReal(port)) continue;
    if (await isFree(port, context.mobileHost) && await isFree(port + 1, context.mobileHost)) return port;
  }
  throw new Error(`No free sandbox phone-bridge port pair in ${MOBILE_PORT_RANGE_START}-${MOBILE_PORT_RANGE_START + MOBILE_PORT_RANGE_SIZE - 1}`);
}

export interface EnforcedSandboxSettings {
  port: number;
  token: string;
  changed: boolean;
}

/**
 * Force the sandbox's own settings.yaml to the isolation policy, every launch:
 * its own MCP endpoint and token, and the opt-in services switched off. Runs after
 * seeding so a seeded file can never re-introduce the real port or token, and
 * again on every start so a UI toggle cannot outlive a restart.
 */
export function enforceSandboxSettings(
  settingsFile: string,
  context: Pick<SandboxContext, 'enabledServices'>,
  options: { port: number; realToken?: string; newToken?: () => string; mobilePort?: number },
): EnforcedSandboxSettings {
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = YAML.parse(fs.readFileSync(settingsFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch {
    // No file yet (or unreadable): start from the policy alone.
  }
  const before = JSON.stringify(settings);

  const mcp = (settings.mcp && typeof settings.mcp === 'object' ? settings.mcp : {}) as Record<string, unknown>;
  const existing = typeof mcp.authToken === 'string' ? mcp.authToken : '';
  const reusable = existing.length >= 32 && existing !== options.realToken;
  const token = reusable ? existing : (options.newToken ?? (() => randomBytes(32).toString('hex')))();
  settings.mcp = { ...mcp, enabled: true, port: options.port, authToken: token };

  const off = (key: string, patch: Record<string, unknown>, service: SandboxService) => {
    if (context.enabledServices.has(service)) return;
    const section = settings[key] && typeof settings[key] === 'object' ? settings[key] as Record<string, unknown> : {};
    settings[key] = { ...section, ...patch };
  };
  if (context.enabledServices.has('mobile-lan') && options.mobilePort) {
    // The sandbox's OWN phone port, never the seeded/real one.
    const section = settings.mobileLan && typeof settings.mobileLan === 'object' ? settings.mobileLan as Record<string, unknown> : {};
    settings.mobileLan = { ...section, enabled: true, port: options.mobilePort };
  } else {
    // Off, and fail-closed: enabled without a sandbox-chosen port must never keep a seeded/real one.
    const section = settings.mobileLan && typeof settings.mobileLan === 'object' ? settings.mobileLan as Record<string, unknown> : {};
    settings.mobileLan = { ...section, enabled: false };
  }
  off('fleet', { enabled: false }, 'fleet');
  off('operator', { enabled: false }, 'voice');
  if (!context.enabledServices.has('updater')) settings.updateCheck = 'manual';

  const changed = JSON.stringify(settings) !== before;
  if (changed) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const temp = `${settingsFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, YAML.stringify(settings), { mode: 0o600 });
    fs.renameSync(temp, settingsFile);
  }
  return { port: options.port, token, changed };
}

// ---------------------------------------------------------------------------
// Runtime info — how an agent finds a running sandbox
// ---------------------------------------------------------------------------

export interface SandboxMobileInfo {
  /** Interface the bridge is bound to (127.0.0.1 unless --sandbox-mobile-host). */
  host: string;
  port: number;
  pairingPort: number;
  /** What to type in the Android app when running in an emulator. */
  emulatorAddress: string;
  emulatorPairingAddress: string;
}

export interface SandboxRuntimeInfo {
  name: string;
  pid: number;
  dir: string;
  workspaceDir: string;
  userData: string;
  mcpUrl: string;
  mcpPort: number;
  /** The sandbox's own bearer token. Local file, same trust level as its settings.yaml. */
  mcpToken: string;
  /** Present only with --sandbox-mobile: where an emulator (or phone) dials. */
  mobile?: SandboxMobileInfo;
  debugPort?: number;
  startedAt: string;
}

export function writeSandboxRuntimeInfo(context: Pick<SandboxContext, 'dir'>, info: SandboxRuntimeInfo): string {
  const file = path.join(context.dir, SANDBOX_RUNTIME_FILE);
  fs.writeFileSync(file, JSON.stringify(info, null, 2), { mode: 0o600 });
  return file;
}

/** Remove the runtime file, but only if this process wrote it (a newer sandbox may own it now). */
export function removeSandboxRuntimeInfo(context: Pick<SandboxContext, 'dir'>, pid: number): void {
  const file = path.join(context.dir, SANDBOX_RUNTIME_FILE);
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number };
    if (current.pid === pid) fs.unlinkSync(file);
  } catch {
    // Already gone.
  }
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

export function sandboxTitlePrefix(context: Pick<SandboxContext, 'name'>): string {
  return `[SANDBOX ${context.name}]`;
}

/** What the renderer badge shows. Deliberately omits tokens and the real dir. */
export interface SandboxPublicInfo {
  active: boolean;
  name: string;
  dir: string;
  disabledServices: SandboxService[];
}

export function describeSandbox(context: SandboxContext | null): SandboxPublicInfo {
  if (!context) return { active: false, name: '', dir: '', disabledServices: [] };
  return {
    active: true,
    name: context.name,
    dir: context.dir,
    disabledServices: SANDBOX_SERVICES.filter(service => !context.enabledServices.has(service)),
  };
}

/**
 * The hook shim path the sandbox checks hook status against: the REAL install's.
 * The CLIs' global hook entries point there, so the sandbox reports "installed"
 * truthfully while never writing those files (install/uninstall are refused).
 */
export function sandboxHookShimPath(context: Pick<SandboxContext, 'realAppDataBase'>): string {
  return path.join(context.realAppDataBase, APP_NAME, 'config', 'hooks', 'helm-hook-shim.py');
}

export const SANDBOX_EXTERNAL_SHELL_MESSAGE =
  'Running MCP setup commands is disabled in sandbox mode: they re-register Helm in your REAL global CLI configs at this instance\'s port.';

export const SANDBOX_HOOKS_MESSAGE =
  'Hook install/remove is disabled in sandbox mode: the CLIs\' global hook files (~/.claude, ~/.codex, ~/.copilot) belong to the real Helm.';

/**
 * The note the CLI Integrations pane shows in a sandbox. Empty object outside one.
 * Hooks are read from the real install's global entries; a sandbox only ever reports.
 */
export function sandboxHookNote(statuses: readonly string[], context: SandboxContext | null = getActiveSandbox()): { sandboxNote?: string } {
  if (!context) return {};
  const missing = statuses.some(status => status !== 'installed');
  return {
    sandboxNote: missing
      ? 'Sandbox: CLI hooks are not (fully) installed globally, so sandbox sessions fall back to activity timing. '
        + 'Install them from the real Helm — this sandbox never writes ~/.claude, ~/.codex or ~/.copilot.'
      : 'Sandbox: hooks are installed globally by the real Helm. Sandbox sessions report to THIS instance through '
        + 'their environment; install and remove are disabled here.',
  };
}

// ---------------------------------------------------------------------------
// Phone bridge policy (--sandbox-mobile)
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * The id this sandbox presents to phones in place of the machine hostname. A phone keys its pairing on
 * it, so a sandbox that shared the real Helm's hostname would collide with (or overwrite) the real
 * desktop's record on a phone paired to both.
 */
export function sandboxMobileMachineId(hostName: string, context: Pick<SandboxContext, 'name'>): string {
  return `${hostName}-sandbox-${context.name}`;
}

/**
 * The addresses a phone should dial. Bound to loopback, only the emulator's alias for the host can work;
 * bound elsewhere, the normal LAN addresses apply. Empty when nothing is bound.
 */
export function sandboxMobileAddresses(
  context: Pick<SandboxContext, 'mobileHost'>,
  port: number | null,
  lanAddresses: (port: number) => string[],
): string[] {
  if (port === null) return [];
  return isLoopbackHost(context.mobileHost) ? [`${EMULATOR_HOST}:${port}`] : lanAddresses(port);
}

export function describeSandboxMobile(context: Pick<SandboxContext, 'mobileHost'>, port: number): SandboxMobileInfo {
  const pairingPort = port + 1;
  const dial = isLoopbackHost(context.mobileHost) ? EMULATOR_HOST : context.mobileHost;
  return {
    host: context.mobileHost,
    port,
    pairingPort,
    emulatorAddress: `${dial}:${port}`,
    emulatorPairingAddress: `${dial}:${pairingPort}`,
  };
}

// ---------------------------------------------------------------------------
// Per-session MCP routing for sandbox CLIs
// ---------------------------------------------------------------------------

/**
 * Claude and Codex register Helm's MCP once, in the user's GLOBAL config, at the REAL instance's fixed
 * URL (the token and session id come from the PTY env, the URL does not). A sandbox session would
 * therefore dial the real port with a sandbox token and get a 401. These per-launch arguments repoint
 * the `helm` server at the sandbox for THAT process only — nothing global is ever rewritten.
 */
export const SANDBOX_CLAUDE_MCP_FILE = 'mcp-claude.json';

/** The `helm` server entry for Claude, token and session id left as env placeholders Claude expands per launch. */
export function buildSandboxClaudeMcpConfig(port: number): { mcpServers: { helm: Record<string, unknown> } } {
  return {
    mcpServers: {
      helm: {
        type: 'http',
        url: `http://127.0.0.1:${port}/mcp`,
        headers: {
          // Same placeholders the user's global registration uses: the session's own signed token.
          Authorization: 'Bearer ${HELM_MCP_TOKEN}',
          'X-Helm-Session-Id': '${HELM_SESSION_ID}',
        },
      },
    },
  };
}

/** Write `<sandbox>/mcp-claude.json` for the current port (only when it changed) and return its path. */
export function writeSandboxClaudeMcpConfig(context: Pick<SandboxContext, 'dir'>, port: number): string {
  const file = path.join(context.dir, SANDBOX_CLAUDE_MCP_FILE);
  const content = `${JSON.stringify(buildSandboxClaudeMcpConfig(port), null, 2)}\n`;
  let current: string | null = null;
  try { current = fs.readFileSync(file, 'utf8'); } catch { /* first write */ }
  if (current !== content) {
    fs.mkdirSync(context.dir, { recursive: true });
    fs.writeFileSync(file, content, { mode: 0o600 });
  }
  return file;
}

/**
 * Arguments to append to a CLI launch so its `helm` MCP server is THIS sandbox's. Empty for any other
 * family. Append them LAST: Claude's `--mcp-config` is variadic and would swallow a following positional.
 *
 * Codex: `-c mcp_servers.helm.url=<url>` overrides just the URL; its `bearer_token_env_var` (HELM_MCP_TOKEN)
 * still supplies the session token. Unquoted is deliberate — codex reads a non-TOML value as a string, and it
 * survives cmd.exe, PowerShell and POSIX shells unchanged.
 */
export function sandboxMcpCliArgs(
  provider: 'claude' | 'codex' | 'copilot' | null | undefined,
  context: Pick<SandboxContext, 'dir'>,
  port: number,
): string[] {
  if (provider === 'claude') return ['--mcp-config', writeSandboxClaudeMcpConfig(context, port)];
  if (provider === 'codex') return ['-c', `mcp_servers.helm.url=http://127.0.0.1:${port}/mcp`];
  return [];
}

export type SandboxMcpFamily = 'claude' | 'codex' | 'copilot' | 'opencode';

export interface SandboxMcpFamilyHint {
  provider?: 'claude' | 'codex' | 'copilot' | null;
  displayName?: string;
  name?: string;
  spawnCommand?: string;
  resumeCommand?: string;
  continueCommand?: string;
}

const FAMILY_WORDS: Array<[RegExp, SandboxMcpFamily]> = [
  [/\bclaude\b/i, 'claude'],
  [/\bcodex\b/i, 'codex'],
  [/\bcopilot\b/i, 'copilot'],
  [/\bopencode\b/i, 'opencode'],
];

/**
 * Which CLI family a tool speaks, for MCP routing. The stamped `provider` is authoritative; otherwise the
 * words in its label then its commands (word-boundary only, so "Claudia" or "codexify" infer nothing).
 * opencode has no hook provider, so it is only ever recognised by name.
 */
export function sandboxMcpFamily(hint: SandboxMcpFamilyHint): SandboxMcpFamily | null {
  if (hint.provider) return hint.provider;
  const label = `${hint.displayName ?? ''} ${hint.name ?? ''}`;
  for (const [pattern, family] of FAMILY_WORDS) if (pattern.test(label)) return family;
  const commands = [hint.spawnCommand, hint.resumeCommand, hint.continueCommand].filter((c): c is string => typeof c === 'string');
  for (const [pattern, family] of FAMILY_WORDS) if (commands.some(command => pattern.test(command))) return family;
  return null;
}

/** Where a sandbox copilot session's own MCP config lives. One file per session: it carries that session's token. */
export const SANDBOX_COPILOT_MCP_DIR = 'copilot-mcp';
/** Not `helm`: the global `helm` entry is disabled by name, and the same name would be disabled with it. */
export const SANDBOX_COPILOT_SERVER = 'helm-sandbox';

export interface SandboxMcpSession {
  sessionId: string;
  /** The session's own signed MCP token (the same one HELM_MCP_TOKEN carries). */
  token: string;
}

export interface SandboxMcpLaunch {
  /** Appended to the command line, last. */
  args: string[];
  /** Merged into the PTY environment. */
  env: Record<string, string>;
}

/**
 * Per-launch MCP routing for every family whose GLOBAL registration points at the real Helm.
 *
 *  - claude / codex: arguments (see sandboxMcpCliArgs).
 *  - copilot: its global config bakes in the REAL shared token as a literal header, so a sandbox session
 *    would otherwise authenticate to the real Helm. `--disable-mcp-server helm` switches that entry off and a
 *    per-session `--additional-mcp-config @file` supplies the sandbox server (named helm-sandbox) with the
 *    session's own token. Copilot's help documents both flags; the precedence of a same-named entry is not
 *    documented, which is why the global one is disabled instead of overridden.
 *  - opencode: `OPENCODE_CONFIG_CONTENT` (inline config, highest precedence) overrides the global
 *    `mcp.helm.url`; the token stays the `{env:HELM_MCP_TOKEN}` placeholder its global config already uses.
 */
export function sandboxMcpLaunch(
  family: SandboxMcpFamily | null,
  context: Pick<SandboxContext, 'dir'>,
  port: number,
  session: SandboxMcpSession,
): SandboxMcpLaunch {
  const url = `http://127.0.0.1:${port}/mcp`;
  switch (family) {
    case 'claude':
    case 'codex':
      return { args: sandboxMcpCliArgs(family, context, port), env: {} };
    case 'copilot': {
      const dir = path.join(context.dir, SANDBOX_COPILOT_MCP_DIR);
      // A session id is a UUID, but this is a file name: keep it one.
      const file = path.join(dir, `${session.sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({
        mcpServers: { [SANDBOX_COPILOT_SERVER]: { type: 'http', url, tools: ['*'], headers: { Authorization: `Bearer ${session.token}` } } },
      }, null, 2)}\n`, { mode: 0o600 });
      return { args: ['--disable-mcp-server', 'helm', '--additional-mcp-config', `@${file}`], env: {} };
    }
    case 'opencode':
      return {
        args: [],
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            mcp: { helm: { type: 'remote', url, enabled: true, headers: { Authorization: 'Bearer {env:HELM_MCP_TOKEN}' } } },
          }),
        },
      };
    default:
      return { args: [], env: {} };
  }
}
